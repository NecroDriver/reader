/**
 * 渲染层章文工具（移动端）。
 * 站点推广行过滤：与桌面端 chapterText.ts / 主进程 novel.ts JUNK_LINE_RE 同规则。
 * 渲染期过滤，历史章存量数据无需重新同步。
 */

/** 站点推广/杂讯行：本章完标记、更新时间行、「请记住…网站」推广、乱码问号串等 */
const JUNK_LINE_RE = /^(?:\(?\s*本章完\s*\)?|（\s*本章完\s*）|最快更新.*|\d{4}-\d{2}-\d{2}\s*(?:作者|更新)[:：]?.*|请记住.*(?:网站|更新|小说)|超好用|观看最快的章节更新|.*[?？]{6,}.*)$/

export function dropJunkLines(paras: string[]): string[] {
  return paras.filter((p) => p.length > 0 && !JUNK_LINE_RE.test(p))
}
