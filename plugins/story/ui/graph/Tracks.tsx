import { AnnotationToggle, NodeAnnotations, useAnnotations } from '../Annotations'
import { menuAt, type ListMenu } from './Records'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { call, messageOf, sdk } from '../api'
import { nodeLabel } from '../copy'
import { DetailApp, type DetailState } from '../detail/App'
import { NewNodeSelect } from './NewNodeSelect'
import { chapterClips, keyOf, linkedSpans, nodeKey, previewSpans, sameSpan, type Clip, type Kind, type Span, type Spans } from './trackClips'
import './tracks.css'

type Row = Record<string, unknown>
type Creation = Kind | 'episode' | 'manuscript'
type TrackDraft = { spans: Spans; base: Record<string, Span | null> }
type Drag = { clip: Clip; edge: 'start' | 'end' | 'move'; startX: number; moved: boolean; span: Span }
const MIN_MS = 100
const creationTypes = ['beat', 'shot', 'scene', 'episode', 'manuscript'] as const
const kinds: Kind[] = ['beat', 'scene', 'shot']
const clock = (ms: number) => {
  const seconds = Math.floor(ms / 1000)
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(Math.floor(ms / 10) % 100).padStart(2, '0')}`
}
function lanesFor(clips: Clip[]) {
  const lanes: Clip[][] = []
  for (const clip of clips.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const lane = lanes.find((group) => group.at(-1)!.end <= clip.start)
    if (lane) lane.push(clip)
    else lanes.push([clip])
  }
  return lanes.length ? lanes : [[]]
}

export function Tracks({ rows, dbPath, loading, onDirty, onReload, onShotsSaved, historyTarget }: {
  rows: Record<string, Row[]>; dbPath: string; loading: boolean
  onDirty: (dirty: boolean) => void
  onReload: () => void
  onShotsSaved: (spans: Record<number, Span>) => void
  historyTarget?: { episode: number }
}) {
  const annotations = useAnnotations()
  const [notesShown, setNotesShown] = useState(false)
  const [noteMenu, setNoteMenu] = useState<ListMenu>()
  const [episode, setEpisode] = useState<number>()
  const [preferredManuscript, setPreferredManuscript] = useState<number>()
  const [zoom, setZoom] = useState(46)
  const [snap, setSnap] = useState(true)
  const [playhead, setPlayhead] = useState(0)
  const [selected, setSelected] = useState<Clip>()
  const [inspector, setInspector] = useState<DetailState>()
  const [stored, setStored] = useState<Record<string, Span>>({})
  const [draft, setDraft] = useState<Record<string, Span>>({})
  const [detailDirty, setDetailDirty] = useState(false)
  const [dragGhost, setDragGhost] = useState<Spans>()
  const [insertion, setInsertion] = useState<'before' | 'after' | 'end'>('after')
  const [busy, setBusy] = useState(false)
  const [readyEpisode, setReadyEpisode] = useState<number>()
  const [error, setError] = useState('')
  const drag = useRef<Drag>()
  const scroll = useRef<HTMLDivElement>(null)
  const detailSave = useRef<(() => Promise<boolean>) | null>(null)
  const draftBase = useRef<Record<string, Span | null>>({})
  const clipDirtyRef = useRef(false)
  const registerSave = useCallback((save: (() => Promise<boolean>) | null) => { detailSave.current = save }, [])
  const manuscripts = rows.manuscript ?? []
  const episodes = rows.episode ?? []
  const episodesWithShots = useMemo(() => {
    const sceneIds = new Set((rows.shot ?? []).map((row) => Number(row.scene_id)))
    return new Set((rows.scene ?? []).filter((row) => sceneIds.has(Number(row.id))).map((row) => Number(row.episode_id)))
  }, [rows.shot, rows.scene])
  const preferred = manuscripts.find((row) => Number(row.id) === preferredManuscript)
  const withShots = episodes.find((row) => episodesWithShots.has(Number(row.id)))
  const manuscriptId = preferred ? Number(preferred.id) : withShots ? Number(withShots.manuscript_id)
    : manuscripts.length ? Number(manuscripts[0].id) : undefined
  const chapters = episodes.filter((row) => Number(row.manuscript_id) === manuscriptId)
  const current = chapters.find((row) => Number(row.id) === episode)
    ?? chapters.find((row) => episodesWithShots.has(Number(row.id))) ?? chapters[0]
  const episodeId = current ? Number(current.id) : undefined
  const clipDirty = Object.keys(draft).length > 0
  clipDirtyRef.current = clipDirty
  const dirty = clipDirty || detailDirty
  const scale = zoom / 1000

  const restoredEpisode = useRef<typeof historyTarget>()
  useEffect(() => {
    if (!historyTarget || historyTarget === restoredEpisode.current) return
    const chapter = (rows.episode ?? []).find(({ id }) => Number(id) === historyTarget.episode)
    if (!chapter) return
    restoredEpisode.current = historyTarget
    if (episodeId === historyTarget.episode) return
    setPreferredManuscript(Number(chapter.manuscript_id))
    setEpisode(historyTarget.episode)
    setSelected(undefined)
    setInspector(undefined)
  }, [episodeId, historyTarget, rows.episode])

  const historyScope = JSON.stringify(['tracks', dbPath, episodeId])
  const applyDraft = useCallback(({ spans, base }: TrackDraft) => {
    draftBase.current = base
    setDraft(spans)
  }, [])
  useEffect(() => {
    let active = true
    const off = sdk.onHistoryApply<TrackDraft>(historyScope, applyDraft)
    if (episodeId != null) {
      void sdk.readHistory<TrackDraft>(historyScope).then((saved) => {
        if (active) applyDraft(saved ?? { spans: {}, base: {} })
      }).catch(() => undefined)
    }
    return () => { active = false; off() }
  }, [applyDraft, episodeId, historyScope])

  useEffect(() => {
    if (episodeId == null) return
    let active = true
    setStored({})
    setReadyEpisode(undefined)
    const load = () => void call<{ spans: Record<string, Span> }>('story.timeline', { path: dbPath, episodeId })
      .then(({ spans }) => { if (active) { setStored(spans); setReadyEpisode(episodeId) } })
      .catch((cause) => { if (active) setError(messageOf(cause)) })
    load()
    const off = sdk.onEvent('story.dbChanged', (payload) => {
      if ((payload as { dbPath?: string })?.dbPath === dbPath && !clipDirtyRef.current) load()
    })
    return () => { active = false; off() }
  }, [dbPath, episodeId])

  useEffect(() => {
    if (rows.shot === undefined) return
    if (preferredManuscript == null && manuscriptId != null) setPreferredManuscript(manuscriptId)
    if (episode == null && episodeId != null) setEpisode(episodeId)
  }, [rows.shot, preferredManuscript, manuscriptId, episode, episodeId])

  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => { onDirty(false) }, [onDirty])

  const originals = useMemo(() => episodeId == null ? [] : chapterClips(rows, episodeId, stored), [rows, episodeId, stored])
  const originalByKey = useMemo(() => new Map(originals.map((clip) => [keyOf(clip), clip])), [originals])
  const clips = useMemo(() => episodeId == null || !clipDirty ? originals : chapterClips(rows, episodeId, stored, draft),
    [rows, episodeId, stored, draft, clipDirty, originals])
  const clipByKey = useMemo(() => new Map(clips.map((clip) => [keyOf(clip), clip])), [clips])
  const timedScenes = clips.filter((clip) => clip.type === 'scene')
  const chapterScenes = (rows.scene ?? []).filter((row) => Number(row.episode_id) === episodeId)
  const timedSceneIds = new Set(timedScenes.map((clip) => clip.id))
  const untimedScenes = chapterScenes.filter((row) => !timedSceneIds.has(Number(row.id)))
  const selectedClip = selected && (clipByKey.get(keyOf(selected))
    ?? clips.find((clip) => nodeKey(clip) === nodeKey(selected)))
  const laidOut = useMemo(() => kinds.flatMap((type) => lanesFor(clips.filter((clip) => clip.type === type)).map((lane, i) => ({
    type, name: `${nodeLabel(type)}${i ? ` ${i + 1}` : ''}`, lane,
  }))), [clips])
  const endTime = Math.max(10_000, playhead, ...clips.map((clip) => (dragGhost?.[keyOf(clip)] ?? clip).end))
  const tick = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((step) => step * zoom >= 72 && endTime / (step * 1000) < 220) ?? Math.ceil(endTime / 220_000)

  const saveTimeline = useCallback(async () => {
    if (!clipDirty) return true
    if (episodeId == null || busy) return false
    setBusy(true)
    setError('')
    try {
      const changes = Object.entries(draft).map(([key, span]) => {
        const clip = originalByKey.get(key)
        if (!clip) throw new Error('待保存的片段已不存在。')
        return { id: clip.id, type: clip.type, ...span,
          base: draftBase.current[key] }
      })
      await call('story.saveTimeline', { path: dbPath, episodeId, changes }, 30_000)
      onShotsSaved(Object.fromEntries(changes.filter(({ type }) => type === 'shot')
        .map(({ id, start, end }) => [id, { start, end }])))
      setStored((current) => ({ ...current, ...Object.fromEntries(Object.entries(draft).filter(([key]) => !key.startsWith('shot:'))) }))
      sdk.clearHistoryDraft(historyScope)
      applyDraft({ spans: {}, base: {} })
      onReload()
      return true
    } catch (cause) {
      setError(messageOf(cause))
      return false
    } finally { setBusy(false) }
  }, [applyDraft, clipDirty, episodeId, busy, originalByKey, draft, dbPath, historyScope, onReload, onShotsSaved])

  const saveAll = useCallback(async () => {
    if (!await saveTimeline()) return false
    return !detailDirty || !detailSave.current || await detailSave.current()
  }, [detailDirty, saveTimeline])

  const closeCheck = useCallback(async () => {
    if (!dirty) return true
    const choice = await sdk.confirm({ title: '轨道有未保存的修改', message: '关闭前要保存轨道和详情的修改吗？',
      buttons: ['返回轨道', '不保存', '保存并关闭'], cancelId: 0, defaultId: 2 })
    return choice === 2 ? saveAll() : choice === 1
  }, [dirty, saveAll])

  useEffect(() => {
    const offClose = sdk.onBeforeClose(closeCheck)
    const offSave = sdk.onRequest('window.save', async (payload) => {
      if ((payload as { dryRun?: boolean } | null)?.dryRun) return { supported: true }
      if (!await saveAll()) throw new Error('轨道保存失败')
      return { saved: true }
    })
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveAll()
      }
    }
    window.addEventListener('keydown', key)
    return () => { offClose(); offSave(); window.removeEventListener('keydown', key) }
  }, [closeCheck, saveAll])

  const confirmDiscard = async (message: string) => await sdk.confirm({
    title: '有未保存的修改', message, buttons: ['留下', '放弃并切换'], cancelId: 0, defaultId: 0,
  }) === 1
  const canChangeInspector = async () => !detailDirty || await confirmDiscard('要放弃当前详情的修改吗？')
  const openClip = async (clip: Clip) => {
    if (inspector?.type === clip.type && inspector.id === clip.id && !inspector.draft) {
      setSelected(clip)
      setPlayhead(clip.start)
      return
    }
    if (!await canChangeInspector()) return
    setDetailDirty(false)
    setSelected(clip)
    setPlayhead(clip.start)
    setInspector({ dbPath, type: clip.type, id: clip.id })
  }
  const changeSelection = async (nextManuscript: number | undefined, nextEpisode?: number) => {
    if (dirty && !await confirmDiscard('要放弃轨道和详情的修改，并切换稿件或章节吗？')) return
    sdk.clearHistoryDraft(historyScope)
    applyDraft({ spans: {}, base: {} })
    setDetailDirty(false)
    setSelected(undefined)
    setInspector(undefined)
    setPlayhead(0)
    setPreferredManuscript(nextManuscript)
    setEpisode(nextEpisode)
    if (scroll.current) scroll.current.scrollLeft = 0
  }

  const create = async (creation: Creation) => {
    if (!await canChangeInspector()) return
    const currentClip = selectedClip
    const contextScene = clips.find((clip) => clip.type === 'scene' && clip.start <= playhead && clip.end > playhead)
      ?? clips.find((clip) => clip.type === 'scene')
    const sceneId = inspector?.type === 'scene' && !inspector.draft ? inspector.id ?? undefined
      : currentClip?.sceneId ?? contextScene?.id ?? Number(chapterScenes[0]?.id)
    const hasScene = Number.isInteger(sceneId)
    const length = creation === 'scene' ? 5000 : creation === 'beat' ? 2000 : 1000
    const at = currentClip?.type === creation && insertion !== 'end'
      ? insertion === 'before' ? Math.max(0, currentClip.start - length) : currentClip.end : playhead
    const position = currentClip?.type === creation && insertion !== 'end'
      ? insertion === 'before' ? { beforeId: currentClip.id } : { afterId: currentClip.id }
      : undefined
    if ((creation === 'scene' || creation === 'beat') && episodeId == null) {
      setError('请先新建章节。')
      return
    }
    if (creation === 'shot' && !hasScene) { setError('请先新建或选择场景。'); return }
    if (creation === 'episode' && manuscriptId == null) {
      setError('请先新建稿件。')
      return
    }
    const initial = creation === 'scene' ? { episode_id: episodeId }
      : creation === 'shot' ? { scene_id: sceneId, start_ms: at, end_ms: at + length }
      : creation === 'episode' ? { manuscript_id: manuscriptId }
      : {}
    const track = (creation === 'scene' || creation === 'beat') && episodeId != null
      ? { episodeId, start: at, end: at + length } : undefined
    setError('')
    setDetailDirty(false)
    setInspector({ dbPath, type: creation, draft: true, initial, position, track,
      sceneLink: creation === 'beat' && hasScene ? sceneId : undefined })
  }

  const onSaved = useCallback((id: number) => {
    if (inspector?.draft && !clipDirtyRef.current) {
      if (inspector.type === 'manuscript') {
        setPreferredManuscript(id)
        setEpisode(undefined)
      } else if (inspector.type === 'episode') {
        setPreferredManuscript(Number(inspector.initial?.manuscript_id))
        setEpisode(id)
      }
    }
    setDetailDirty(false)
    onReload()
  }, [inspector, onReload])
  const finishDrag = (event: PointerEvent, clip: Clip) => {
    const editing = drag.current
    drag.current = undefined
    setDragGhost(undefined)
    if (event.type === 'pointercancel') return
    if (!editing || !editing.moved) {
      void openClip(clip)
      return
    }
    const changes = linkedSpans(clips, editing.clip, editing.span)
    const next = { ...draft }
    const baseSpans = { ...draftBase.current }
    for (const [key, span] of Object.entries(changes)) {
      if (sameSpan(clipByKey.get(key), span)) continue
      const base = originalByKey.get(key)
      if (sameSpan(base, span)) {
        delete next[key]
        delete baseSpans[key]
        continue
      }
      if (!(key in baseSpans)) {
        baseSpans[key] = base?.type === 'shot' ? { start: base.start, end: base.end } : stored[key] ?? null
      }
      next[key] = span
    }
    if (JSON.stringify(next) !== JSON.stringify(draft)) {
      const after = { spans: next, base: baseSpans }
      sdk.recordHistory('调整轨道片段', historyScope, { spans: draft, base: draftBase.current }, after)
      applyDraft(after)
    }
    setPlayhead(editing.span.start)
  }

  const moveClip = (event: PointerEvent) => {
    const editing = drag.current
    if (!editing) return
    const dx = event.clientX - editing.startX
    if ((!editing.moved && Math.abs(dx) < 3) || busy || readyEpisode !== episodeId) return
    editing.moved = true
    const { clip, edge } = editing
    const affected = linkedSpans(clips, clip, clip)
    const points = clips.filter((item) => !(keyOf(item) in affected)
      && !item.sceneIds?.some((id) => `scene:${id}` in affected)).flatMap((item) => [item.start, item.end])
    points.push(0, playhead)
    const nearest = (time: number) => {
      if (!snap) return Math.round(time)
      const point = points.reduce((a, b) => Math.abs(a - time) <= Math.abs(b - time) ? a : b)
      return Math.abs(point - time) * scale <= 8 ? point : Math.round(time / MIN_MS) * MIN_MS
    }
    const delta = dx / scale
    let { start, end } = clip
    if (edge === 'start') start = Math.max(0, Math.min(end - Math.min(MIN_MS, end - start), nearest(start + delta)))
    else if (edge === 'end') end = Math.max(start + Math.min(MIN_MS, end - start), nearest(end + delta))
    else {
      const offsetStart = nearest(start + delta) - start
      const offsetEnd = nearest(end + delta) - end
      const offset = Math.max(-start, Math.abs(offsetStart - delta) <= Math.abs(offsetEnd - delta) ? offsetStart : offsetEnd)
      start += offset
      end += offset
    }
    editing.span = { start, end }
    setDragGhost(previewSpans(clips, linkedSpans(clips, clip, editing.span)))
  }

  const annotatedNodes = useMemo(() => {
    const nodes = new Map<string, { type: string; id: number; label: string }>()
    const add = (type: string, id: number, label: string) => nodes.set(`${type}:${id}`, { type, id, label })
    for (const clip of clips) add(clip.type, clip.id, clip.label)
    for (const row of untimedScenes) add('scene', Number(row.id), String(row.slugline || `场景 ${row.ordinal}`))
    return [...nodes.values()]
  }, [clips, untimedScenes])

  return <section className="tracks-page" onClick={() => setNoteMenu(undefined)} onKeyDown={(event) => {
    if (event.key === 'Escape') setNoteMenu(undefined)
  }}>
    <header className="page-head tracks-head">
      <h2>轨道</h2><div className="list-tools">
        <AnnotationToggle targets={annotatedNodes} shown={notesShown} onChange={setNotesShown} />
        <select aria-label="轨道稿件" value={manuscriptId ?? ''} disabled={busy || !manuscripts.length}
          onChange={(event) => void changeSelection(Number(event.target.value))}>
          {!manuscripts.length && <option value="">暂无稿件</option>}
          {manuscripts.map((row) => <option key={String(row.id)} value={String(row.id)}>
            {String(row.title || '未命名稿件')} · #{String(row.id)}
          </option>)}
        </select>
        <select aria-label="轨道章节" value={episodeId ?? ''} disabled={busy || !chapters.length}
          onChange={(event) => void changeSelection(manuscriptId, Number(event.target.value))}>
          {!chapters.length && <option value="">暂无章节</option>}
          {chapters.map((row) => <option key={String(row.id)} value={String(row.id)}>
            第 {String(row.no)} 章 {String(row.title ?? '')}
          </option>)}
        </select>
        {selectedClip && <select aria-label="新增位置" value={insertion} onChange={(event) => setInsertion(event.target.value as typeof insertion)}>
          <option value="before">所选前</option><option value="after">所选后</option><option value="end">末尾</option>
        </select>}
        <NewNodeSelect types={creationTypes} label="轨道新增节点" disabled={busy || (loading && !rows.manuscript)} onSelect={(type) => void create(type)} />
      </div>
    </header>
    {error && <div className="banner error" role="alert">{error}</div>}
    {!inspector && timedScenes.length > 0 && <p className="track-hint">拖动片段或边缘可调整时间，关联片段会同步更新。单击片段查看详情。</p>}
    {timedScenes.length > 0 && <section className="track-dock" aria-label="编排时间轨">
      <header className="track-toolbar">
        <output aria-label="播放头时间">{clock(playhead)}</output>
        <div>
          <button aria-pressed={snap} onClick={() => setSnap(!snap)}>吸附</button>
          <label>缩放 <input type="range" aria-label="轨道缩放" min="8" max="200" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
          {clipDirty && <button disabled={busy} onClick={() => {
            const after = { spans: {}, base: {} }
            sdk.recordHistory('放弃轨道修改', historyScope, { spans: draft, base: draftBase.current }, after)
            applyDraft(after)
          }}>撤销轨道修改</button>}
          <button className="primary" disabled={!clipDirty || busy} onClick={() => void saveTimeline()}>{busy ? '保存中…' : '保存轨道'}</button>
        </div>
      </header>
      <div className="track-editor">
        <div className="track-names" aria-hidden="true"><b>时间</b>
          {laidOut.map((lane) => <span key={lane.name}>{lane.name}</span>)}
        </div>
        <div className="track-scroll" ref={scroll}>
          <div className="track-sequence" style={{ width: Math.max(340, endTime * scale + 70) }}>
            <button className="track-ruler" aria-label="时间标尺" onClick={(event) => {
              setPlayhead(Math.min(endTime, Math.max(0, Math.round((event.clientX - event.currentTarget.getBoundingClientRect().left) / scale))))
            }} onKeyDown={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault()
                setPlayhead((value) => Math.min(endTime, Math.max(0, value + (event.key === 'ArrowLeft' ? -1000 : 1000))))
              }
            }}>
              {Array.from({ length: Math.floor(endTime / (tick * 1000)) + 1 }, (_, i) =>
                <span key={i} style={{ left: i * tick * zoom }}>{clock(i * tick * 1000)}</span>)}
            </button>
            {laidOut.map(({ type, name, lane }) => <div key={name} className={`track-lane ${type}-track`} aria-label={`${name}轨`}>
              {lane.map((clip) => {
                const key = keyOf(clip)
                const shown = dragGhost?.[key] ?? clip
                return <div key={key} className="track-clip" role="button" tabIndex={0}
                  aria-pressed={Boolean(selectedClip && keyOf(selectedClip) === key)}
                  title={`${clip.label} · ${clock(shown.start)}–${clock(shown.end)}`}
                  data-changed={key in draft || !sameSpan(shown, originalByKey.get(key))} data-id={nodeKey(clip)}
                  style={{ left: shown.start * scale, width: Math.max(11, (shown.end - shown.start) * scale) }}
                  onContextMenu={(event) => setNoteMenu(menuAt(event, clip))}
                  onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void openClip(clip) } }}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return
                    const grip = (event.target as HTMLElement).dataset.edge
                    drag.current = { clip, edge: grip === 'start' || grip === 'end' ? grip : 'move', startX: event.clientX, moved: false, span: clip }
                    event.currentTarget.setPointerCapture(event.pointerId)
                  }} onPointerMove={moveClip} onPointerUp={(event) => finishDrag(event, clip)}
                  onPointerCancel={(event) => finishDrag(event, clip)}>
                  <span data-edge="start" className="clip-grip" aria-hidden="true" />
                  <span className="clip-label">{clip.label}</span>
                  <span data-edge="end" className="clip-grip" aria-hidden="true" />
                </div>
              })}
            </div>)}
            <div className="track-playhead" style={{ left: playhead * scale }} />
          </div>
        </div>
      </div>
    </section>}
    {(!loading || rows.shot !== undefined) && (timedScenes.length === 0 || untimedScenes.length > 0) && <section className="track-empty">
      <h3>{episodeId == null ? '暂无章节' : !chapterScenes.length ? '本章暂无场景' : timedScenes.length === 0 ? '本章场景暂无镜头' : '暂无镜头的场景'}</h3>
      <p>{episodeId == null ? '新建稿件和章节后即可添加场景。' : '添加镜头后，这些场景会出现在时间轨上。'}</p>
      {untimedScenes.length > 0 && <div className="track-scenes">{untimedScenes.map((row) => <button key={String(row.id)}
        onContextMenu={(event) => setNoteMenu(menuAt(event, { type: 'scene', id: Number(row.id) }))}
        aria-pressed={inspector?.type === 'scene' && inspector.id === Number(row.id)}
        onClick={() => void (async () => {
          if (!await canChangeInspector()) return
          setDetailDirty(false)
          setSelected(undefined)
          setInspector({ dbPath, type: 'scene', id: Number(row.id) })
        })()}>{String(row.slugline || `场景 ${row.ordinal}`)}</button>)}</div>}
    </section>}
    {!inspector && timedScenes.length > 0 && <section className="track-scene-index" aria-label="本章场景">
      <h3>本章场景 <small>{timedScenes.length}</small></h3>
      <ul>{[...timedScenes].sort((left, right) => left.start - right.start).map((clip) => <li key={clip.id}>
        <button type="button" onContextMenu={(event) => setNoteMenu(menuAt(event, clip))} onClick={() => {
          void openClip(clip)
          if (scroll.current) scroll.current.scrollLeft = Math.max(0, clip.start * scale - 35)
        }}>
          <span>{clip.label}</span><time>{clock(clip.start)} – {clock(clip.end)}</time>
        </button>
      </li>)}</ul>
    </section>}
    {notesShown && <div className="track-annotations">{annotatedNodes.filter((target) => annotations?.forNode(target).length).map((target) =>
      <section key={`${target.type}:${target.id}`}><strong>{target.label}</strong><NodeAnnotations target={target} /></section>)}</div>}
    {noteMenu && annotations && <div className="list-menu" style={{ left: noteMenu.x, top: noteMenu.y }}>
      <button onClick={() => annotations.add(noteMenu)}>新增批注</button>
    </div>}
    {inspector && <div className="track-inspector">
      <article className="track-selection" aria-label="内嵌节点详情">
        {selectedClip && !inspector.draft && <div className="track-range">
          <span>{nodeLabel(selectedClip.type)}</span><output>{clock(selectedClip.start)} – {clock(selectedClip.end)}</output>
          <span>{((selectedClip.end - selectedClip.start) / 1000).toFixed(2)} 秒</span>
        </div>}
        <DetailApp key={JSON.stringify(inspector)} embedded={inspector} onEmbeddedDirty={setDetailDirty}
          onEmbeddedSave={registerSave} onEmbeddedSaved={onSaved} onEmbeddedDeleted={() => {
            setSelected(undefined); setInspector(undefined); setDetailDirty(false); onReload()
          }} />
      </article>
    </div>}
  </section>
}
