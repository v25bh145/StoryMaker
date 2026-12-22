type Row = Record<string, unknown>
export type Kind = 'beat' | 'scene' | 'shot'
export type Span = { start: number; end: number }
export type Clip = Span & { id: number; type: Kind; label: string; sceneId?: number; sceneIds?: number[] }
export type Spans = Record<string, Span>

export const nodeKey = ({ type, id }: { type: string; id: number }) => `${type}:${id}`
export const keyOf = (clip: Clip) => clip.sceneIds
  ? `${nodeKey(clip)}:${Math.min(...clip.sceneIds)}` : nodeKey(clip)
export const sameSpan = (a?: Span, b?: Span) => a?.start === b?.start && a?.end === b?.end

function bounds(spans: Span[]): Span {
  return { start: Math.min(...spans.map(({ start }) => start)), end: Math.max(...spans.map(({ end }) => end)) }
}

function groupBy<T, K>(items: T[], keyOfItem: (item: T) => K) {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOfItem(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

export function chapterClips(rows: Record<string, Row[]>, episode: number, stored: Spans, draft: Spans = {}): Clip[] {
  const chapterScenes = (rows.scene ?? []).filter((row) => Number(row.episode_id) === episode)
  const chapterIds = new Set(chapterScenes.map(({ id }) => Number(id)))
  const shotGroups = groupBy(rows.shot ?? [], (shot) => Number(shot.scene_id))
  const scenes: Clip[] = []
  const shots: Clip[] = []
  for (const scene of chapterScenes) {
    const id = Number(scene.id)
    const children = (shotGroups.get(id) ?? []).map((shot): Clip => ({
      type: 'shot', id: Number(shot.id), label: `镜头 ${shot.ordinal}`, sceneId: id,
      ...(draft[`shot:${shot.id}`] ?? { start: Number(shot.start_ms), end: Number(shot.end_ms) }),
    }))
    if (!children.length) continue
    const placed = draft[`scene:${id}`] ?? stored[`scene:${id}`]
    const span = bounds(placed ? [...children, placed] : children)
    scenes.push({ id, type: 'scene', label: String(scene.slugline || `场景 ${scene.ordinal}`), ...span })
    shots.push(...children)
  }
  const links = groupBy((rows.sceneBeat ?? []).filter(({ scene_id }) => chapterIds.has(Number(scene_id))),
    ({ beat_id }) => Number(beat_id))
  const sortedScenes = [...scenes].sort((a, b) => a.start - b.start || a.end - b.end || a.id - b.id)
  const positions = new Map(sortedScenes.map((scene, index) => [scene.id, index]))
  const beats: Clip[] = []
  for (const beat of rows.beat ?? []) {
    const id = Number(beat.id)
    const label = String(beat.title || '拍')
    const linked = links.get(id)
    if (!linked) {
      const span = draft[`beat:${id}`] ?? stored[`beat:${id}`]
      if (span) beats.push({ id, type: 'beat', label, ...span })
      continue
    }
    const indices = linked.map(({ scene_id }) => positions.get(Number(scene_id)))
      .filter((index) => index !== undefined).sort((a, b) => a - b)
    let run: Clip[] = []
    for (const index of indices) {
      if (run.length && positions.get(run.at(-1)!.id)! + 1 !== index) {
        beats.push({ id, type: 'beat', label, sceneIds: run.map((scene) => scene.id), ...bounds(run) })
        run = []
      }
      run.push(sortedScenes[index])
    }
    if (run.length) beats.push({ id, type: 'beat', label, sceneIds: run.map((scene) => scene.id), ...bounds(run) })
  }
  return [...scenes, ...shots, ...beats]
}

function fit(clip: Span, from: Span, to: Span): Span {
  const scale = (to.end - to.start) / (from.end - from.start)
  const time = (ms: number) => Math.round(to.start + (ms - from.start) * scale)
  const start = Math.min(to.end - 1, time(clip.start))
  return { start, end: Math.max(start + 1, time(clip.end)) }
}

export function linkedSpans(clips: Clip[], clip: Clip, span: Span): Spans {
  const changes: Spans = {}
  const shots = clips.filter((item) => item.type === 'shot')
  if (clip.type === 'shot') {
    changes[nodeKey(clip)] = span
    const siblings = shots.filter((item) => item.sceneId === clip.sceneId)
    const before = bounds(siblings)
    const after = bounds(siblings.map((item) => item.id === clip.id ? span : item))
    const scene = clips.find((item) => item.type === 'scene' && item.id === clip.sceneId)!
    changes[nodeKey(scene)] = {
      start: Math.max(0, after.start - (before.start - scene.start)),
      end: after.end + (scene.end - before.end),
    }
  } else if (clip.type === 'scene' || clip.sceneIds) {
    const scenes = clip.type === 'scene' ? [clip]
      : clips.filter((item) => item.type === 'scene' && clip.sceneIds!.includes(item.id))
    for (const scene of scenes) {
      const next = fit(scene, clip, span)
      changes[nodeKey(scene)] = next
      for (const shot of shots.filter((item) => item.sceneId === scene.id)) {
        changes[nodeKey(shot)] = fit(shot, scene, next)
      }
    }
  } else changes[nodeKey(clip)] = span
  return changes
}

export function previewSpans(clips: Clip[], changes: Spans): Spans {
  const preview = { ...changes }
  const scenes = new Map(clips.filter((clip) => clip.type === 'scene').map((scene) => [scene.id, changes[nodeKey(scene)] ?? scene]))
  for (const clip of clips) {
    if (clip.sceneIds) preview[keyOf(clip)] = bounds(clip.sceneIds.map((id) => scenes.get(id)!))
  }
  return preview
}
