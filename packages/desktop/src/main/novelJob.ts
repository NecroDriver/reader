/**
 * 小说抓取作业管理：限速逐章、暂停/继续、断点续抓、增量更新（防复活/防覆盖）。
 * db 依赖经 setNovelDb 注入（避免循环 import）；进度经 setNovelProgressSink 推给渲染层。
 */
import {
  chapterNameKey,
  crawlDelay,
  dropTitlePara,
  fetchChapterParagraphs,
  normalizeChapterTitle,
  paragraphsToContent,
  parseChNum,
  parseTocPages,
  planTodo,
  type ExistingChapterRow,
  type TocParseResult
} from './novel'
import { logEvent } from './logger'

export interface NovelJobState {
  bookId: number
  status: 'running' | 'paused' | 'idle' | 'error'
  done: number
  total: number
  currentTitle: string
  error?: string
}

const jobs = new Map<number, NovelJobState>()
const pauseFlags = new Set<number>()

/** 全部作业作废（账号退出 / 云恢复换库前调用）：先暂停再清空 */
export function resetNovelJobs(): void {
  for (const id of jobs.keys()) pauseNovel(id)
  jobs.clear()
  pauseFlags.clear()
}

export function getJob(bookId: number): NovelJobState {
  return jobs.get(bookId) ?? { bookId, status: 'idle', done: 0, total: 0, currentTitle: '' }
}

export interface NovelDbApi {
  getNovelSource(bookId: number): { tocUrl: string; cursorUrl: string } | null
  listChapterUrls(bookId: number): { idx: number; url: string; title: string; deleted: number; hasContent: number }[]
  appendChapters(bookId: number, items: { url: string; title: string; content: string }[], startIndex: number): void
  countChapters(bookId: number): number
  getChapterIdxByUrl(bookId: number, url: string): number | null
  insertCrawledChapter(bookId: number, atIdx: number, url: string, title: string, content: string): void
  updateNovelProgress(bookId: number, cursorUrl: string, fetched: number, total: number, status: string): void
  setBookChapterCount(bookId: number): void
  listOnlineBookIds(): number[]
  setNovelCoverUrl(bookId: number, url: string): void
  /** 目录页标示的站点更新时间落库（'' 表示站点没写） */
  setNovelSiteUpdatedAt(bookId: number, at: string): void
  getNovelSiteUpdatedAt(bookId: number): string
  getBookTitle(bookId: number): string
  /** 换源：改目录地址并清空抓取游标，下一次 crawl 从头核对目录 */
  updateNovelTocUrl(bookId: number, tocUrl: string): void
  /** 手动换源时取消勾选的目录条目（之后「更新全部」不再补回） */
  listNovelSkips(bookId: number): string[]
  addNovelSkips(bookId: number, items: { url: string; title: string }[]): void
  removeNovelSkips(bookId: number, urls: string[]): void
}
let dbApi: NovelDbApi | null = null
export function setNovelDb(api: NovelDbApi): void {
  dbApi = api
}

let progressSink: ((bookId: number, s: NovelJobState) => void) | null = null
export function setNovelProgressSink(fn: (bookId: number, s: NovelJobState) => void): void {
  progressSink = fn
}

function emit(bookId: number): void {
  const s = jobs.get(bookId)
  if (s && progressSink) progressSink(bookId, s)
}

/**
 * 新章落位器（纯函数，便于用真实目录 + 库快照做回归）：
 * 优先「按目录顺序插回」（gap 回填，如旧库缺第一章）——以目录中紧随其后、且已入库的那一章为锚点，
 * 插到它前面；找不到锚点（新尾巴章）返回 null 由调用方追加到末尾。
 * 锚点识别顺序：URL → 章名键（库里须唯一；换源后 URL 全变、章号常错位一位）→ 章号（库里须唯一）。
 * 两处修正：
 * - 锚点位置是抓取开始时的快照 idx，本次前面每次插入都会让它后移——调用方每插一章要调 noteInserted；
 * - 新章与锚点都有章号而锚点章号更小（站点目录乱序）时，改按章号落到其后第一个章号更大的章之前。
 * explicit（手动换源时用户确认过的落位）优先：值为快照 idx = 插到该章之前，null = 追加到末尾。
 */
export function createChapterPlacer(
  toc: Pick<TocParseResult, 'chapters'>,
  existingRows: ExistingChapterRow[],
  explicit?: Map<string, number | null>
): { insertAt(ch: { url: string; title: string }): { at: number; snap: number } | null; noteInserted(snap: number): void } {
  const tocPos = new Map(toc.chapters.map((c, i) => [c.url, i]))
  const existing = new Map(existingRows.map((c) => [c.url, c]))
  const live = existingRows.filter((c) => !c.deleted)
  const numOf = new Map(live.map((c) => [c.idx, parseChNum(normalizeChapterTitle(c.title))]))
  const numIdx = new Map<number, number[]>()
  const nameIdx = new Map<string, number[]>()
  for (const c of live) {
    const n = numOf.get(c.idx)
    if (n != null) numIdx.set(n, [...(numIdx.get(n) ?? []), c.idx])
    const k = chapterNameKey(c.title)
    if (k) nameIdx.set(k, [...(nameIdx.get(k) ?? []), c.idx])
  }
  /** 本次抓取里插在快照第 A 位之前的章；快照第 k 章现在的实际位置 = k + 已插在它前面的个数 */
  const insertedAt: number[] = []
  const curIdx = (snap: number): number => snap + insertedAt.filter((a) => a <= snap).length
  /** 锚点：返回快照 idx，找不到返回 null */
  const anchorSnap = (ch: { url: string; title: string }): number | null => {
    const byUrl = existing.get(ch.url)
    if (byUrl) return byUrl.idx
    const k = chapterNameKey(ch.title)
    const byName = k ? nameIdx.get(k) : undefined
    if (byName && byName.length === 1) return byName[0]
    const n = parseChNum(normalizeChapterTitle(ch.title))
    const idxs = n === null ? undefined : numIdx.get(n)
    return idxs && idxs.length === 1 ? idxs[0] : null
  }
  /** 按章号落位：从快照 fromSnap 起向后找第一个章号更大的未删章，插到它前面；找不到返回 null（追加） */
  const placeByNum = (n: number, fromSnap: number): { at: number; snap: number } | null => {
    for (const c of live) {
      if (c.idx < fromSnap) continue
      const cn = numOf.get(c.idx)
      if (cn != null && cn > n) return { at: curIdx(c.idx), snap: c.idx }
    }
    return null
  }
  return {
    insertAt(ch) {
      if (explicit && explicit.has(ch.url)) {
        const snap = explicit.get(ch.url)
        if (snap === null || snap === undefined) return null
        return { at: curIdx(snap), snap }
      }
      const pos = tocPos.get(ch.url)
      if (pos === undefined) return null
      const n = parseChNum(normalizeChapterTitle(ch.title))
      for (let j = pos + 1; j < toc.chapters.length && j <= pos + 50; j++) {
        const next = toc.chapters[j]
        const snap = anchorSnap(next)
        if (snap === null) continue
        const an = parseChNum(normalizeChapterTitle(next.title))
        if (n !== null && an !== null && an < n) {
          const byNum = placeByNum(n, snap)
          if (byNum !== null) return byNum
        }
        return { at: curIdx(snap), snap }
      }
      return null
    },
    noteInserted(snap) {
      insertedAt.push(snap)
    }
  }
}

/** 手动换源确认后的抓取计划：只抓 only 里的章，落位按 at（快照 idx = 插到该章之前；null/缺省 = 追加到末尾） */
export interface CrawlPlan {
  only: Set<string>
  at: Map<string, number | null>
}

/**
 * 抓取主循环（全量与增量统一入口）：
 * 1. 重解析目录页 → 最新章节 URL 序列（pre 传入已解析的目录时不再抓目录页：换源预检已抓过一次）
 * 2. 过滤：planTodo（已存在且有内容 / 已软删 / 同标题 / 同章名 / 同章号 的不抓）；
 *    手动换源取消勾选过的条目（novel_skips）也不抓；传入 plan 时只抓 plan.only
 * 3. 逐章限速抓取；单章失败重试 3 次后跳过
 */
export async function crawlNovel(bookId: number, pre?: TocParseResult, plan?: CrawlPlan): Promise<NovelJobState> {
  if (!dbApi) throw new Error('novel db not ready')
  const src = dbApi.getNovelSource(bookId)
  if (!src) throw new Error('not a novel book')
  const state: NovelJobState = { bookId, status: 'running', done: 0, total: 0, currentTitle: '' }
  jobs.set(bookId, state)

  try {
    const toc = pre ?? (await parseTocPages(src.tocUrl))
    // 封面回填：目录页 og 元数据（已有封面/本地自定义封面的书不动）；站点更新时间给 UI 区分「站点没更新」与「没拉到」
    if (toc.coverUrl) dbApi.setNovelCoverUrl(bookId, toc.coverUrl)
    if (toc.updatedAt) dbApi.setNovelSiteUpdatedAt(bookId, toc.updatedAt)
    const tocUrls = new Set(toc.chapters.map((c) => c.url))
    const existingRows = dbApi.listChapterUrls(bookId)
    const skips = new Set(dbApi.listNovelSkips(bookId))
    const todo = (plan ? toc.chapters.filter((c) => plan.only.has(c.url)) : planTodo(toc, existingRows)).filter(
      (c) => !skips.has(c.url)
    )
    state.total = todo.length
    state.done = 0
    logEvent('novel', 'info', `开始检查/抓取 book=${bookId}：目录 ${toc.chapters.length} 章，待抓 ${todo.length} 章`)
    emit(bookId)

    const placer = createChapterPlacer(toc, existingRows, plan?.at)

    for (let i = 0; i < todo.length; i++) {
      if (pauseFlags.has(bookId)) {
        state.status = 'paused'
        dbApi.updateNovelProgress(bookId, '', state.done, state.total, 'paused')
        emit(bookId)
        return state
      }
      const ch = todo[i]
      state.currentTitle = ch.title
      let content = ''
      for (let attempt = 0; attempt < 3 && !content; attempt++) {
        try {
          if (attempt > 0) await crawlDelay()
          content = paragraphsToContent(dropTitlePara(ch.title, await fetchChapterParagraphs(ch.url, tocUrls)))
        } catch {
          /* 重试 */
        }
      }
      if (content) {
        const at = placer.insertAt(ch)
        if (at !== null) {
          dbApi.insertCrawledChapter(bookId, at.at, ch.url, ch.title, content)
          placer.noteInserted(at.snap)
        } else {
          dbApi.appendChapters(bookId, [{ url: ch.url, title: ch.title, content }], dbApi.countChapters(bookId))
        }
        state.done++
        dbApi.updateNovelProgress(bookId, ch.url, state.done, state.total, 'running')
      }
      emit(bookId)
      if (i < todo.length - 1) await crawlDelay()
    }
    state.status = 'idle'
    state.currentTitle = ''
    dbApi.updateNovelProgress(bookId, '', state.done, state.total, 'idle')
    dbApi.setBookChapterCount(bookId)
    logEvent('novel', 'info', `抓取完成 book=${bookId}：新增 ${state.done} 章`)
    emit(bookId)
    return state
  } catch (e) {
    state.status = 'error'
    state.error = e instanceof Error ? e.message : String(e)
    dbApi.updateNovelProgress(bookId, '', state.done, state.total, 'error')
    logEvent('novel', 'error', `抓取失败 book=${bookId}：${state.error ?? ''}`)
    emit(bookId)
    return state
  }
}

export function pauseNovel(bookId: number): void {
  pauseFlags.add(bookId)
}

/**
 * 确保这本书在抓：running 直接返回现状；paused/idle/未启动（含应用重启后 jobs 为空）
 * 都启动一轮增量检查。「更新图书」按钮与打开时的自动检查都走这里。
 */
export function resumeNovel(bookId: number): NovelJobState {
  pauseFlags.delete(bookId)
  const s = jobs.get(bookId)
  if (s && s.status === 'running') return s
  // 立即回一个 running 占位，让 UI 马上有进度态；真实状态随后经 emit 推送
  const placeholder: NovelJobState = { bookId, status: 'running', done: s?.done ?? 0, total: s?.total ?? 0, currentTitle: '正在检查目录…' }
  jobs.set(bookId, placeholder)
  emit(bookId)
  void crawlNovel(bookId)
  return placeholder
}

export function isRunning(bookId: number): boolean {
  return jobs.get(bookId)?.status === 'running'
}

export interface UpdateAllResult {
  checked: number
  updatedBooks: number
  addedChapters: number
  /** 各书目录页标示的站点更新时间（「无新章节」时给用户判断是站点停更还是没拉到） */
  sources: { id: number; title: string; siteUpdatedAt: string }[]
}

/**
 * 「更新全部」：对每一本在线小说做一轮增量检查（串行，避免并发请求风暴）。
 * 每本书经 resumeNovel 的 ensure-crawl 语义：已是 running 的跳过等待，其余立即检查目录。
 * 进度仍走 setNovelProgressSink → 同步记录实时条目。
 */
export async function updateAllNovels(): Promise<UpdateAllResult> {
  if (!dbApi) throw new Error('novel db not ready')
  const ids = dbApi.listOnlineBookIds()
  const result: UpdateAllResult = { checked: 0, updatedBooks: 0, addedChapters: 0, sources: [] }
  for (const id of ids) {
    // 已在抓的书不重复启动（避免同书并发），等它自然收敛即可
    if (isRunning(id)) {
      result.checked++
      continue
    }
    try {
      const s = await crawlNovel(id)
      result.checked++
      if (s.done > 0) {
        result.updatedBooks++
        result.addedChapters += s.done
      }
      const at = dbApi.getNovelSiteUpdatedAt(id)
      result.sources.push({ id, title: dbApi.getBookTitle(id) || `小说 #${id}`, siteUpdatedAt: at })
    } catch (e) {
      logEvent('novel', 'error', `updateAll book=${id} 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return result
}

export interface ChangeSourceResult {
  ok: boolean
  error?: string
  /** 新目录页的书名 / 章数 / 需要补抓的章数（ok 时） */
  title?: string
  chapters?: number
  todo?: number
}

/** 书名相似度（不同站对同一本书的标题常有空格/标点/括号后缀差异） */
function sameBookTitle(a: string, b: string): boolean {
  const norm = (s: string): string => s.replace(/[\s《》〈〉（）()\[\]【】,，.。·・:：;；!！?？\-—_~、]+/g, '').toLowerCase()
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return true
  return x === y || x.includes(y) || y.includes(x)
}

/** 换源预览里的一个待补章：at = 自动建议插到库里第几章之前（null = 追加到末尾） */
export interface SourcePlanItem {
  url: string
  title: string
  at: number | null
  prevTitle: string
  nextTitle: string
  /** 以前换源时被取消勾选过（这次默认仍不勾） */
  skipped: boolean
}

/** 换源预览：新目录解析结果 + 自动匹配出的补抓清单 + 库里现有章节（给手动选落位用） */
export interface SourcePreview {
  ok: boolean
  error?: string
  /** 新目录页的书名 */
  title?: string
  /** 新目录页的章数 */
  tocCount: number
  /** 目录里已对上库里现有章节的数量 */
  matched: number
  siteUpdatedAt: string
  coverUrl: string
  items: SourcePlanItem[]
  /** 库里现有（未删）章节，按顺序 */
  library: { idx: number; title: string }[]
}

/** 用户确认后的换源计划：items = 要补抓的章及落位；skip = 取消勾选、以后也不再补的目录地址 */
export interface SourceApplyPlan {
  items: { url: string; at: number | null }[]
  skip: string[]
}

/** 预检通过后缓存的目录（确认时直接复用，不再抓一次目录页；10 分钟内有效） */
const previews = new Map<number, { url: string; toc: TocParseResult; at: number }>()

async function loadPreviewToc(
  bookId: number,
  tocUrl: string
): Promise<{ url: string; toc: TocParseResult } | { error: string }> {
  if (!dbApi) return { error: 'novel db not ready' }
  const src = dbApi.getNovelSource(bookId)
  if (!src) return { error: '这本书不是在线小说' }
  if (isRunning(bookId)) return { error: '这本书正在抓取，请等它结束或先暂停再换源' }
  const url = tocUrl.trim()
  if (!/^https?:\/\//i.test(url)) return { error: '请输入 http(s) 开头的目录页地址' }
  const cached = previews.get(bookId)
  if (cached && cached.url === url && Date.now() - cached.at < 10 * 60 * 1000) return { url, toc: cached.toc }
  let toc: TocParseResult
  try {
    toc = await parseTocPages(url)
  } catch (e) {
    return { error: `目录页抓取失败：${e instanceof Error ? e.message : String(e)}` }
  }
  if (toc.chapters.length < 3) {
    return { error: `目录只解析到 ${toc.chapters.length} 章，疑似不是目录页` }
  }
  const curTitle = dbApi.getBookTitle(bookId)
  if (toc.bookTitle && curTitle && !sameBookTitle(toc.bookTitle, curTitle)) {
    return { error: `这个目录页是《${toc.bookTitle}》，与当前书《${curTitle}》不一致` }
  }
  previews.set(bookId, { url, toc, at: Date.now() })
  return { url, toc }
}

/**
 * 换源第一步：解析新目录页，自动匹配出「库里已有、不用抓」和「需要补抓」的章，并给每个补抓章一个建议落位。
 * 用户在预览里逐章勾选/改位置后再 applyNovelSource。
 */
export async function previewNovelSource(bookId: number, tocUrl: string): Promise<SourcePreview> {
  const loaded = await loadPreviewToc(bookId, tocUrl)
  if ('error' in loaded) return { ok: false, error: loaded.error, tocCount: 0, matched: 0, siteUpdatedAt: '', coverUrl: '', items: [], library: [] }
  const { toc } = loaded
  const existingRows = dbApi!.listChapterUrls(bookId)
  const live = existingRows.filter((c) => !c.deleted)
  const skips = new Set(dbApi!.listNovelSkips(bookId))
  const placer = createChapterPlacer(toc, existingRows)
  const items: SourcePlanItem[] = planTodo(toc, existingRows).map((ch) => {
    // 预览只看快照锚点（snap），不关心本次插入造成的位移
    const r = placer.insertAt(ch)
    const at = r ? r.snap : null
    const pos = at === null ? -1 : live.findIndex((c) => c.idx === at)
    return {
      url: ch.url,
      title: ch.title,
      at,
      prevTitle: pos > 0 ? live[pos - 1].title : '',
      nextTitle: pos >= 0 ? live[pos].title : '',
      skipped: skips.has(ch.url)
    }
  })
  return {
    ok: true,
    title: toc.bookTitle,
    tocCount: toc.chapters.length,
    matched: toc.chapters.length - items.length,
    siteUpdatedAt: toc.updatedAt ?? '',
    coverUrl: toc.coverUrl ?? '',
    items,
    library: live.map((c) => ({ idx: c.idx, title: c.title }))
  }
}

/**
 * 换源第二步：按用户确认的计划换目录地址并补抓。取消勾选的章记入 novel_skips，以后「更新全部」不再补回；
 * 勾选的章按指定位置插入（at = 库里第几章之前，null = 追加到末尾）。
 */
export async function applyNovelSource(
  bookId: number,
  tocUrl: string,
  plan: SourceApplyPlan
): Promise<ChangeSourceResult> {
  const loaded = await loadPreviewToc(bookId, tocUrl)
  if ('error' in loaded) return { ok: false, error: loaded.error }
  const { url, toc } = loaded
  const only = new Set(plan.items.map((i) => i.url))
  const at = new Map<string, number | null>(plan.items.map((i) => [i.url, i.at ?? null]))
  const tocTitle = new Map(toc.chapters.map((c) => [c.url, c.title]))
  dbApi!.addNovelSkips(
    bookId,
    plan.skip.filter((u) => !only.has(u)).map((u) => ({ url: u, title: tocTitle.get(u) ?? '' }))
  )
  dbApi!.removeNovelSkips(bookId, plan.items.map((i) => i.url))
  const src = dbApi!.getNovelSource(bookId)
  if (src && url !== src.tocUrl) {
    dbApi!.updateNovelTocUrl(bookId, url)
    // 书源换了，「书源更新」也要跟着换：新站没标更新时间就清空，免得详情页一直显示旧站的时间
    dbApi!.setNovelSiteUpdatedAt(bookId, toc.updatedAt ?? '')
  }
  logEvent(
    'novel',
    'info',
    `换源 book=${bookId}：${src?.tocUrl ?? ''} → ${url}；目录 ${toc.chapters.length} 章，补抓 ${only.size} 章，跳过 ${plan.skip.length} 章`
  )
  // 预检已抓过目录页：直接复用，避免再抓一次
  void crawlNovel(bookId, toc, { only, at }).catch((e) =>
    logEvent('novel', 'error', `换源后抓取失败 book=${bookId}：${String(e)}`)
  )
  const todo = toc.chapters.filter((c) => only.has(c.url)).length
  return { ok: true, title: toc.bookTitle, chapters: toc.chapters.length, todo }
}

/**
 * 自动换源（不经预览）：全部补抓章按自动建议落位、不跳过任何章。
 */
export async function changeNovelSource(bookId: number, tocUrl: string): Promise<ChangeSourceResult> {
  const p = await previewNovelSource(bookId, tocUrl)
  if (!p.ok) return { ok: false, error: p.error }
  return applyNovelSource(bookId, tocUrl, { items: p.items.map((i) => ({ url: i.url, at: i.at })), skip: [] })
}
