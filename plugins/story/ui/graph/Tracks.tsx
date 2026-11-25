import { useMemo, useRef, useState } from 'react'
import type { NodeTarget } from './Records'
import './tracks.css'

type Row = Record<string, unknown>
const clock = (ms: number) => {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${String(Math.floor(ms % 1000 / 100))}`
}

export function Tracks({ rows, onOpen }: { rows: Record<string, Row[]>; onOpen: (target: NodeTarget) => void }) {
  const [episode, setEpisode] = useState('')
  const [zoom, setZoom] = useState(36)
  const [playhead, setPlayhead] = useState(0)
  const [selected, setSelected] = useState<NodeTarget>()
  const scroll = useRef<HTMLDivElement>(null)
  const scenes = useMemo(() => new Map((rows.scene ?? []).map((row) => [row.id, row])), [rows.scene])
  const drafts = new Map((rows.draft ?? []).map((row) => [row.id, row.title]))
  const groups = useMemo(() => {
    const result = new Map<unknown, Row[]>()
    for (const shot of rows.shot ?? []) {
      const key = scenes.get(shot.scene_id)?.episode_id
      if (key == null) continue
      if (!result.has(key)) result.set(key, [])
      result.get(key)!.push(shot)
    }
    return result
  }, [rows.shot, scenes])
  const episodes = (rows.episode ?? []).filter((row) => groups.has(row.id))
  const current = episodes.find((row) => String(row.id) === episode) ?? episodes[0]
  const shots = (groups.get(current?.id) ?? []).slice().sort((a, b) => Number(a.start_ms) - Number(b.start_ms))
  const segments = new Map<unknown, { start: number; end: number }>()
  const lanes: Array<{ end: number; shots: Row[] }> = []
  let duration = 0
  for (const shot of shots) {
    const start = Number(shot.start_ms)
    const end = Number(shot.end_ms)
    duration = Math.max(duration, end)
    const existing = segments.get(shot.scene_id)
    segments.set(shot.scene_id, { start: existing?.start ?? start, end: Math.max(end, existing?.end ?? 0) })
    const lane = lanes.find((item) => item.end <= start)
    if (lane) { lane.end = end; lane.shots.push(shot) }
    else lanes.push({ end, shots: [shot] })
  }
  const scale = zoom / 1000
  const tick = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((step) => step * zoom >= 70 && duration / (step * 1000) < 200) ?? Math.ceil(duration / 200_000)
  const activeShot = selected?.type === 'shot' ? shots.find((row) => Number(row.id) === selected.id) : undefined
  const activeScene = scenes.get(activeShot?.scene_id ?? (selected?.type === 'scene' ? selected.id : undefined))
  const span = activeShot
    ? { start: Number(activeShot.start_ms), end: Number(activeShot.end_ms) }
    : segments.get(activeScene?.id)
  const sceneTitle = (scene?: Row) => String(scene?.slugline || `场景 ${scene?.ordinal ?? ''}`)
  const activeTitle = activeShot ? `镜头 ${activeShot.ordinal}` : activeScene ? sceneTitle(activeScene) : String(current?.title || '轨道')
  const select = (type: 'scene' | 'shot', id: unknown, start: number) => {
    setSelected({ type, id: Number(id) })
    setPlayhead(start)
  }
  const summary = activeShot?.description ?? activeScene?.summary ?? current?.logline
  const detailFields = activeShot
    ? [['场景', sceneTitle(activeScene)], ['景别', activeShot.shot_size], ['运镜', activeShot.camera_mov], ['机位', activeShot.camera_pos], ['角度', activeShot.camera_angle], ['对焦', activeShot.camera_zoom], ['效果', activeShot.effect]]
    : activeScene
      ? [['镜头数', shots.filter((shot) => shot.scene_id === activeScene.id).length], ['地点', activeScene.location], ['时段', activeScene.time_of_day], ['内外景', activeScene.int_ext], ['配乐', activeScene.bgm]]
      : [['场景数', segments.size], ['镜头数', shots.length], ['总时长', clock(duration)]]

  return <section className="tracks-page">
    <header className="page-head"><h2>轨道</h2><div className="list-tools">
      <select aria-label="轨道章节" value={String(current?.id ?? '')} disabled={!episodes.length} onChange={(event) => {
        setEpisode(event.target.value)
        setPlayhead(0)
        setSelected(undefined)
        if (scroll.current) scroll.current.scrollLeft = 0
      }}>
        {episodes.map((row) => <option key={String(row.id)} value={String(row.id)}>{String(drafts.get(row.draft_id) || '草稿')} · 第 {String(row.no)} 章 {String(row.title ?? '')}</option>)}
      </select>
    </div></header>
    {!shots.length ? <p className="page-loading">当前故事库还没有镜头。</p> : <>
      <div className="track-inspector">
        <article className="track-selection" aria-live="polite">
          <header><div><small>{activeShot ? '镜头' : activeScene ? '场景' : '章节'}</small><h3>{activeTitle}</h3></div>
            {selected && span && <button onClick={() => onOpen(selected)}>打开详情标签</button>}
          </header>
          {summary != null && String(summary).trim() && <p>{String(summary)}</p>}
          <dl>
            {span && <div><dt>时间范围</dt><dd>{clock(span.start)} – {clock(span.end)}</dd></div>}
            {selected && <div><dt>ID</dt><dd>{selected.id}</dd></div>}
            {detailFields.filter(([, value]) => value != null && value !== '').map(([name, value]) =>
              <div key={String(name)}><dt>{String(name)}</dt><dd>{String(value)}</dd></div>)}
          </dl>
        </article>
      </div>
      <section className="track-dock" aria-label="编排时间轨">
        <header className="track-toolbar">
          <output aria-label="播放头时间">{clock(playhead)}</output>
          <label>缩放 <input type="range" aria-label="轨道缩放" min="8" max="160" value={zoom} onChange={(event) => {
            const next = Number(event.target.value)
            if (scroll.current) scroll.current.scrollLeft *= next / zoom
            setZoom(next)
          }} /></label>
        </header>
      <div className="track-editor">
        <div className="track-names" aria-hidden="true">
          <b>时间</b><span>场景</span>
          {lanes.map((_, index) => <span key={index}>镜头 {index + 1}</span>)}
        </div>
        <div className="track-scroll" ref={scroll}>
        <div className="track-sequence" style={{ width: Math.max(320, duration * scale + 20) }}>
          <button className="track-ruler" aria-label="时间标尺" onClick={(event) => {
            setPlayhead(Math.min(duration, Math.max(0, (event.clientX - event.currentTarget.getBoundingClientRect().left) / scale)))
          }} onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              setPlayhead((value) => Math.min(duration, Math.max(0, value + (event.key === 'ArrowLeft' ? -1000 : 1000))))
            }
          }}>
            {Array.from({ length: Math.floor(duration / (tick * 1000)) + 1 }, (_, index) => <span key={index} style={{ left: index * tick * zoom }}>{clock(index * tick * 1000)}</span>)}
          </button>
          <div className="track-lane scene-track" aria-label="场景轨">
            {[...segments].map(([id, span]) => <button key={String(id)} className="track-clip"
              style={{ left: span.start * scale, width: Math.max(2, (span.end - span.start) * scale) }}
              title={sceneTitle(scenes.get(id))} aria-pressed={selected?.type === 'scene' && selected.id === Number(id)}
              onClick={() => select('scene', id, span.start)}
              onDoubleClick={() => onOpen({ type: 'scene', id: Number(id) })}>{sceneTitle(scenes.get(id))}</button>)}
          </div>
          {lanes.map((lane, index) => <div key={index} className="track-lane shot-track" aria-label={`镜头轨 ${index + 1}`}>
            {lane.shots.map((shot) => <button key={String(shot.id)} className="track-clip" aria-pressed={selected?.type === 'shot' && selected.id === Number(shot.id)}
              title={`镜头 ${shot.ordinal} · ${clock(Number(shot.start_ms))}–${clock(Number(shot.end_ms))}`}
              style={{ left: Number(shot.start_ms) * scale, width: Math.max(2, (Number(shot.end_ms) - Number(shot.start_ms)) * scale) }}
              onClick={() => select('shot', shot.id, Number(shot.start_ms))}
              onDoubleClick={() => onOpen({ type: 'shot', id: Number(shot.id) })}>{`镜头 ${shot.ordinal}`}</button>)}
          </div>)}
          <div className="track-playhead" style={{ left: playhead * scale }} />
        </div>
        </div>
      </div>
      </section>
    </>}
  </section>
}
