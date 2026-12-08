import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { hasStartedReading, isChapteredFormat, readChaptersOf } from './readingProgress'
import type { BookDetail, SourcePlanItem, SourcePreview } from './types'

/** 封面 src：mozhi-cover: 协议（Electron）；devMock 直接用 http 路径 */
export function coverSrc(coverPath: string): string {
  if (/^(https?:|\/|data:)/.test(coverPath)) return coverPath
  /* opaque path 形式：非 standard scheme，pathname 即文件名 */
  return `mozhi-cover:${coverPath}`
}

interface Props {
  bookId: number
  onClose: () => void
  /** 保存成功后通知书架刷新 */
  onChanged: () => void
}

const COVER_PALETTE = ['#221D17', '#B5402A', '#44523F', '#33424E', '#7A5C3E']

/** 书籍详情：编辑书名/作者、设置封面、查看来源与下载地址 */
export default function BookDetailModal({ bookId, onClose, onChanged }: Props): JSX.Element {
  const [detail, setDetail] = useState<BookDetail | null>(null)
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [downloadUrl, setDownloadUrl] = useState('')
  const [coverPath, setCoverPath] = useState('')
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [copyHint, setCopyHint] = useState('')
  const titleRef = useRef<HTMLInputElement>(null)
  /* 换源第二步（手动匹配）：预览结果 + 每章勾选/落位的用户决定 */
  const [preview, setPreview] = useState<SourcePreview | null>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [checks, setChecks] = useState<Record<string, boolean>>({})
  const [places, setPlaces] = useState<Record<string, number | null>>({})
  const [pickFor, setPickFor] = useState('')

  useEffect(() => {
    let alive = true
    void window.mozhi?.getBookDetail(bookId).then((d) => {
      if (!alive || !d) return
      setDetail(d)
      setTitle(d.title)
      setAuthor(d.author)
      setDownloadUrl(d.downloadUrl)
      setCoverPath(d.coverPath)
    })
    return () => {
      alive = false
    }
  }, [bookId])

  /* 打开即聚焦书名（无障碍：焦点进入对话框） */
  useEffect(() => {
    if (detail) titleRef.current?.focus()
  }, [detail])

  /* Esc 关闭 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  if (!detail) {
    return (
      <div className="dialog-mask" onClick={onClose}>
        <div className="dialog" onClick={(e) => e.stopPropagation()}>
          <p className="dialog-loading">加载中…</p>
        </div>
      </div>
    )
  }

  const dirty =
    title !== detail.title ||
    author !== detail.author ||
    downloadUrl !== detail.downloadUrl ||
    coverPath !== detail.coverPath

  const isOnline = !!detail.tocUrl
  const urlChanged = downloadUrl.trim() !== detail.downloadUrl

  const save = (): void => {
    if (!title.trim()) {
      setErr('书名不能为空')
      return
    }
    setErr('')
    setNotice('')
    setSaving(true)
    // 在线小说的「下载地址」是目录页：地址变了要走换源，不能当普通字段改——
    // 先解析新目录做预览，由用户逐章确认补抓清单与落位后再真正换源（见 confirmSource）
    const saveMeta = (): Promise<boolean> => {
      const patch: { title: string; author: string; downloadUrl?: string } = { title, author }
      if (!isOnline) patch.downloadUrl = downloadUrl
      return window.mozhi?.updateBook(bookId, patch) ?? Promise.resolve(false)
    }
    void (async () => {
      if (isOnline && urlChanged) {
        const url = downloadUrl.trim()
        const p = await window.mozhi.previewNovelSource(bookId, url)
        setSaving(false)
        if (!p.ok) {
          setErr(p.error || '目录页解析失败，请检查地址')
          return
        }
        setPreview(p)
        setPreviewUrl(url)
        setChecks(Object.fromEntries(p.items.map((it) => [it.url, !it.skipped])))
        setPlaces(Object.fromEntries(p.items.map((it) => [it.url, it.at])))
        setPickFor('')
        return
      }
      const ok = await saveMeta()
      setSaving(false)
      if (!ok) {
        setErr('保存失败，请重试')
        return
      }
      onChanged()
      onClose()
    })().catch((e) => {
      setSaving(false)
      setErr(e instanceof Error ? e.message : '保存失败，请重试')
    })
  }

  /** 换源预览确认：勾选的章按指定位置补抓，未勾选的记为跳过（以后不再补） */
  const confirmSource = (): void => {
    if (!preview) return
    const items = preview.items
      .filter((it) => checks[it.url])
      .map((it) => ({ url: it.url, at: places[it.url] ?? null }))
    const skip = preview.items.filter((it) => !checks[it.url]).map((it) => it.url)
    setErr('')
    setNotice('')
    setSaving(true)
    const saveMeta = (): Promise<boolean> =>
      window.mozhi?.updateBook(bookId, { title, author }) ?? Promise.resolve(false)
    void (async () => {
      const r = await window.mozhi.applyNovelSource(bookId, previewUrl, { items, skip })
      if (!r.ok) {
        setSaving(false)
        setErr(r.error || '换源失败，请重试')
        return
      }
      await saveMeta()
      const d = await window.mozhi?.getBookDetail(bookId)
      if (d) {
        setDetail(d)
        setDownloadUrl(d.downloadUrl)
        setTitle(d.title)
        setAuthor(d.author)
      }
      onChanged()
      setPreview(null)
      setSaving(false)
      const parts = [`共 ${r.chapters} 章`, `补抓 ${r.todo} 章`]
      if (skip.length) parts.push(`跳过 ${skip.length} 章`)
      setNotice(`已换到新目录页：${parts.join('，')}（进度见「同步记录」）`)
    })().catch((e) => {
      setSaving(false)
      setErr(e instanceof Error ? e.message : '换源失败，请重试')
    })
  }

  /** 库里第 idx 章的标题（落位文案用） */
  const libTitle = (idx: number | null | undefined): string => {
    if (idx === null || idx === undefined || !preview) return ''
    return preview.library.find((c) => c.idx === idx)?.title ?? `#${idx}`
  }
  const posText = (it: SourcePlanItem): string => {
    const at = places[it.url] ?? null
    return at === null ? '追加到末尾' : `插到「${libTitle(at)}」之前`
  }
  const setPlace = (url: string, v: string): void => {
    setPlaces((m) => ({ ...m, [url]: v === '' ? null : Number(v) }))
    setPickFor('')
  }
  /** 统一落位：'' = 按自动建议；'end' = 全部追加；数字 = 全部插到该章之前 */
  const bulkPlace = (v: string): void => {
    if (!preview) return
    const next: Record<string, number | null> = {}
    for (const it of preview.items) next[it.url] = v === '' ? it.at : v === 'end' ? null : Number(v)
    setPlaces(next)
    setPickFor('')
  }
  const checkedCount = preview ? preview.items.filter((it) => checks[it.url]).length : 0

  const pickCover = (): void => {
    void window.mozhi?.pickCover(bookId).then((r) => {
      if (r.ok && r.name) {
        setCoverPath(r.name)
        onChanged()
      } else if (r.error === 'format') {
        setErr('不支持的图片格式（请用 jpg/png/webp/bmp/gif）')
      }
    })
  }

  const clearCover = (): void => {
    void window.mozhi?.clearCover(bookId).then(() => {
      setCoverPath('')
      onChanged()
    })
  }

  const copyText = (t: string): void => {
    void navigator.clipboard?.writeText(t).then(() => {
      setCopyHint('已复制')
      window.setTimeout(() => setCopyHint(''), 1500)
    })
  }

  const srcKind = detail.tocUrl
    ? '网页抓取'
    : detail.originPath
      ? '本地文件'
      : detail.format === 'NOVEL'
        ? '在线书籍'
        : '内置'
  const srcPath = detail.tocUrl || detail.originPath || ''
  // 书源更新距今超过 7 天才提示（站点偶有休刊，几天不更属正常）
  const staleDays = (() => {
    if (!detail.siteUpdatedAt) return 0
    const days = Math.floor((Date.now() - Date.parse(detail.siteUpdatedAt.slice(0, 10))) / 86400_000)
    return days > 7 ? days : 0
  })()

  /* 换源第二步：逐章确认补抓清单与落位（自动匹配不一定对，位置以用户判断为准） */
  if (preview) {
    return (
      <div className="dialog-mask" onClick={onClose}>
        <div className="dialog dialog-wide" onClick={(e) => e.stopPropagation()}>
          <header className="dialog-head">
            <span className="dialog-eyebrow">SOURCE · 换源确认</span>
            <button className="dialog-close" onClick={onClose} title="关闭" aria-label="关闭">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M3 3l10 10M13 3L3 13" />
              </svg>
            </button>
          </header>
          <div className="align-body">
            <p className="align-summary">
              新目录页《{preview.title || title}》共 <b>{preview.tocCount}</b> 章
              {preview.siteUpdatedAt && <> · 站点更新 {preview.siteUpdatedAt}</>}
              {' · '}与书库对上 <b>{preview.matched}</b> 章
              {' · '}需补抓 <b className="align-count">{checkedCount}</b> 章
            </p>
            <div className="align-tools">
              <span className="align-tools-label">统一落位</span>
              <select className="sf-input align-bulk" value="" onChange={(e) => bulkPlace(e.target.value)} aria-label="统一落位">
                <option value="">按自动建议</option>
                <option value="end">全部追加到末尾</option>
                {preview.library.map((c) => (
                  <option key={c.idx} value={c.idx}>
                    全部插到「{c.title}」之前
                  </option>
                ))}
              </select>
            </div>
            {preview.items.length === 0 ? (
              <p className="form-hint">目录里的章都已在书库中，确认后只切换书源。</p>
            ) : (
              <ul className="align-list">
                {preview.items.map((it) => {
                  const on = !!checks[it.url]
                  return (
                    <li key={it.url} className={'align-row' + (on ? '' : ' off')}>
                      <label className="align-check">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={(e) => setChecks((m) => ({ ...m, [it.url]: e.target.checked }))}
                        />
                        <span className="align-title" title={it.title}>
                          {it.title}
                        </span>
                      </label>
                      <span className="align-pos">
                        {it.skipped && <em className="align-tag">曾跳过</em>}
                        {posText(it)}
                      </span>
                      {pickFor === it.url ? (
                        <select
                          className="sf-input align-pick"
                          value={places[it.url] ?? ''}
                          onChange={(e) => setPlace(it.url, e.target.value)}
                          autoFocus
                          aria-label={`${it.title} 的落位`}
                        >
                          <option value="">追加到末尾</option>
                          {preview.library.map((c) => (
                            <option key={c.idx} value={c.idx}>
                              插到「{c.title}」之前
                            </option>
                          ))}
                        </select>
                      ) : (
                        <button className="mini-copy align-edit" onClick={() => setPickFor(it.url)} disabled={!on}>
                          改位置
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
            <p className="form-hint">
              勾选的章会按指定位置补抓（位置指书库里现有的章）；不勾的章记为跳过，以后「更新全部」也不会再补回来。
            </p>
            {err && <p className="form-err">{err}</p>}
          </div>
          <footer className="dialog-foot">
            <button
              className="btn sm ghost"
              onClick={() => {
                setPreview(null)
                setErr('')
              }}
            >
              返回修改
            </button>
            <button className="btn sm ghost" onClick={onClose}>
              取消
            </button>
            <button className="btn sm primary" disabled={saving} onClick={confirmSource}>
              {saving ? '处理中…' : `确认换源${checkedCount ? `并补抓 ${checkedCount} 章` : ''}`}
            </button>
          </footer>
        </div>
      </div>
    )
  }

  return (
    <div
      className="dialog-mask"
      onClick={() => {
        onClose()
      }}
    >
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <header className="dialog-head">
          <span className="dialog-eyebrow">DETAILS · 书籍详情</span>
          <button className="dialog-close" onClick={onClose} title="关闭" aria-label="关闭">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" />
            </svg>
          </button>
        </header>

        <div className="detail-body">
          <div className="detail-cover-col">
            <button
              className={'detail-cover' + (coverPath ? ' has-img' : '')}
              onClick={pickCover}
              title="点击更换封面图片"
            >
              {coverPath ? (
                <img className="detail-cover-img" src={coverSrc(coverPath)} alt="封面" />
              ) : (
                <span
                  className="detail-cover-fallback"
                  style={{ background: COVER_PALETTE[detail.coverIdx % COVER_PALETTE.length] }}
                >
                  <span className="cover-title">{detail.title}</span>
                  <span className="cover-author">{detail.author}</span>
                </span>
              )}
              <span className="detail-cover-veil">
                {coverPath ? '更换封面' : '设置封面'}
                <small>jpg / png / webp</small>
              </span>
            </button>
            {coverPath && (
              <button className="detail-cover-reset" onClick={clearCover}>
                恢复默认封面
              </button>
            )}
          </div>

          <div className="detail-form">
            <div className="form-row">
              <label htmlFor="bd-title">书名</label>
              <input
                id="bd-title"
                ref={titleRef}
                className="sf-input grow"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="书名"
              />
            </div>
            <div className="form-row">
              <label htmlFor="bd-author">作者</label>
              <input
                id="bd-author"
                className="sf-input grow"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="作者（可留空）"
              />
            </div>
            <div className="form-row">
              <label htmlFor="bd-url">{isOnline ? '目录页（书源）' : '下载地址'}</label>
              <input
                id="bd-url"
                className="sf-input grow"
                type="url"
                value={downloadUrl}
                onChange={(e) => setDownloadUrl(e.target.value)}
                placeholder={
                  isOnline
                    ? '站点停更时可换成其他站的目录页，保存后只补缺的章'
                    : '有下载地址时填写，可一键打开'
                }
              />
              {/^https?:\/\//.test(downloadUrl.trim()) && (
                <a
                  className="icon-btn"
                  href={downloadUrl.trim()}
                  target="_blank"
                  rel="noreferrer"
                  title="在浏览器打开"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                    <path d="M6 3H3v10h10v-3" />
                    <path d="M9 3h4v4M13 3L7 9" />
                  </svg>
                </a>
              )}
            </div>

            <dl className="detail-meta">
              <div className="meta-line">
                <dt>格式</dt>
                <dd>
                  {detail.format}
                  {detail.chapterCount > 0 && ` · ${detail.chapterCount} 章`}
                </dd>
              </div>
              <div className="meta-line">
                <dt>来源</dt>
                <dd>
                  <span className="src-badge">{srcKind}</span>
                </dd>
              </div>
              {srcPath && (
                <div className="meta-line">
                  <dt>{detail.tocUrl ? '目录页' : '文件路径'}</dt>
                  <dd className="mono-path">
                    <span className="path-text">{srcPath}</span>
                    <button className="mini-copy" onClick={() => copyText(srcPath)} title="复制">
                      {copyHint || '复制'}
                    </button>
                  </dd>
                </div>
              )}
              {isOnline && (
                <div className="meta-line">
                  <dt>书源更新</dt>
                  <dd>
                    {detail.siteUpdatedAt || '—'}
                    {staleDays > 0 && <span className="meta-warn"> · 已 {staleDays} 天没更新</span>}
                  </dd>
                </div>
              )}
              <div className="meta-line">
                <dt>进度</dt>
                <dd>
                  {isChapteredFormat(detail.format)
                    ? hasStartedReading(detail)
                      ? `已读 ${readChaptersOf(detail)} / ${detail.totalChapters} 章${
                          detail.chapterLabel ? ` · ${detail.chapterLabel}` : ''
                        }`
                      : '未开始'
                    : detail.progress > 0
                      ? `${Math.round(detail.progress)}%${detail.chapterLabel ? ` · ${detail.chapterLabel}` : ''}`
                      : '未开始'}
                </dd>
              </div>
              <div className="meta-line">
                <dt>导入时间</dt>
                <dd>{detail.createdAt || '—'}</dd>
              </div>
            </dl>
          </div>
        </div>

        {err && <p className="form-err">{err}</p>}
        {notice && <p className="form-hint">{notice}</p>}

        <footer className="dialog-foot">
          <span className={'dirty-hint' + (dirty ? ' show' : '')}>有未保存的修改</span>
          <button className="btn sm ghost" onClick={onClose}>
            取消
          </button>
          <button className={'btn sm' + (dirty ? ' primary' : '')} disabled={saving || !dirty} onClick={save}>
            {saving ? '处理中…' : isOnline && urlChanged ? '验证并换源' : '保存修改'}
          </button>
        </footer>
      </div>
    </div>
  )
}
