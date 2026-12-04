import type { Book } from './types'

/** 章节表驱动的格式（txt / md / 在线小说）：整体进度 = 已读章 / 全部章（与 ReaderView 的 isChaptered 一致） */
export const isChapteredFormat = (format: string): boolean =>
  format === 'TXT' || format === 'MD' || format === 'NOVEL'

type ProgressLike = Pick<Book, 'progress' | 'currentChapter' | 'chapterLabel'>

/**
 * 是否已开始阅读：读过任意位置、离开过首章、或记录过章题。
 * 从未打开的书三者皆空（current_chapter=0、progress=0、chapter_label=''）。
 */
export const hasStartedReading = (b: ProgressLike): boolean =>
  b.progress > 0 || b.currentChapter > 0 || !!b.chapterLabel

/** 已读章数，封顶总章数（软删/重抓期间两者可能短暂不一致） */
export const readChaptersOf = (b: Pick<Book, 'readChapters' | 'totalChapters'>): number =>
  b.totalChapters > 0 ? Math.min(b.readChapters, b.totalChapters) : b.readChapters

/**
 * 书架 / 阅读历史 / 详情共用的进度语义：
 * - 章节书：已读章 / 全部章（单章阅读百分比只在阅读页展示）
 * - 其他格式：沿用整体阅读百分比 + 章题/页码
 * 返回文案（idle = 未开始时的占位）与进度条百分比（0..100）。
 */
export function readingProgress(
  b: ProgressLike & Pick<Book, 'format' | 'readChapters' | 'totalChapters'>,
  idle = '未读'
): { text: string; pct: number } {
  if (isChapteredFormat(b.format)) {
    if (!hasStartedReading(b) || b.totalChapters <= 0) {
      return { text: b.totalChapters > 0 ? `共 ${b.totalChapters} 章` : idle, pct: 0 }
    }
    const read = readChaptersOf(b)
    return { text: `已读 ${read} / ${b.totalChapters} 章`, pct: (read / b.totalChapters) * 100 }
  }
  if (b.progress > 0) {
    return { text: `${b.chapterLabel || ''} ${Math.round(b.progress)}%`.trim(), pct: b.progress }
  }
  return { text: b.totalChapters > 0 ? `共 ${b.totalChapters} 章` : idle, pct: 0 }
}
