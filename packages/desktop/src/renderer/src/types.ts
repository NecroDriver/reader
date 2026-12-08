export interface Book {
  id: number
  title: string
  author: string
  format: string
  coverIdx: number
  /** 章内阅读百分比（0..100）；章节书的整体进度看 readChapters / totalChapters */
  progress: number
  chapterLabel: string
  totalChapters: number
  currentChapter: number
  /** 已读章数：存活章中 idx <= currentChapter 的数量（章节书以外为 0） */
  readChapters: number
  originPath: string
  coverPath: string
  coverUrl: string
}
export interface BookDetail {
  id: number
  title: string
  author: string
  format: string
  coverIdx: number
  coverPath: string
  downloadUrl: string
  originPath: string
  tocUrl: string
  progress: number
  chapterLabel: string
  totalChapters: number
  currentChapter: number
  chapterCount: number
  readChapters: number
  createdAt: string
  /** 在线小说：目录页标示的站点更新时间（'' 表示没写/非在线小说） */
  siteUpdatedAt: string
}
export interface OpenedBook {
  id: number
  title: string
  author: string
  format: string
  totalChapters: number
  currentChapter: number
  progress: number
  cfi: string
  toc: { idx: number; title: string; dup: boolean }[]
}
export interface NovelJobState {
  bookId: number
  status: 'running' | 'paused' | 'idle' | 'error'
  done: number
  total: number
  currentTitle: string
  error?: string
}
/** 换源预览里的一个待补章：at = 建议插到库里第几章之前（null = 追加到末尾） */
export interface SourcePlanItem {
  url: string
  title: string
  at: number | null
  prevTitle: string
  nextTitle: string
  /** 以前换源时被取消勾选过（这次默认仍不勾） */
  skipped: boolean
}
/** 换源预览：新目录 + 自动匹配出的补抓清单 + 库里现有章节 */
export interface SourcePreview {
  ok: boolean
  error?: string
  title?: string
  tocCount: number
  matched: number
  siteUpdatedAt: string
  coverUrl: string
  items: SourcePlanItem[]
  library: { idx: number; title: string }[]
}
/** 用户确认后的换源计划：items = 要补抓的章及落位；skip = 取消勾选、以后也不再补的目录地址 */
export interface SourceApplyPlan {
  items: { url: string; at: number | null }[]
  skip: string[]
}
export interface PullLogEntry {
  at: string
  name: string
  added: number
  ok: boolean
  error?: string
  /** 手动拉取全部但没有任何启用源 */
  empty?: boolean
  /** 自定义结果文案（「更新全部」汇总行等） */
  note?: string
  /** 汇总行副文案（「无新章节」时列各书源更新时间） */
  detail?: string
  /** 小说抓取任务（订阅页「同步记录」里展示实时进度） */
  kind?: 'novel'
  bookId?: number
  running?: boolean
  paused?: boolean
  done?: number
  total?: number
}
export interface SyncProgress {
  done: number
  total: number
  name: string
  finished: boolean
}
export interface ImportOutcome {
  ok: boolean
  bookId?: number
  title?: string
  chapters?: number
  error?: string
}
export interface Shelf {
  books: Book[]
  lastSyncAt: string
}
export type ViewName = 'shelf' | 'store' | 'history' | 'settings'

export interface StoreResultItem {
  siteId: string
  siteName: string
  title: string
  author: string
  status: string
  category: string
  latestChapter: string
  tocUrl: string
  coverUrl: string
}

export interface HistoryItem {
  id: number
  title: string
  author: string
  format: string
  coverIdx: number
  coverPath: string
  coverUrl: string
  originPath: string
  progress: number
  chapterLabel: string
  totalChapters: number
  currentChapter: number
  readChapters: number
  lastReadAt: number
}

export interface CoverPickResult {
  ok: boolean
  canceled?: boolean
  error?: string
  name?: string
}
