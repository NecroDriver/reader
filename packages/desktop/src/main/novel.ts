/**
 * 在线小说引擎：目录页解析 → 逐章限速抓取 → 成书（chapters 表）→ 增量更新 → 导出 txt
 * 阅读侧完全复用 TXT 管线（books.format='NOVEL'，正文在 chapters 表）。
 */
import { createHash, randomInt } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import iconv from 'iconv-lite'
import { net } from 'electron'
import { parseHTML } from 'linkedom'
import { Readability } from '@mozilla/readability'
import { AD_SITE_RE, decodeText } from './parsers'

export interface TocChapter {
  url: string
  title: string
}

export interface TocParseResult {
  bookTitle: string
  author: string
  chapters: TocChapter[]
  /** 目录页 og:novel:image / og:image 封面（绝对 https 地址，可能缺） */
  coverUrl?: string
  /** 目录页标示的站点更新时间（YYYY-MM-DD HH:mm；站点没写则为空） */
  updatedAt?: string
}

/** `<meta property|name="…">` 的 content（属性书写顺序不限）；没有返回 '' */
function metaTag(html: string, names: string[]): string {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]
    if (!key || !names.includes(key.toLowerCase())) continue
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]
    if (content) return content.trim()
  }
  return ''
}

/**
 * 目录页标示的站点更新时间 → `YYYY-MM-DD HH:mm`。
 * 先读结构化元数据（爱下电子书：`og:novel:update_time="2026-12-01T23:42:24+08:00"`），
 * 再退回正文「更新时间：2026-11-12 22:56:45」「更新：2026-12-01 23:42」这类写法
 * （兼容 / . 年月日 与无秒/无时间写法；找不到返回 ''）。
 */
export function parseTocUpdatedAt(html: string): string {
  const fmt = (y: string, mo: string, d: string, hh?: string, mm?: string): string => {
    const base = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`
    return hh ? `${base} ${hh.padStart(2, '0')}:${(mm ?? '00').padStart(2, '0')}` : base
  }
  const meta = metaTag(html, ['og:novel:update_time', 'og:updated_time', 'article:modified_time'])
  const mt = meta.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})/)
  if (mt) return fmt(mt[1], mt[2], mt[3], mt[4], mt[5])
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
  const m = text.match(
    /(?:更新时间|最后更新|最新更新|最近更新|更新于|更新日期|最后更新时间|更新(?=\s*[:：]\s*\d{4}))\s*[:：]?\s*(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s*(\d{1,2})\s*[:：时]\s*(\d{1,2}))?/
  )
  if (!m) return ''
  return fmt(m[1], m[2], m[3], m[4], m[5])
}

/** 章节链接文本判定（比 CH_RE 宽：目录页允许更长标题；标题可含空格/「(求月票)」等后缀） */
const CH_LINK_RE =
  /^\s*(第[0-9零〇一二三四五六七八九十百千万两]{1,12}[章节卷回部集话話](?:[\s:：、.．\-—·]{0,3}.{0,48})?|序章|楔子|引子|尾声|终章|后记|番外.{0,40}|chapter\s*\d+|第\s*\d+\s*话)\s*$/i

/**
 * 「849、董行首赎身」式章题：阿拉伯数字 + 顿号/逗号 + 标题（速读谷《青山》164~188 章、849 章起改用的格式）。
 * 单独看太弱（榜单「1、书名」也长这样），只在与「第N章」同目录容器内才当章（见 parseTocHtml）。
 */
const CH_ENUM_RE = /^\d{1,5}[、，,]\s*\S.{0,38}$/

/** 目录页 CTA 按钮文案（「开始阅读」等按钮与真实章链同 URL，先出现会把真章名挤掉） */
const TOC_CTA_RE =
  /^(开始阅读|立即阅读|从头阅读|免费阅读|在线阅读|点击阅读|继续阅读|进入阅读|阅读全文|开始|阅读)$/

/** 与运行时内核一致的桌面 Chrome UA（自报旧版本号、带自定义后缀都是 WAF 的机器人特征） */
export const MOZHI_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${(process.versions.chrome ?? '120').split('.')[0]}.0.0.0 Safari/537.36`

/** 站点 cookie 挑战解出的 cookie（origin → Cookie 头），同站后续请求直接带上，省掉一次挑战往返 */
const siteCookies = new Map<string, string>()

/**
 * 「Loading...」JS cookie 挑战页（爱下电子书等对数据中心/异地 IP 下发，整页 <1KB 的 ASCII 脚本）：
 * `var t=(882654).toString(36)+"_"+(1583867302136).toString(36); document.cookie="__cn_v="+t+…`
 * 数字每次部署变化，但两次抓取间稳定——照算即可。
 */
const CN_V_CHALLENGE = /\((\d+)\)\.toString\(36\)\s*\+\s*"_"\s*\+\s*\((\d+)\)\.toString\(36\)/

type FetchInit = { method?: string; body?: string; headers?: Record<string, string> }

async function rawFetch(url: string, timeoutMs: number, init: FetchInit = {}, cookie?: string): Promise<Buffer> {
  const headers: Record<string, string> = {
    'User-Agent': MOZHI_UA,
    Referer: new URL(url).origin,
    ...(init.headers ?? {})
  }
  const ck = cookie ?? siteCookies.get(new URL(url).origin)
  if (ck) headers.Cookie = ck
  const r = await net.fetch(url, {
    method: init.method,
    body: init.body,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store' as RequestCache // 抓取/增量更新必须拿新鲜页面（Chromium 磁盘缓存会返回旧正文）
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}

export async function fetchBuffer(url: string, timeoutMs = 20000): Promise<Buffer> {
  const buf = await rawFetch(url, timeoutMs)
  const hit = buf.length < 8192 ? CN_V_CHALLENGE.exec(buf.toString('latin1')) : null
  if (!hit) return buf
  const cookie = `__cn_v=${Number(hit[1]).toString(36)}_${Number(hit[2]).toString(36)}`
  siteCookies.set(new URL(url).origin, cookie)
  return rawFetch(url, timeoutMs, {}, cookie)
}

/** 表单 POST（目录页用 ajax 补全完整章节列表的站点） */
export async function postForm(url: string, body: string, referer: string, timeoutMs = 20000): Promise<Buffer> {
  return rawFetch(url, timeoutMs, {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: new URL(url).origin,
      Referer: referer
    }
  })
}

/**
 * 补全缺失的 `<body>`：有的老站（飘天文学）页面没有 `<body>`/`</head>`，脚本之后直接是正文块。
 * linkedom 不会像浏览器那样遇到块级标签隐式开 body，全部节点会落进 `<head>`（document.body 为空），
 * Readability 直接抛错。跳过注释、script/style 块与 head 专属标签，在第一个 body 级标签前插入 `<body>`。
 */
export function fixMissingBody(html: string): string {
  if (/<body[\s>]/i.test(html)) return html
  const re = /<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->|<![^>]*>|<\/?([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/gi
  const headOnly = /^(?:html|head|title|meta|link|base|style|script|noscript|template)$/i
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const tag = m[1]
    if (!tag || headOnly.test(tag)) continue
    return `${html.slice(0, m.index)}<body>${html.slice(m.index)}`
  }
  return html
}

export function parseDom(html: string): Document {
  return parseHTML(fixMissingBody(html)).document as unknown as Document
}

/** 数字实体解码（超出码点范围的保持原样，避免 fromCodePoint 抛错） */
function decodeNumEntity(whole: string, code: number): string {
  return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
}

/** 剥 HTML 实体与空白（linkedom 不解码文本节点里的实体：「&#39;」「&nbsp;」会原样留在标题里） */
function cleanText(s: string): string {
  return s
    .replace(/&#(\d+);/g, (whole, n: string) => decodeNumEntity(whole, Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (whole, n: string) => decodeNumEntity(whole, parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 目录容器：覆盖 ≥90% 命中章链的最深公共祖先。
 * 容忍少量章链散落在容器外（页顶「最新章节」预览块），取最深而非最近公共祖先。
 */
function tocContainer(els: Element[]): Element | null {
  if (els.length === 0) return null
  const need = Math.ceil(els.length * 0.9)
  const counts = new Map<Element, number>()
  for (const el of els) {
    for (let p = el.parentElement; p; p = p.parentElement) counts.set(p, (counts.get(p) ?? 0) + 1)
  }
  let best: Element | null = null
  let bestDepth = -1
  for (const [el, n] of counts) {
    if (n < need) continue
    let depth = 0
    for (let p: Element | null = el; p; p = p.parentElement) depth++
    if (depth > bestDepth) {
      best = el
      bestDepth = depth
    }
  }
  return best
}

/**
 * 解析目录页 → 章节列表。通用启发式：
 * ① 文本命中章节模式的同域链接 ≥10 且占有效链接 ≥30% → 直接取命中集
 *    （同目录容器内的「N、标题」式章题一并收）
 * ② 否则取「包含链接最多的公共父容器」的直系链接（纯标题型目录）
 */
export function parseTocHtml(html: string, baseUrl: string): TocParseResult {
  const document = parseDom(html)
  const origin = new URL(baseUrl).origin
  // 同 URL 多次出现（页顶「最新章节」预览块 + 目录列表）先都留着，选出目录容器后再按容器取舍
  const all: (TocChapter & { el: Element })[] = []
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const href = (a as HTMLAnchorElement).getAttribute('href') ?? ''
    if (!href || href.startsWith('javascript:') || href.startsWith('#')) continue
    let abs: URL
    try {
      abs = new URL(href, baseUrl)
    } catch {
      continue
    }
    if (abs.origin !== origin) continue
    const text = cleanText((a as HTMLAnchorElement).textContent ?? '')
    if (text.length < 2 || text.length > 80) continue
    if (TOC_CTA_RE.test(text)) continue
    all.push({ url: abs.href, title: text, el: a as Element })
  }

  let chapters: TocChapter[] = []
  const hit = all.filter((c) => CH_LINK_RE.test(c.title))
  if (hit.length >= 10 && hit.length >= all.length * 0.3) {
    // 「849、董行首赎身」式章题与「第N章」混排：只收与命中章同目录容器（覆盖 ≥90% 命中章的最深祖先）的条目
    const root = tocContainer(hit.map((c) => c.el))
    const inRoot = (c: { el: Element }): boolean => !!root && root.contains(c.el)
    const picked = new Map<string, TocChapter & { inRoot: boolean }>()
    for (const c of all) {
      const inside = inRoot(c)
      if (!CH_LINK_RE.test(c.title) && !(CH_ENUM_RE.test(c.title) && inside)) continue
      const prev = picked.get(c.url)
      if (!prev) {
        picked.set(c.url, { url: c.url, title: c.title, inRoot: inside })
        continue
      }
      // 同 URL 重复且只有这次出现在目录容器内 → 以容器内这条为准
      // （预览块在容器外：其「N、标题」式章题被排除，若保留它会把容器内的真章挤掉）
      if (inside && !prev.inRoot) picked.set(c.url, { url: c.url, title: c.title, inRoot: true })
    }
    chapters = Array.from(picked.values()).map(({ url, title }) => ({ url, title }))
  } else if (all.length >= 10) {
    // 父容器聚合：链接最多的父节点
    const counts = new Map<Element, number>()
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const p = (a as HTMLAnchorElement).parentElement
      if (p) counts.set(p, (counts.get(p) ?? 0) + 1)
    }
    let best: Element | null = null
    let bestN = 0
    for (const [el, n] of counts) if (n > bestN) ((best = el), (bestN = n))
    if (best && bestN >= 10) {
      const hrefSet = new Set(all.map((c) => c.url))
      chapters = Array.from(best.querySelectorAll('a[href]'))
        .map((a) => {
          try {
            const u = new URL((a as HTMLAnchorElement).getAttribute('href') ?? '', baseUrl)
            return u.href
          } catch {
            return ''
          }
        })
        .filter((u) => hrefSet.has(u))
        .map((u) => all.find((c) => c.url === u) as TocChapter)
        .filter(Boolean)
    }
  }

  // 封面：og:novel:image 优先（小说站点标准），回退 og:image；仅收 https
  let coverUrl = ''
  const ogCover =
    document.querySelector('meta[property="og:novel:image"]')?.getAttribute('content') ??
    document.querySelector('meta[property="og:image"]')?.getAttribute('content') ??
    ''
  if (ogCover) {
    try {
      const cu = new URL(ogCover, baseUrl)
      if (cu.protocol === 'https:') coverUrl = cu.href
    } catch {
      /* 无效封面地址 → 忽略 */
    }
  }

  // 封面兜底：不少站点（如速读谷）目录页没有 og 元数据，封面是页面第一张普通 <img>
  // 识别特征：src 路径含 cover，或（alt 非空且不像站点图标/广告的）第一张书封图。
  if (!coverUrl) {
    const IMG_COVER_PATH_RE = /\/cover|\/covers?\//i
    const IMG_JUNK_RE = /logo|icon|avatar|banner|ads?\/|common\/|static\/(ico|icon)|\.gif($|\?)/i
    const imgs = Array.from(document.querySelectorAll('img'))
    const candidate =
      imgs.find((im) => {
        const src = im.getAttribute('src') ?? ''
        return !!src && IMG_COVER_PATH_RE.test(src) && !IMG_JUNK_RE.test(src)
      }) ??
      imgs.find((im) => {
        const src = im.getAttribute('src') ?? ''
        const alt = cleanText(im.getAttribute('alt') ?? '')
        return (
          alt.length >= 2 && alt.length <= 30 &&
          /\.(jpe?g|png|webp)($|\?)/i.test(src) && !IMG_JUNK_RE.test(src)
        )
      })
    if (candidate) {
      const src = candidate.getAttribute('src') ?? ''
      try {
        const cu = new URL(src, baseUrl)
        if (cu.protocol === 'https:') coverUrl = cu.href
      } catch {
        /* 相对地址无法解析 → 忽略 */
      }
    }
  }

  // 书名/作者：优先 h1（目录页通常有书名标题）；否则 title 分段取「最长且不像站名」的段
  let bookTitle = ''
  let author = ''
  const SITE_WORD_RE =
    /(小说|阅读|文学|书城|小说网|阅读网|正版|免费|下载|首页|目录|最新章节|全文目录|全文阅读|电子书|万字|\bwww\.|\.(com|net|org)\b)/i
  // 剥「454.9万字」这类数字字数前缀（站点标题污染）
  const stripWordCount = (s: string): string => s.replace(/^[\d.,，\s]+[亿万]?万?字?/, '').trim()
  // 剥站点贴在书名后的 SEO 后缀（「青山最新章节」「青山无弹窗全文阅读」→「青山」）
  const stripSiteSuffix = (s: string): string =>
    s.replace(/(?:最新章节|最新|无弹窗|无防盗|全文阅读|在线阅读|免费阅读|全文|txt下载|下载)+$/i, '').trim()
  const tidy = (s: string): string => stripSiteSuffix(stripWordCount(cleanText(s)))
  const rawTitle = cleanText(document.querySelector('title')?.textContent ?? '')
  const h1 = tidy(document.querySelector('h1')?.textContent ?? '')
  if (h1.length >= 2 && h1.length <= 20 && !SITE_WORD_RE.test(h1)) {
    bookTitle = h1
  } else {
    const segs = rawTitle
      .split(/[_\-|·»,，、;；]/)
      .map((s) => tidy(s))
      .filter((s) => s.length >= 2)
    const good = segs.filter((s) => !SITE_WORD_RE.test(s))
    bookTitle = (good.length ? good : segs).sort((a, b) => b.length - a.length)[0] || h1 || '未命名小说'
  }
  author = cleanText(
    Array.from(document.querySelectorAll('meta[name]')).find(
      (m) => (m.getAttribute('name') ?? '').toLowerCase() === 'author'
    )?.getAttribute('content') ?? ''
  )
  if (!author) {
    const authorMatch = html.match(/作者[:：\s]*<\/?[^>]*>?([\u4e00-\u9fa5A-Za-z0-9·]{2,16})/)
    if (authorMatch) author = authorMatch[1]
  }
  if (!author) {
    const body = cleanText(document.body?.textContent?.slice(0, 4000) ?? '')
    const m2 = body.match(/作者[:：\s]*([\u4e00-\u9fa5A-Za-z0-9·]{2,16})/)
    if (m2) author = m2[1]
  }
  // 作者名截断：站点 meta 常把「作者：飞天鱼 更新时间…」连排（无空白分隔）
  author = author
    .replace(/(更新时间|最新章节?|最新三章节|最后更新|发表时间|状态|分类|字数|点击|推荐|收藏|入库|连载|完结|授权|签约|来源|责编).*/,'')
    .slice(0, 16)
  return {
    bookTitle,
    author,
    chapters: orderChapters(chapters.map(({ url, title }) => ({ url, title }))),
    coverUrl: coverUrl || undefined
  }
}

/* ---------- 目录排序 ---------- */

const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9
}

/**
 * 「第一千三百三十一章 太阴南教的教主」→ 1331，「849、董行首赎身」→ 849；其它标题返回 null。
 * 只认开头的章号（章/节/回/话/集），不认卷号：「843、笼中雀（第十一卷完）」是 843 而不是 11，
 * 「第十一卷总结」这类卷标题返回 null——否则会被当成第 11 章，排序和插入锚点都会把它塞到第 11 章旁边。
 */
export function parseChNum(title: string): number | null {
  const m =
    title.match(/^第\s*([0-9零〇一二三四五六七八九十百千万两]+)\s*[章节回话話集]/) ??
    title.match(/^(\d{1,5})[、，,]/) ??
    title.match(/第\s*([0-9零〇一二三四五六七八九十百千万两]+)\s*章/)
  if (!m) return null
  const s = m[1]
  if (/^[0-9]+$/.test(s)) return parseInt(s, 10)
  // 中文数字：十/百/千乘数累加，万/亿段位重置
  let total = 0
  let section = 0
  let digit: number | null = null
  for (const ch of s) {
    if (ch === '零' || ch === '〇') continue
    const d = CN_DIGIT[ch]
    if (d !== undefined) {
      digit = d
    } else if (ch === '十' || ch === '百' || ch === '千') {
      const mul = ch === '十' ? 10 : ch === '百' ? 100 : 1000
      section += (digit ?? 1) * mul
      digit = null
    } else if (ch === '万' || ch === '亿') {
      const mul = ch === '万' ? 10000 : 100000000
      total = (total + section + (digit ?? 0)) * mul
      section = 0
      digit = null
    } else {
      return null
    }
  }
  return total + section + (digit ?? 0)
}

/**
 * 目录排序修复（「最新章节」预览块导致头部乱序）：
 * ① 前缀去重：头部若干条 URL 在其后方再次出现 → 是预览块，删掉前缀（最多 8 条）
 * ② 数字排序：≥90% 章节标题可解析出第N章 → 按章号稳定升序
 */
export function orderChapters(chapters: TocChapter[]): TocChapter[] {
  if (chapters.length < 10) return chapters
  let list = [...chapters]
  for (let i = 0; i < 8 && list.length > 1; i++) {
    const again = list.findIndex((c, j) => j > 0 && c.url === list[0].url)
    if (again > 0) list = list.slice(1)
    else break
  }
  const nums = list.map((c) => parseChNum(c.title))
  const ok = nums.filter((n) => n !== null).length
  if (ok >= list.length * 0.9) {
    // 不可解析的（番外/序章等）向前填充为 前一章+0.5，保持与相邻章的相对位置
    const filled: number[] = []
    let last = 0
    for (const n of nums) {
      if (n === null) {
        filled.push(last + 0.5)
      } else {
        filled.push(n)
        last = n
      }
    }
    const idx = list.map((c, i) => ({ c, i, n: filled[i] }))
    idx.sort((a, b) => a.n - b.n || a.i - b.i)
    list = idx.map((e) => e.c)
  }
  return list
}

/** 目录分页：找「下一页」链接（全文目录常每页只列 N 章） */
export function parseNextTocUrl(html: string, baseUrl: string): string | null {
  const document = parseDom(html)
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const el = a as HTMLAnchorElement
    const text = cleanText(el.textContent ?? '')
    const rel = (el.getAttribute('rel') ?? '').toLowerCase()
    if (!/^(下一页|下页|下 一 页|next\s*»?|»+|⋙)$/.test(text) && rel !== 'next') continue
    const href = el.getAttribute('href') ?? ''
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue
    try {
      const u = new URL(href, baseUrl)
      if (u.href === baseUrl) continue
      return u.href
    } catch {
      /* ignore */
    }
  }
  return null
}

/**
 * 目录页只列部分章节、完整列表靠 ajax 补全的站点（爱下电子书：`ajax({url:'/novel/html', data:{bid}})`
 * 页面仅有最新 12 章 + 每 27 页一个的跳转链 + 前 50 章）→ 返回需 POST 的接口与表单体。
 */
function parseTocAjaxSource(html: string, pageUrl: string): { url: string; body: string } | null {
  const m = html.match(/url\s*:\s*['"]([^'"]+)['"][\s\S]{0,120}?\bdata\s*:\s*\{\s*bid\s*:\s*bid\b/)
  if (!m) return null
  const bid = pageUrl.match(/\/read\/(\d+)\/?/)?.[1] ?? html.match(/\bbid\s*=\s*['"]?(\d+)/)?.[1]
  if (!bid) return null
  try {
    return { url: new URL(m[1], pageUrl).href, body: `bid=${bid}` }
  } catch {
    return null
  }
}

/** 多页目录抓取：首页解析书名/作者 + 逐页收集章节（≤30 页，每页须新增 ≥5 章）；ajax 补全目录的站点整体替换 */
export async function parseTocPages(startUrl: string): Promise<TocParseResult> {
  let first: TocParseResult | null = null
  const chapters: TocChapter[] = []
  const seen = new Set<string>()
  let url: string | null = startUrl
  let raw = ''
  let firstHtml = ''
  let updatedAt = ''
  for (let page = 0; page < 30 && url; page++) {
    const buf = await fetchBuffer(url)
    const html = decodeText(buf)
    raw = html
    if (!firstHtml) firstHtml = html
    if (!updatedAt) updatedAt = parseTocUpdatedAt(html)
    const toc = parseTocHtml(html, url)
    if (!first) first = toc
    let added = 0
    for (const c of toc.chapters) {
      if (!seen.has(c.url)) {
        seen.add(c.url)
        chapters.push(c)
        added++
      }
    }
    if (added < 5) break // 翻页没有新章节 → 不是真分页或到底了
    url = parseNextTocUrl(html, url)
  }
  if (!first) {
    // 首页都抓不到时（理论上 fetchBuffer 已抛错），兜底空解析避免崩
    first = parseTocHtml(raw || '<html></html>', startUrl)
  }
  const ajax = parseTocAjaxSource(firstHtml, startUrl)
  if (ajax) {
    try {
      const frag = decodeText(await postForm(ajax.url, ajax.body, startUrl))
      const full = parseTocHtml(`<html><body><ul>${frag}</ul></body></html>`, startUrl)
      if (full.chapters.length > chapters.length) chapters.splice(0, chapters.length, ...full.chapters)
    } catch {
      /* 补全失败：沿用页面上已收集到的章节 */
    }
  }
  // 多页合并后必须整体重排：各页排序结果按「到达顺序」拼接仍是乱序
  return {
    bookTitle: first.bookTitle,
    author: first.author,
    chapters: orderChapters(chapters),
    coverUrl: first.coverUrl,
    updatedAt
  }
}

/** 库里已有的章（增量去重用；与 db.listChapterUrls 的返回对齐） */
export interface ExistingChapterRow {
  idx: number
  url: string
  title: string
  deleted: number
  hasContent: number
}

/**
 * 增量抓取计划：目录里哪些章需要抓。
 * 已入库且有内容（防覆盖）、已软删（防复活）的不抓；URL 对不上的站定/换源场景再按两层兜底去重：
 * ① 标题相同（站点改了章节 URL）② 章号相同（换源：速读谷「861、过渡」↔「第861章 过渡」）。
 * 兜底集合同样包含已软删的章——用户删掉的章换源后不该复活。
 * 章号去重要求该章号在库里与目录里都唯一——卷内重新编号/「第1章 番外」这类重号不做章号匹配，仍只认标题。
 */
export function planTodo(
  toc: Pick<TocParseResult, 'chapters'>,
  existingRows: ExistingChapterRow[]
): { url: string; title: string }[] {
  const existing = new Map(existingRows.map((c) => [c.url, c]))
  const known = existingRows.filter((c) => c.title && (c.deleted || c.hasContent))
  const keptTitles = new Set(known.map((c) => normalizeChapterTitle(c.title)))
  const keptNames = new Set(known.map((c) => chapterNameKey(c.title)).filter(Boolean))
  const count = (nums: (number | null)[]): Map<number, number> => {
    const m = new Map<number, number>()
    for (const n of nums) if (n !== null) m.set(n, (m.get(n) ?? 0) + 1)
    return m
  }
  const keptNums = count(known.map((c) => parseChNum(normalizeChapterTitle(c.title))))
  const tocNums = count(toc.chapters.map((c) => parseChNum(normalizeChapterTitle(c.title))))
  const todo: { url: string; title: string }[] = []
  for (const ch of toc.chapters) {
    const ex = existing.get(ch.url)
    if (ex && (ex.deleted || ex.hasContent)) continue
    const title = normalizeChapterTitle(ch.title)
    if (keptTitles.has(title)) continue
    // 章名相同（跨站章号错位、括号全半角不同、N、与第N章写法不同）视为同一章
    const nameKey = chapterNameKey(title)
    if (nameKey && keptNames.has(nameKey)) continue
    const n = parseChNum(title)
    if (n !== null && keptNums.get(n) === 1 && tocNums.get(n) === 1) continue
    todo.push({ url: ch.url, title })
  }
  return todo
}

/* ---------- 章内分页（一页一章的站点会把长章拆成 -1/-2/-3… 多页） ---------- */

/** 「下一页」链接文本（目录分页同款，但要求不混入「下一章」语义） */
const PAGE_NEXT_TEXT_RE = /^(下一页|下页|下 一 页|next\s*»?|»+|⋙)$/i

/** URL → { key（去掉页号的基名）, page }：末段去扩展名后剥 `-\d+`；`/6/4349488.html`→(key=…/4349488, page=1)；`-2.html`→(同 key, 2)；`?page=2` 同理 */
function pageNumParts(rawUrl: string): { key: string; page: number } | null {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  // 查询串形态：?page=2 / ?p=2
  const q = u.searchParams.get('page') ?? u.searchParams.get('p')
  if (q && /^\d+$/.test(q)) return { key: u.origin + u.pathname, page: Number(q) }
  const seg = u.pathname.split('/').pop() ?? ''
  if (!seg) return null
  const noExt = seg.replace(/\.[a-z0-9]+$/i, '')
  const dir = u.pathname.slice(0, u.pathname.length - seg.length)
  const m = noExt.match(/^(.+?)[-_](\d+)$/)
  if (m) return { key: u.origin + dir + m[1], page: Number(m[2]) }
  return { key: u.origin + dir + noExt, page: 1 }
}

/**
 * 章内下一页：文本=「下一页」且目标与当前 URL 同基名、页号恰好 +1。
 * 若传入全书目录（chapterUrls），落在其内的链接一律视为「下一章」拒绝——
 * 防「章节文件名本身是 base_N.html」型站点把相邻章误当分页吞并。
 */
export function parseNextChapterPageUrl(html: string, baseUrl: string, chapterUrls?: Set<string>): string | null {
  const cur = pageNumParts(baseUrl)
  if (!cur) return null
  const document = parseDom(html)
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const el = a as HTMLAnchorElement
    const text = cleanText(el.textContent ?? '')
    const rel = (el.getAttribute('rel') ?? '').toLowerCase()
    if (!PAGE_NEXT_TEXT_RE.test(text) && rel !== 'next') continue
    if (/[章节卷篇回]|尾页|末页/.test(text)) continue
    const href = el.getAttribute('href') ?? ''
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue
    let u: URL
    try {
      u = new URL(href, baseUrl)
    } catch {
      continue
    }
    if (u.href === baseUrl) continue
    if (chapterUrls?.has(u.href)) continue
    const nxt = pageNumParts(u.href)
    if (!nxt || nxt.key !== cur.key || nxt.page !== cur.page + 1 || nxt.page > 999) continue
    return u.href
  }
  return null
}

/** 抓单章正文（自动跟随章内分页，≤30 页；首页失败照旧抛错，后续页失败静默止步） */
export async function fetchChapterParagraphs(url: string, chapterUrls?: Set<string>): Promise<string[]> {
  const all: string[] = []
  let cur: string | null = url
  for (let page = 0; page < 30 && cur; page++) {
    let html: string
    try {
      const buf = await fetchBuffer(cur)
      html = decodeText(buf)
    } catch (e) {
      if (page === 0) throw e
      break // 后续页抓失败：保留已抓部分，不把整章作废
    }
    const paras = extractParagraphs(html)
    if (paras.length === 0 && page === 0) throw new Error('empty chapter')
    all.push(...paras)
    cur = parseNextChapterPageUrl(html, cur, chapterUrls)
  }
  return all
}

/** 单页 HTML → 正文段落（Readability → 正文容器 → body 级松散文本；br/块级转行 → 段落清洗） */
const JUNK_LINE_RE = /^(?:\(?\s*本章完\s*\)?|（\s*本章完\s*）|最快更新.*|\d{4}-\d{2}-\d{2}\s*(?:作者|更新)[:：]?.*|请记住.*(?:网站|更新|小说)|超好用|观看最快的章节更新|.*[?？]{6,}.*)$/
/** 纯 ASCII 标点行（「()」）：正文容器外的残留物；「……」「——」是正文的停顿笔法，保留 */
const PUNCT_ONLY_RE = /^[\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]+$/
/** body 级松散正文（无容器的老站）里要剔除非正文块 */
const BODY_NOISE_SEL =
  'script, style, noscript, template, iframe, form, table, ul, ol, dl, nav, header, footer, button, input, select, textarea, h1, h2, h3, h4, center'
function extractParagraphs(html: string): string[] {
  const document = parseDom(html)
  let inner = ''
  try {
    const art = new Readability(document.cloneNode(true) as Document).parse()
    inner = art?.content ?? ''
  } catch {
    inner = ''
  }
  if (!inner) inner = (document.querySelector('article, .content, #content, .txt, #txt') as HTMLElement)?.innerHTML ?? ''
  if (!inner && document.body) {
    // 无正文容器的老站（飘天文学）：正文是 body 下直接混排的文本 + <br>，剔掉导航/广告等块级噪音后整页取文本
    const body = document.body.cloneNode(true) as HTMLElement
    for (const el of Array.from(body.querySelectorAll(BODY_NOISE_SEL))) el.remove()
    for (const a of Array.from(body.querySelectorAll('a[href]'))) {
      if ((a.textContent ?? '').trim().length < 8) a.remove() // 「返回顶部」「加入书架」类短链接
    }
    inner = body.innerHTML
  }
  // 关键：先把 <br> / 块级起止标签转成换行，再做纯文本提取。
  // 只取 textContent 时 <br> 不产生 \n（速读谷等站正文全部挤成一段的根因）；
  // 起始标签也要转行：Readability 常把首行裸露、后续包进 <p>，不转会把章题和首段粘成一行。
  // 短链接文本（「返回顶部」「章节错误/点此举报」）是导航残留，正文段落不会整段是一句话链接。
  inner = inner
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (whole, text: string) =>
      text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().length < 12 ? '' : whole
    )
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(p|div|h[1-6]|li|blockquote|section|article|center|tr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|blockquote|section|article|center|tr)>/gi, '\n')
  const { document: d2 } = parseHTML(`<div>${inner}</div>`)
  const text = (d2.querySelector('div') as HTMLElement)?.textContent ?? ''
  return text
    .split(/\r?\n+/)
    .map((p: string) => p.replace(/\s+/g, ' ').trim())
    .filter((p: string) => p.length > 0 && !AD_SITE_RE.test(p) && !JUNK_LINE_RE.test(p) && !PUNCT_ONLY_RE.test(p))
}

export function paragraphsToContent(paras: string[]): string {
  return paras.join('\n')
}

/** 章题与正文首段重复判定：完全一致，或章题以首段结尾（站点常剥掉「第X章」前缀只重复正题）。
 *  归一比较会剥省略号（69shuba 章题「…练习中（4k）」正文首段「…练习中……（4k）」）。
 *  连续多条重复章题（爱下电子书 h1 + 标题栏各来一遍「第1章 归零」「第1章归零」）一并剥掉，最多剥 3 条。 */
const normPara = (s: string): string => s.replace(/[\s…‧·]/g, '')

export function dropTitlePara(title: string, paras: string[]): string[] {
  const t = normPara(title)
  if (!t) return paras
  let out = paras
  for (let i = 0; i < 3 && out.length; i++) {
    const first = normPara(out[0])
    if (!first) break
    if (t === first || (first.length >= 2 && t.endsWith(first))) out = out.slice(1)
    else break
  }
  return out
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 限速间隔：1.5-3s 随机 */
export function crawlDelay(): Promise<void> {
  return sleep(randomInt(1500, 3000))
}

export function contentHash(content: string): string {
  return createHash('md5').update(content).digest('hex')
}

/** 导出 txt：GBK 用 iconv-lite，UTF-8 带 BOM（记事本友好） */
export function writeTxtFile(path: string, text: string, encoding: 'utf-8' | 'gbk'): void {
  if (encoding === 'gbk') {
    writeFileSync(path, iconv.encode(text, 'gbk'))
  } else {
    writeFileSync(path, '\ufeff' + text, 'utf-8')
  }
}

/** 章节标题规整（去掉目录链接里常见的前缀符号） */
export function normalizeChapterTitle(t: string): string {
  return cleanText(t).replace(/^[>»›\s]+/, '')
}

/**
 * 章名键：去掉章号前缀和全部标点/空白（全角括号先按 NFKC 折成半角），只留章名——
 * 换源/补抓时跨站识别同一章：章号错位一位、括号全半角不同、「843、」与「第844章」都算同一章。
 * 「843、笼中雀（第十一卷完）」→「笼中雀第十一卷完」，「第194章 故事开始的地方」→「故事开始的地方」。
 * 不剥离尾部括号注记（「决战（上）」「决战（下）」会撞名）；章名不足 2 字返回 ''，调用方按无效处理。
 */
export function chapterNameKey(t: string): string {
  let s = cleanText(t).normalize('NFKC').replace(/^[>»›\s]+/, '')
  s = s
    .replace(/^第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章节卷回部集话話]\s*/, '')
    .replace(/^\d{1,5}\s*[、，,.．]\s*/, '')
    .replace(/[\p{P}\p{S}\s]+/gu, '')
  return s.length >= 2 ? s : ''
}
