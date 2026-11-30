/**
 * 渲染层章文工具：章题首段去重 + 文本文件解码。
 * 与主进程 novel.ts 的 dropTitlePara / parsers.ts 的 decodeText 同规则（跨进程边界各持一份小实现）。
 */

/** 归一化：去掉全部空白后比较 */
const normPara = (s: string): string => s.replace(/\s+/g, '')

/**
 * 章题与正文首段重复判定（速读谷等站正文第一行重复章题）：
 * 完全一致，或章题以首段结尾（站点常剥掉「第X章」前缀只重复正题）。
 * 首段归一后不足 2 字不吞，防止误删正文。
 */
export function dropTitlePara(title: string, paras: string[]): string[] {
  if (paras.length === 0) return paras
  const t = normPara(title)
  const first = normPara(paras[0])
  if (!t || !first) return paras
  if (t === first || (first.length >= 2 && t.endsWith(first))) return paras.slice(1)
  return paras
}

/** 读文本文件：UTF-8 严格探测失败 → GBK/gb18030（与导入图书同策略） */
export async function decodeTextFile(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return new TextDecoder('gb18030').decode(buf)
  }
}

/** 站点推广/杂讯行（与主进程 novel.ts JUNK_LINE_RE 同规则；渲染层过滤历史库存量数据） */
const JUNK_LINE_RE = /^(?:\(?\s*本章完\s*\)?|（\s*本章完\s*）|最快更新.*|\d{4}-\d{2}-\d{2}\s*(?:作者|更新)[:：]?.*|请记住.*(?:网站|更新|小说)|超好用|观看最快的章节更新|.*[?？]{6,}.*)$/

/** 过滤站点推广行：历史章已入库的数据无需重抓即可干净展示 */
export function dropJunkLines(paras: string[]): string[] {
  return paras.filter((p) => p.length > 0 && !JUNK_LINE_RE.test(p))
}
