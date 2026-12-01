import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { call, messageOf, sdk } from '../api'
import { nodeLabel } from '../copy'
import { DetailApp, type DetailState } from '../detail/App'
import { NewNodeSelect } from './NewNodeSelect'
import './tracks.css'

type Row = Record<string, unknown>
type Kind = 'beat' | 'scene' | 'shot'
type Creation = Kind | 'episode' | 'draft'
type Span = { start: number; end: number }
type Clip = Span & { id: number; type: Kind; label: string; sceneId?: number }
type Drag = { clip: Clip; edge: 'start' | 'end' | 'move'; startX: number; moved: boolean; span: Span }
const MIN_MS = 100
const creationTypes = ['beat', 'shot', 'scene', 'episode', 'draft'] as const
const kinds: Kind[] = ['beat', 'scene', 'shot']
const keyOf = (clip: { type: string; id: number }) => `${clip.type}:${clip.id}`
const clock = (ms: number) => {
  const seconds = Math.floor(ms / 1000)
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(Math.floor(ms / 10) % 100).padStart(2, '0')}`
}
const sameSpan = (a?: Span | null, b?: Span | null) => a?.start === b?.start && a?.end === b?.end
function groupedRows(rows: Row[], field: string) {
  const groups = new Map<number, Row[]>()
  for (const row of rows) {
    const id = Number(row[field])
    const group = groups.get(id)
    if (group) group.push(row)
    else groups.set(id, [row])
  }
  return groups
}

function chapterClips(rows: Record<string, Row[]>, episode: number, stored: Record<string, Span>): Clip[] {
  const scenes = (rows.scene ?? []).filter((row) => Number(row.episode_id) === episode)
  const shotGroups = groupedRows(rows.shot ?? [], 'scene_id')
  const clips: Clip[] = []
  const beatRanges = new Map<number, Span>()
  const beatIds = groupedRows(rows.sceneBeat ?? [], 'scene_id')
  const order = new Map((rows.beat ?? []).map((row) => [Number(row.id), Number(row.ordinal)]))
  for (const scene of scenes) {
    const id = Number(scene.id)
    const shots = (shotGroups.get(id) ?? []).map((shot): Clip => ({
      type: 'shot', id: Number(shot.id), label: `镜头 ${shot.ordinal}`,
      start: Number(shot.start_ms), end: Number(shot.end_ms), sceneId: id,
    }))
    if (!shots.length) continue
    const base = { start: Math.min(...shots.map((shot) => shot.start)), end: Math.max(...shots.map((shot) => shot.end)) }
    const span = stored[`scene:${id}`] ?? base
    clips.push({ id, type: 'scene', label: String(scene.slugline || `场景 ${scene.ordinal}`), ...span }, ...shots)
    const ids = (beatIds.get(id) ?? []).map((row) => Number(row.beat_id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    ids.forEach((beat, i) => {
      const length = Math.max(1, (span.end - span.start) / ids.length)
      const prior = beatRanges.get(beat)
      const start = Math.round(span.start + i * length)
      const end = Math.max(start + 1, Math.round(span.start + (i + 1) * length))
      beatRanges.set(beat, { start: Math.min(prior?.start ?? start, start), end: Math.max(prior?.end ?? end, end) })
    })
  }
  for (const beat of rows.beat ?? []) {
    const id = Number(beat.id)
    const span = stored[`beat:${id}`] ?? beatRanges.get(id)
    if (span) clips.push({ id, type: 'beat', label: String(beat.title || '拍'), ...span })
  }
  return clips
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

export function Tracks({ rows, dbPath, loading, onDirty, onReload, onShotsSaved }: {
  rows: Record<string, Row[]>; dbPath: string; loading: boolean
  onDirty: (dirty: boolean) => void
  onReload: () => void
  onShotsSaved: (spans: Record<number, Span>) => void
}) {
  const [episode, setEpisode] = useState<number>()
  const [preferredDraft, setPreferredDraft] = useState<number>()
  const [zoom, setZoom] = useState(46)
  const [snap, setSnap] = useState(true)
  const [playhead, setPlayhead] = useState(0)
  const [selected, setSelected] = useState<Clip>()
  const [inspector, setInspector] = useState<DetailState>()
  const [stored, setStored] = useState<Record<string, Span>>({})
  const [draft, setDraft] = useState<Record<string, Span>>({})
  const [detailDirty, setDetailDirty] = useState(false)
  const [dragGhost, setDragGhost] = useState<{ key: string; span: Span }>()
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
  const drafts = rows.draft ?? []
  const episodes = rows.episode ?? []
  const episodesWithShots = useMemo(() => {
    const sceneIds = new Set((rows.shot ?? []).map((row) => Number(row.scene_id)))
    return new Set((rows.scene ?? []).filter((row) => sceneIds.has(Number(row.id))).map((row) => Number(row.episode_id)))
  }, [rows.shot, rows.scene])
  const preferred = drafts.find((row) => Number(row.id) === preferredDraft)
  const withShots = episodes.find((row) => episodesWithShots.has(Number(row.id)))
  const draftId = preferred ? Number(preferred.id) : withShots ? Number(withShots.draft_id)
    : drafts.length ? Number(drafts[0].id) : undefined
  const chapters = episodes.filter((row) => Number(row.draft_id) === draftId)
  const current = chapters.find((row) => Number(row.id) === episode)
    ?? chapters.find((row) => episodesWithShots.has(Number(row.id))) ?? chapters[0]
  const episodeId = current ? Number(current.id) : undefined
  const clipDirty = Object.keys(draft).length > 0
  clipDirtyRef.current = clipDirty
  const dirty = clipDirty || detailDirty
  const scale = zoom / 1000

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
    if (preferredDraft == null && draftId != null) setPreferredDraft(draftId)
    if (episode == null && episodeId != null) setEpisode(episodeId)
  }, [rows.shot, preferredDraft, draftId, episode, episodeId])

  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => { onDirty(false) }, [onDirty])

  const originals = useMemo(() => episodeId == null ? [] : chapterClips(rows, episodeId, stored), [rows, episodeId, stored])
  const clips = useMemo(() => originals.map((clip) => ({ ...clip, ...draft[keyOf(clip)] })), [originals, draft])
  const timedScenes = clips.filter((clip) => clip.type === 'scene')
  const chapterScenes = (rows.scene ?? []).filter((row) => Number(row.episode_id) === episodeId)
  const timedSceneIds = new Set(timedScenes.map((clip) => clip.id))
  const untimedScenes = chapterScenes.filter((row) => !timedSceneIds.has(Number(row.id)))
  const selectedClip = selected && clips.find((clip) => keyOf(clip) === keyOf(selected))
  const laidOut = useMemo(() => kinds.flatMap((type) => lanesFor(clips.filter((clip) => clip.type === type)).map((lane, i) => ({
    type, name: `${nodeLabel(type)}${i ? ` ${i + 1}` : ''}`, lane,
  }))), [clips])
  const endTime = Math.max(10_000, playhead, dragGhost?.span.end ?? 0, ...clips.map((clip) => clip.end))
  const tick = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((step) => step * zoom >= 72 && endTime / (step * 1000) < 220) ?? Math.ceil(endTime / 220_000)

  const saveTimeline = useCallback(async () => {
    if (!clipDirty) return true
    if (episodeId == null || busy) return false
    const byKey = new Map(originals.map((clip) => [keyOf(clip), clip]))
    setBusy(true)
    setError('')
    try {
      const changes = Object.entries(draft).map(([key, span]) => {
        const clip = byKey.get(key)
        if (!clip) throw new Error('待保存的片段已不存在。')
        return { id: clip.id, type: clip.type, ...span,
          base: draftBase.current[key] }
      })
      await call('story.saveTimeline', { path: dbPath, episodeId, changes }, 30_000)
      onShotsSaved(Object.fromEntries(changes.filter(({ type }) => type === 'shot')
        .map(({ id, start, end }) => [id, { start, end }])))
      setStored((current) => ({ ...current, ...Object.fromEntries(Object.entries(draft).filter(([key]) => !key.startsWith('shot:'))) }))
      setDraft({})
      draftBase.current = {}
      onReload()
      return true
    } catch (cause) {
      setError(messageOf(cause))
      return false
    } finally { setBusy(false) }
  }, [clipDirty, episodeId, busy, originals, draft, dbPath, onReload, onShotsSaved])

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
      setPlayhead(clip.start)
      return
    }
    if (!await canChangeInspector()) return
    setDetailDirty(false)
    setSelected(clip)
    setPlayhead(clip.start)
    setInspector({ dbPath, type: clip.type, id: clip.id })
  }
  const changeSelection = async (nextDraft: number | undefined, nextEpisode?: number) => {
    if (dirty && !await confirmDiscard('要放弃轨道和详情的修改，并切换草稿或章节吗？')) return
    setDraft({})
    draftBase.current = {}
    setDetailDirty(false)
    setSelected(undefined)
    setInspector(undefined)
    setPlayhead(0)
    setPreferredDraft(nextDraft)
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
    if (creation === 'episode' && draftId == null) {
      setError('请先新建草稿。')
      return
    }
    const initial = creation === 'scene' ? { episode_id: episodeId }
      : creation === 'shot' ? { scene_id: sceneId, start_ms: at, end_ms: at + length }
      : creation === 'episode' ? { draft_id: draftId }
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
      if (inspector.type === 'draft') {
        setPreferredDraft(id)
        setEpisode(undefined)
      } else if (inspector.type === 'episode') {
        setPreferredDraft(Number(inspector.initial?.draft_id))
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
    const changes: Record<string, Span> = { [keyOf(clip)]: editing.span }
    const delta = editing.span.start - clip.start
    if (clip.type === 'scene' && editing.edge === 'move' && delta !== 0) {
      for (const shot of clips.filter((item) => item.type === 'shot' && item.sceneId === clip.id)) {
        changes[keyOf(shot)] = { start: shot.start + delta, end: shot.end + delta }
      }
    }
    const prior = new Map(originals.map((item) => [keyOf(item), item]))
    for (const key of Object.keys(changes)) {
      if (key in draftBase.current) continue
      const base = prior.get(key)
      draftBase.current[key] = base?.type === 'shot' ? { start: base.start, end: base.end } : stored[key] ?? null
    }
    setDraft((currentDraft) => {
      const next = { ...currentDraft, ...changes }
      for (const [key, span] of Object.entries(changes)) {
        if (sameSpan(prior.get(key), span)) delete next[key]
      }
      return next
    })
    setPlayhead(editing.span.start)
  }

  const moveClip = (event: PointerEvent) => {
    const editing = drag.current
    if (!editing) return
    const dx = event.clientX - editing.startX
    if ((!editing.moved && Math.abs(dx) < 3) || busy || readyEpisode !== episodeId) return
    editing.moved = true
    const { clip, edge } = editing
    const points = clips.filter((item) => keyOf(item) !== keyOf(clip)
      && !(clip.type === 'scene' && item.sceneId === clip.id)).flatMap((item) => [item.start, item.end])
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
      const childStart = clip.type === 'scene'
        ? Math.min(start, ...clips.filter((item) => item.type === 'shot' && item.sceneId === clip.id).map((item) => item.start))
        : start
      const offset = Math.max(-childStart, Math.abs(offsetStart - delta) <= Math.abs(offsetEnd - delta) ? offsetStart : offsetEnd)
      start += offset
      end += offset
    }
    editing.span = { start, end }
    setDragGhost({ key: keyOf(clip), span: editing.span })
  }

  return <section className="tracks-page">
    <header className="page-head tracks-head">
      <h2>轨道</h2><div className="list-tools">
        <select aria-label="轨道草稿" value={draftId ?? ''} disabled={busy || !drafts.length}
          onChange={(event) => void changeSelection(Number(event.target.value))}>
          {!drafts.length && <option value="">暂无草稿</option>}
          {drafts.map((row) => <option key={String(row.id)} value={String(row.id)}>
            {String(row.title || '未命名草稿')} · #{String(row.id)}
          </option>)}
        </select>
        <select aria-label="轨道章节" value={episodeId ?? ''} disabled={busy || !chapters.length}
          onChange={(event) => void changeSelection(draftId, Number(event.target.value))}>
          {!chapters.length && <option value="">暂无章节</option>}
          {chapters.map((row) => <option key={String(row.id)} value={String(row.id)}>
            第 {String(row.no)} 章 {String(row.title ?? '')}
          </option>)}
        </select>
        {selectedClip && <select aria-label="新增位置" value={insertion} onChange={(event) => setInsertion(event.target.value as typeof insertion)}>
          <option value="before">所选前</option><option value="after">所选后</option><option value="end">末尾</option>
        </select>}
        <NewNodeSelect types={creationTypes} label="轨道新增节点" disabled={busy || (loading && !rows.draft)} onSelect={(type) => void create(type)} />
      </div>
    </header>
    {error && <div className="banner error" role="alert">{error}</div>}
    {!inspector && timedScenes.length > 0 && <p className="track-hint">单击片段查看详情，拖动片段调整位置，拖动边缘调整时长。</p>}
    {timedScenes.length > 0 && <section className="track-dock" aria-label="编排时间轨">
      <header className="track-toolbar">
        <output aria-label="播放头时间">{clock(playhead)}</output>
        <div>
          <button aria-pressed={snap} onClick={() => setSnap(!snap)}>吸附</button>
          <label>缩放 <input type="range" aria-label="轨道缩放" min="8" max="200" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
          {clipDirty && <button disabled={busy} onClick={() => { setDraft({}); draftBase.current = {} }}>撤销轨道修改</button>}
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
                const shown = dragGhost?.key === key ? dragGhost.span : clip
                return <div key={key} className="track-clip" role="button" tabIndex={0}
                  aria-pressed={Boolean(selected && keyOf(selected) === key)}
                  title={`${clip.label} · ${clock(shown.start)}–${clock(shown.end)}`}
                  data-changed={key in draft} data-id={key} style={{ left: shown.start * scale, width: Math.max(11, (shown.end - shown.start) * scale) }}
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
      <p>{episodeId == null ? '新建草稿和章节后即可添加场景。' : '添加镜头后，这些场景会出现在时间轨上。'}</p>
      {untimedScenes.length > 0 && <div className="track-scenes">{untimedScenes.map((row) => <button key={String(row.id)}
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
        <button type="button" onClick={() => {
          void openClip(clip)
          if (scroll.current) scroll.current.scrollLeft = Math.max(0, clip.start * scale - 35)
        }}>
          <span>{clip.label}</span><time>{clock(clip.start)} – {clock(clip.end)}</time>
        </button>
      </li>)}</ul>
    </section>}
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
