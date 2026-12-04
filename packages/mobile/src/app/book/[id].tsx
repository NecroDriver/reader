import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { useSQLiteContext } from 'expo-sqlite'
import {
  Modal,
  Pressable,
  ScrollView,
  Text,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { LH_CHOICES, MAX_SIZE, MIN_SIZE, usePrefs } from '../../theme'
import { dropJunkLines } from '../../chapterText'
import { getBook, getChapter, getSetting, getToc, saveProgress, setSetting } from '../../db'
import { THEMES, type TocRow } from '../../types'

/* 目录分页：一章一行渲染成本 ≈37px；千章书全量渲染必卡，
   每次只挂 PAGE 行，滚动近底自动追加；打开时窗口直接落在当前章。 */
const PAGE = 150
const ROW_EST = 37

/* 章内连读：正文是一叠已装载章节（打开=当前章，滚动近底自动向下追加），
   阅读到章尾继续下滑即无缝续读下一章；进度取视口顶端所在章的章内比例。 */
type LoadedCh = { idx: number; title: string; paras: string[] }

export default function Reader(): React.JSX.Element | null {
  const { id } = useLocalSearchParams<{ id: string }>()
  const bookId = Number(id)
  const db = useSQLiteContext()
  const insets = useSafeAreaInsets()
  const { theme, setTheme, size, setSize, lh, setLh } = usePrefs()
  const t = THEMES[theme]

  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [toc, setToc] = useState<TocRow[]>([])
  const [chIdx, setChIdx] = useState(0)
  const [loaded, setLoaded] = useState<LoadedCh[]>([])
  const [pct, setPct] = useState(0)
  const [pop, setPop] = useState(false)
  /* 控制层：点正文呼出（遮罩+顶栏+底部快捷面板），再点正文/点遮罩收起 */
  const [overlay, setOverlay] = useState(false)
  const [tocOpen, setTocOpen] = useState(false)
  /* 目录：倒序开关（持久 settings 表）+ 已渲染窗口 [tocStart, tocStart+tocLimit) */
  const [tocDesc, setTocDesc] = useState(false)
  const [tocStart, setTocStart] = useState(0)
  const [tocLimit, setTocLimit] = useState(PAGE)

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const tocScrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const last = useRef({ idx: 0, pct: 0, label: '' })
  /* 章节即时值：onScroll 的闭包会滞后于 goChapter 的 setChIdx，
     scrollTo(0) 触发的迟到滚动事件若用旧闭包会把上一章写回进度表 */
  const chRef = useRef({ idx: 0, title: '' })
  const pendingSave = useRef(false)
  /* 各章块在滚动内容里的 y/高度（onLayout 回填，不触发渲染） */
  const blockYs = useRef<Record<number, { y: number; h: number }>>({})
  /* 连读追加防重入 */
  const appending = useRef(false)
  /* 打开书时待恢复的位置（章 idx + 章内百分比）：只在首个章块完成布局后消费一次，切章不消费 */
  const restoreRef = useRef<{ idx: number; pct: number } | null>(null)
  /* 视口高度（ScrollView onLayout 回填，与滚动事件的 layoutMeasurement.height 同源） */
  const viewHRef = useRef(0)

  const flush = useCallback(
    (idx: number, p: number, label: string): void => {
      last.current = { idx, pct: p, label }
      pendingSave.current = false
      void saveProgress(db, bookId, idx, p, label)
    },
    [db, bookId]
  )

  const note = useCallback(
    (idx: number, p: number, label: string): void => {
      last.current = { idx, pct: p, label }
      pendingSave.current = true
    },
    []
  )

  /* 打开书：读元数据 + 恢复章节 + 读目录排序偏好 + 装载首个章块 */
  useEffect(() => {
    let alive = true
    void (async () => {
      const b = await getBook(db, bookId)
      if (!b || !alive) return
      setTitle(b.title)
      setAuthor(b.author)
      const rows = await getToc(db, bookId)
      if (!alive) return
      setToc(rows)
      /* 恢复章按真实 idx 在目录（存活章）中定位：软删章留下 idx 空洞后 current_chapter 既不是
         目录行位置、也可能指向已删章 → 收敛到最近的存活章（向后优先，否则末章） */
      const start = rows.some((r) => r.idx === b.current_chapter)
        ? b.current_chapter
        : (rows.find((r) => r.idx >= b.current_chapter) ?? rows[rows.length - 1])?.idx ?? 0
      chRef.current = { idx: start, title: b.chapter_label }
      setChIdx(start)
      note(start, b.progress, b.chapter_label)
      setPct(b.progress)
      restoreRef.current = b.progress > 0 ? { idx: start, pct: b.progress } : null
      const row = rows.length > 0 ? await getChapter(db, bookId, start) : null
      if (!alive) return
      blockYs.current = {}
      setLoaded([
        {
          idx: start,
          title: row?.title ?? rows.find((r) => r.idx === start)?.title ?? '',
          paras: dropJunkLines((row?.content ?? '').split('\n').filter((p: string) => p.trim().length > 0))
        }
      ])
      const d = await getSetting(db, 'toc_desc')
      if (alive && d === '1') setTocDesc(true)
    })()
    return () => {
      alive = false
    }
  }, [db, bookId, note])

  /* 退出兜底：把未落库的进度写回 */
  useEffect(() => {
    return () => {
      if (pendingSave.current) flush(last.current.idx, last.current.pct, last.current.label)
    }
  }, [flush])

  /* 装载单个章块（跳章/连读追加共用） */
  const loadBlock = useCallback(
    (idx: number): Promise<LoadedCh> =>
      getChapter(db, bookId, idx).then(
        (r): LoadedCh => ({
          idx,
          title: r?.title ?? toc.find((x) => x.idx === idx)?.title ?? '',
          paras: dropJunkLines((r?.content ?? '').split('\n').filter((p: string) => p.trim().length > 0))
        })
      ),
    [db, bookId, toc]
  )

  /** 相邻活章步进：软删墓碑（deleted=1）从目录消失后 idx±1 可能是死行，
      必须按目录行位置走；越界返回 -1 */
  const stepIdx = useCallback(
    (idx: number, dir: 1 | -1): number => {
      const pos = toc.findIndex((t) => t.idx === idx)
      return pos >= 0 ? (toc[pos + dir]?.idx ?? -1) : -1
    },
    [toc]
  )
  /** 当前章的目录行位置（0 基，供 N/M 与上下章禁用态使用） */
  const chPos = useMemo(() => toc.findIndex((t) => t.idx === chIdx), [toc, chIdx])

  const goChapter = useCallback(
    (idx: number): void => {
      const t = toc.find((x) => x.idx === idx)
      if (!t) return
      const label = t.title
      chRef.current = { idx, title: label }
      /* 主动跳章一律置顶，丢弃打开书时尚未消费的恢复位置 */
      restoreRef.current = null
      setChIdx(idx)
      note(idx, 0, label)
      setPct(0)
      blockYs.current = {}
      setLoaded([])
      void loadBlock(idx).then((blk) => setLoaded([blk]))
      scrollRef.current?.scrollTo({ y: 0, animated: false })
    },
    [toc, note, loadBlock]
  )

  /* 滚动 → 进度 + 章尾连读追加（节流 800ms 落库；章节取即时 ref，防迟到事件串章）
     进度取「视口顶端所在章块」的章内比例；离内容底 <500px 时预取下一章续读。 */
  const onScroll = useCallback(
    (e: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }): void => {
      const { y } = e.nativeEvent.contentOffset
      const vh = e.nativeEvent.layoutMeasurement.height
      const ch = e.nativeEvent.contentSize.height
      let act: LoadedCh | undefined = loaded[0]
      for (const b of loaded) {
        const L = blockYs.current[b.idx]
        if (L && L.y <= y + 64) act = b
      }
      if (!act) return
      const L = blockYs.current[act.idx]
      const p = L
        ? Math.min(100, Math.max(0, Math.round(((y - L.y) / Math.max(1, L.h - vh)) * 100)))
        : 0
      setPct(p)
      if (act.idx !== chIdx) setChIdx(act.idx)
      chRef.current = { idx: act.idx, title: act.title }
      note(act.idx, p, act.title)
      /* 章尾连读：近底且还有下一章 → 追加装载（步进走活章，防踩软删墓碑行） */
      const tail = loaded[loaded.length - 1]
      const nxt = tail ? stepIdx(tail.idx, 1) : -1
      if (tail && ch - (y + vh) < 500 && nxt >= 0 && !appending.current) {
        appending.current = true
        void loadBlock(nxt)
          .then((blk) => setLoaded((s) => (s.some((x) => x.idx === blk.idx) ? s : [...s, blk])))
          .finally(() => {
            appending.current = false
          })
      }
    },
    [loaded, stepIdx, chIdx, note, loadBlock]
  )

  useEffect(() => {
    const h = setTimeout(() => {
      if (pendingSave.current) flush(last.current.idx, last.current.pct, last.current.label)
    }, 800)
    return () => clearTimeout(h)
  }, [pct, flush])

  /* 目录展示序：倒序时整表反转（useMemo 须在早退 return 之前调用） */
  const ordered = useMemo(
    () => (tocDesc ? [...toc].reverse() : toc),
    [toc, tocDesc]
  )

  if (!id) return null

  /* ---------- 目录展示：排序 + 分页窗口（focusRow 等在渲染体中定义） ---------- */
  const rendered = ordered.slice(tocStart, tocStart + tocLimit)
  /* 当前章在展示序中的行号（倒序时从尾数） */
  const curRow = tocDesc ? toc.length - 1 - chIdx : chIdx

  /* 窗口平移到含 row ± 缓冲（前 40 后 110），并滚过去 */
  const focusRow = (row: number): void => {
    setTocStart(Math.max(0, row - 40))
    setTocLimit(PAGE)
    setTimeout(() => {
      tocScrollRef.current?.scrollTo({ y: Math.max(0, (row - Math.max(0, row - 40)) * ROW_EST - 40), animated: false })
    }, 60)
  }

  const openToc = (): void => {
    setTocOpen(true)
    focusRow(curRow)
  }

  const toggleTocDesc = (): void => {
    const nd = !tocDesc
    setTocDesc(nd)
    void setSetting(db, 'toc_desc', nd ? '1' : '0')
    setTocStart(0)
    setTocLimit(PAGE)
    focusRow(nd ? toc.length - 1 - chIdx : chIdx)
  }

  const onTocScroll = (e: {
    nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } }
  }): void => {
    /* 近底自动向下扩一页，免手动点 */
    const { y } = e.nativeEvent.contentOffset
    const max = e.nativeEvent.contentSize.height - e.nativeEvent.layoutMeasurement.height
    if (max - y < 600 && tocStart + tocLimit < ordered.length) {
      setTocLimit((l) => Math.min(ordered.length - tocStart, l + PAGE))
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      {/* 正文：一叠章块（滚动近底自动续下一章）。沉浸式阅读：顶/底栏平时隐藏，点正文呼出控制层 */}
      <ScrollView
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={120}
        onLayout={(e) => {
          viewHRef.current = e.nativeEvent.layout.height
        }}
        contentContainerStyle={{
          paddingHorizontal: 22,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 28
        }}
      >
        <Pressable onPress={() => setOverlay((v) => !v)} style={{}} accessible={false} focusable={false}>
        {loaded.map((b, bi) => (
          <View
            key={b.idx}
            onLayout={(e) => {
              const { y, height } = e.nativeEvent.layout
              blockYs.current[b.idx] = { y, h: height }
              /* 打开书按保存的章内百分比定位（含 100%：停在章末，下滑即续读下一章）。
                 只在首块首次布局时消费一次；之后的字号变化/连读追加重排不再触发 */
              const pending = restoreRef.current
              if (bi !== 0 || !pending || pending.idx !== b.idx) return
              restoreRef.current = null
              /* 等一帧：ScrollView 自身的 onLayout 与原生侧内容尺寸都要就位，过早 scrollTo 会被旧尺寸钳位 */
              requestAnimationFrame(() => {
                const vh = viewHRef.current
                if (vh <= 0) return
                const denom = Math.max(0, height - vh)
                const target = y + denom * (pending.pct / 100)
                if (target > 0) scrollRef.current?.scrollTo({ y: target, animated: false })
              })
            }}
          >
            <Text
              style={{
                color: t.ink,
                fontSize: bi === 0 ? 20 : 16,
                fontWeight: '600',
                textAlign: 'center',
                marginTop: bi === 0 ? 0 : 34,
                marginBottom: bi === 0 ? 22 : 16
              }}
            >
              {b.title}
            </Text>
            {b.paras.map((p, i) => (
              <Text
                key={i}
                style={{
                  color: t.ink,
                  fontSize: size,
                  lineHeight: Math.round(size * lh),
                  marginBottom: size * 0.9,
                  textAlign: 'justify'
                }}
              >
                {p}
              </Text>
            ))}
          </View>
        ))}
        {/* 章末导航：44px 胶囊大按钮（整块可点），中间计数 */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            borderTopWidth: 1,
            borderTopColor: t.line,
            marginTop: 18,
            paddingTop: 16,
            paddingBottom: 10
          }}
        >
          <Pressable
            accessibilityLabel="上一章"
            disabled={loaded.length === 0 || stepIdx(loaded[0].idx, -1) < 0}
            onPress={() => goChapter(stepIdx(loaded[0]?.idx ?? -1, -1))}
            style={{
              flex: 1,
              minHeight: 44,
              borderRadius: 22,
              backgroundColor: t.surface2,
              borderWidth: 1,
              borderColor: t.lineStrong,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: loaded.length === 0 || stepIdx(loaded[0].idx, -1) < 0 ? 0.35 : 1
            }}
          >
            <Text style={{ color: t.seal, fontSize: 15 }}>上一章</Text>
          </Pressable>
          <View style={{ width: 58, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: t.muted, fontSize: 12 }}>
              {toc.findIndex((x) => x.idx === (loaded[loaded.length - 1]?.idx ?? -1)) + 1} / {toc.length}
            </Text>
          </View>
          <Pressable
            accessibilityLabel="下一章"
            disabled={loaded.length === 0 || stepIdx(loaded[loaded.length - 1]?.idx ?? -1, 1) < 0}
            onPress={() => goChapter(stepIdx(loaded[loaded.length - 1]?.idx ?? -1, 1))}
            style={{
              flex: 1,
              minHeight: 44,
              borderRadius: 22,
              backgroundColor: t.sealSoft,
              borderWidth: 1,
              borderColor: t.seal,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: loaded.length === 0 || stepIdx(loaded[loaded.length - 1]?.idx ?? -1, 1) < 0 ? 0.35 : 1
            }}
          >
            <Text style={{ color: t.seal, fontSize: 15 }}>下一章</Text>
          </Pressable>
        </View>
        </Pressable>
      </ScrollView>

      {/* 控制层：遮罩 + 顶栏 + 底部快捷面板（上一章/下一章 + 目录/排版） */}
      {overlay ? (
        <>
          <Pressable
            accessibilityLabel="收起控制层"
            onPress={() => {
              setOverlay(false)
              setPop(false)
            }}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,.32)' }}
          />
          {/* 顶栏（呼出态）：返回 + 章题（滚动联动）+ 书名·位置·进度 */}
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              backgroundColor: t.surface,
              borderBottomWidth: 1,
              borderBottomColor: t.line,
              paddingTop: insets.top + 6,
              paddingBottom: 8,
              paddingHorizontal: 12,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8
            }}
          >
            <Pressable accessibilityLabel="返回书架" onPress={() => router.back()} hitSlop={8}>
              <Text style={{ color: t.seal, fontSize: 15 }}>←</Text>
            </Pressable>
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={{ color: t.ink, fontSize: 15, fontWeight: '600' }}>
                {loaded.find((b) => b.idx === chIdx)?.title ?? toc.find((x) => x.idx === chIdx)?.title ?? title}
              </Text>
              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
                {title} · {chPos + 1}/{toc.length} · {pct}%
              </Text>
            </View>
          </View>
          {/* 底部快捷面板：上一章/下一章 44px 胶囊 + 目录/排版 */}
          <View
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: t.surface,
              borderTopWidth: 1,
              borderTopColor: t.line,
              paddingTop: 10,
              paddingBottom: insets.bottom + 8,
              paddingHorizontal: 16
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <Pressable
                accessibilityLabel="上一章"
                disabled={chPos <= 0}
                onPress={() => goChapter(stepIdx(chIdx, -1))}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 22,
                  backgroundColor: t.surface2,
                  borderWidth: 1,
                  borderColor: t.lineStrong,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: chPos <= 0 ? 0.35 : 1
                }}
              >
                <Text style={{ color: t.seal, fontSize: 15 }}>上一章</Text>
              </Pressable>
              <View style={{ width: 58, alignItems: 'center', justifyContent: 'center' }}>
                <Text style={{ color: t.muted, fontSize: 12 }}>
                  {chPos + 1} / {toc.length}
                </Text>
              </View>
              <Pressable
                accessibilityLabel="下一章"
                disabled={chPos < 0 || chPos >= toc.length - 1}
                onPress={() => goChapter(stepIdx(chIdx, 1))}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 22,
                  backgroundColor: t.sealSoft,
                  borderWidth: 1,
                  borderColor: t.seal,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: chPos < 0 || chPos >= toc.length - 1 ? 0.35 : 1
                }}
              >
                <Text style={{ color: t.seal, fontSize: 15 }}>下一章</Text>
              </Pressable>
            </View>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable
                accessibilityLabel="目录"
                onPress={openToc}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 10,
                  backgroundColor: t.surface2,
                  borderWidth: 1,
                  borderColor: t.lineStrong,
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <Text style={{ color: t.ink2, fontSize: 14 }}>目录</Text>
              </Pressable>
              <Pressable
                accessibilityLabel="排版"
                onPress={() => setPop((v) => !v)}
                style={{
                  flex: 1,
                  minHeight: 44,
                  borderRadius: 10,
                  backgroundColor: t.surface2,
                  borderWidth: 1,
                  borderColor: t.lineStrong,
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <Text style={{ color: t.ink2, fontSize: 14 }}>排版</Text>
              </Pressable>
            </View>
          </View>
        </>
      ) : null}

      {/* 排版弹层：控制层呼出后，从底部面板上方展开 */}
      {overlay && pop ? (
        <View
          style={{
            position: 'absolute',
            left: 12,
            right: 12,
            bottom: insets.bottom + 128,
            backgroundColor: t.surface,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: t.line,
            padding: 14,
            gap: 12,
            elevation: 6
          }}
        >
          <Text style={{ color: t.muted, fontSize: 11, letterSpacing: 1 }}>主题</Text>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            {(Object.keys(THEMES) as (keyof typeof THEMES)[]).map((k) => (
              <Pressable
                key={k}
                accessibilityLabel={`主题 ${THEMES[k].label}`}
                onPress={() => setTheme(k)}
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  backgroundColor: THEMES[k].bg,
                  borderWidth: theme === k ? 2 : 1,
                  borderColor: theme === k ? THEMES[k].seal : t.lineStrong,
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <Text style={{ color: THEMES[k].ink, fontSize: 11 }}>{THEMES[k].label}</Text>
              </Pressable>
            ))}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: t.muted, fontSize: 11, letterSpacing: 1 }}>字号</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Pressable
                accessibilityLabel="减小字号"
                onPress={() => setSize(size - 1)}
                disabled={size <= MIN_SIZE}
                style={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center', opacity: size <= MIN_SIZE ? 0.35 : 1 }}
              >
                <Text style={{ color: t.ink, fontSize: 16 }}>−</Text>
              </Pressable>
              <Text style={{ color: t.ink, fontSize: 14, minWidth: 26, textAlign: 'center' }}>{size}</Text>
              <Pressable
                accessibilityLabel="增大字号"
                onPress={() => setSize(size + 1)}
                disabled={size >= MAX_SIZE}
                style={{ width: 30, height: 30, alignItems: 'center', justifyContent: 'center', opacity: size >= MAX_SIZE ? 0.35 : 1 }}
              >
                <Text style={{ color: t.ink, fontSize: 16 }}>＋</Text>
              </Pressable>
            </View>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: t.muted, fontSize: 11, letterSpacing: 1 }}>行距</Text>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              {LH_CHOICES.map((v) => (
                <Pressable
                  key={v}
                  onPress={() => setLh(v)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 6,
                    backgroundColor: lh === v ? t.sealSoft : 'transparent',
                    borderWidth: 1,
                    borderColor: lh === v ? t.seal : t.line
                  }}
                >
                  <Text style={{ color: lh === v ? t.seal : t.ink2, fontSize: 12 }}>{v}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>
      ) : null}

      {/* 目录抽屉（对标竞品）：宽面板 + 安全区头部（书名/作者/关闭）+ 工具行 + 章节行带字数 */}
      <Modal visible={tocOpen} animationType="slide" transparent onRequestClose={() => setTocOpen(false)}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityLabel="关闭目录"
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,.35)' }}
            onPress={() => setTocOpen(false)}
          />
          <View
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              right: 0,
              width: '92%',
              backgroundColor: t.surface,
              paddingLeft: 16,
              paddingRight: 12
            }}
          >
            {/* 头部块：避开状态栏（web 无安全区时保底留白，两端都不贴顶），书名 + 作者 + 关闭 */}
            <View
              style={{
                paddingTop: Math.max(insets.top, 16) + 8,
                paddingBottom: 10,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10
              }}
            >
              <View style={{ flex: 1, minHeight: 1 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: t.ink, fontSize: 17, fontWeight: '600', fontFamily: 'serif' }}
                >
                  {title || '目录'}
                </Text>
                {author ? (
                  <Text style={{ color: t.muted, fontSize: 12, marginTop: 3 }}>{author} 著</Text>
                ) : null}
              </View>
              <Pressable
                accessibilityLabel="关闭目录"
                onPress={() => setTocOpen(false)}
                hitSlop={8}
                style={{
                  width: 30,
                  height: 30,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 999,
                  backgroundColor: t.surface2
                }}
              >
                <Text style={{ color: t.ink2, fontSize: 14, lineHeight: 18 }}>✕</Text>
              </Pressable>
            </View>

            {/* 工具行：统计 + 正序/倒序 */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 8
              }}
            >
              <Text style={{ color: t.muted, fontSize: 11, letterSpacing: 2 }}>
                目录 · {toc.length} 章
                {tocStart + tocLimit < ordered.length || tocStart > 0
                  ? ` · 显示 ${tocStart + 1}-${tocStart + rendered.length}`
                  : ''}
              </Text>
              <Pressable
                accessibilityLabel={tocDesc ? '切换为正序排列' : '切换为倒序排列'}
                onPress={toggleTocDesc}
                hitSlop={8}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 999,
                  backgroundColor: tocDesc ? t.sealSoft : 'transparent',
                  borderWidth: 1,
                  borderColor: tocDesc ? t.seal : t.line
                }}
              >
                <Text style={{ color: tocDesc ? t.seal : t.ink2, fontSize: 11.5, fontWeight: '600' }}>
                  {tocDesc ? '倒序' : '正序'}
                </Text>
                <Text style={{ color: tocDesc ? t.seal : t.ink2, fontSize: 11 }}>
                  {tocDesc ? '↑' : '↓'}
                </Text>
              </Pressable>
            </View>

            {(curRow < tocStart || curRow >= tocStart + tocLimit) && toc.length > PAGE && (
              <Pressable
                accessibilityLabel="跳到正在读"
                onPress={() => focusRow(curRow)}
                style={{
                  alignSelf: 'flex-start',
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 999,
                  backgroundColor: t.sealSoft,
                  marginBottom: 6
                }}
              >
                <Text style={{ color: t.seal, fontSize: 12 }}>
                  跳到正在读 · {(toc.find((x) => x.idx === chIdx)?.title ?? '').slice(0, 10)}
                </Text>
              </Pressable>
            )}

            <ScrollView
              ref={tocScrollRef}
              onScroll={onTocScroll}
              scrollEventThrottle={200}
              contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
            >
              {tocStart > 0 && (
                <Pressable
                  accessibilityLabel="加载前面章节"
                  onPress={() => {
                    const before = tocStart
                    setTocStart(Math.max(0, tocStart - PAGE))
                    if (before - PAGE < 0) setTocLimit((l) => l + before)
                    setTimeout(() => {
                      tocScrollRef.current?.scrollTo({ y: 0, animated: false })
                    }, 60)
                  }}
                  style={{
                    alignItems: 'center',
                    paddingVertical: 10,
                    marginBottom: 6,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: t.line
                  }}
                >
                  <Text style={{ color: t.ink2, fontSize: 12.5 }}>
                    ↑ 加载前面（还有 {tocStart} 章）
                  </Text>
                </Pressable>
              )}
              {rendered.map((c) => (
                <Pressable
                  key={c.idx}
                  onPress={() => {
                    setTocOpen(false)
                    goChapter(c.idx)
                  }}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingVertical: 10,
                    paddingHorizontal: 4,
                    borderBottomWidth: 1,
                    borderBottomColor: t.line,
                    backgroundColor: c.idx === chIdx ? t.sealSoft : 'transparent',
                    borderRadius: 4
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      color: c.idx === chIdx ? t.seal : t.ink2,
                      fontSize: 13,
                      fontWeight: c.idx === chIdx ? '600' : '400'
                    }}
                  >
                    {c.title}
                  </Text>
                  {typeof c.chars === 'number' && c.chars > 0 ? (
                    <Text style={{ color: t.muted, fontSize: 10.5, fontVariant: ['tabular-nums'] }}>
                      {c.chars.toLocaleString()}
                    </Text>
                  ) : null}
                </Pressable>
              ))}
              {tocStart + tocLimit < ordered.length && (
                <Pressable
                  accessibilityLabel="加载更多章节"
                  onPress={() => setTocLimit((l) => Math.min(ordered.length - tocStart, l + PAGE))}
                  style={{
                    alignItems: 'center',
                    paddingVertical: 12,
                    marginVertical: 6,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: t.line
                  }}
                >
                  <Text style={{ color: t.ink2, fontSize: 12.5 }}>
                    加载更多（还剩 {ordered.length - tocStart - rendered.length} 章）
                  </Text>
                </Pressable>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  )
}
