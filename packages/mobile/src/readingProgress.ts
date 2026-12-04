import type { BookRow } from './types'

/**
 * 进度语义（与桌面端 readingProgress.ts 同规则）：
 * - 章节书（txt / md / 在线小说）：整体进度 = 已读章 / 全部章；单章阅读百分比只在阅读页展示
 * - 其他格式：沿用整体阅读百分比 + 章题
 * 书架 / 阅读历史共用，返回文案（idle = 未开始时的占位）与进度条百分比（0..100）。
 */

/** 章节表驱动的格式（与阅读器按 chapters 表装载正文的范围一致） */
export const isChapteredFormat = (format: string): boolean =>
  format === 'TXT' || format === 'MD' || format === 'NOVEL'

type ProgressLike = Pick<BookRow, 'progress' | 'current_chapter' | 'chapter_label'>

/** 带 SQL 计算的已读章数的行（书架行 / 历史行都有该列） */
type ReadChaptersLike = Pick<BookRow, 'total_chapters'> & { read_chapters: number }

/**
 * 是否已开始阅读：读过任意位置、离开过首章、或记录过章题。
 * 从未打开的书三者皆空（current_chapter=0、progress=0、chapter_label=''）。
 */
export const hasStartedReading = (b: ProgressLike): boolean =>
  b.progress > 0 || b.current_chapter > 0 || !!b.chapter_label

/** 已读章数，封顶总章数（软删/重抓期间两者可能短暂不一致） */
export const readChaptersOf = (b: ReadChaptersLike): number =>
  b.total_chapters > 0 ? Math.min(b.read_chapters, b.total_chapters) : b.read_chapters

/** 章节书是否按「已读 N / M 章」展示（已开始且有章） */
export const showsChapterProgress = (b: ProgressLike & Pick<BookRow, 'format' | 'total_chapters'>): boolean =>
  isChapteredFormat(b.format) && hasStartedReading(b) && b.total_chapters > 0

export function readingProgress(
  b: ProgressLike & Pick<BookRow, 'format'> & ReadChaptersLike,
  idle = '未读'
): { text: string; pct: number } {
  if (isChapteredFormat(b.format)) {
    if (!hasStartedReading(b) || b.total_chapters <= 0) {
      return { text: b.total_chapters > 0 ? `共 ${b.total_chapters} 章` : idle, pct: 0 }
    }
    const read = readChaptersOf(b)
    return { text: `已读 ${read} / ${b.total_chapters} 章`, pct: (read / b.total_chapters) * 100 }
  }
  if (b.progress > 0) {
    return { text: `${b.chapter_label || ''} ${Math.round(b.progress)}%`.trim(), pct: b.progress }
  }
  return { text: b.total_chapters > 0 ? `共 ${b.total_chapters} 章` : idle, pct: 0 }
}
