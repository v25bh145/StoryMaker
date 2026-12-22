import { describe, expect, it } from 'vitest'
import { chapterClips, linkedSpans, nodeKey, previewSpans } from '../ui/graph/trackClips'

const rows = {
  scene: [1, 2, 3, 4].map((id) => ({ id, episode_id: 1, ordinal: id })),
  shot: [
    { id: 1, scene_id: 1, start_ms: 0, end_ms: 1000 },
    { id: 2, scene_id: 1, start_ms: 1000, end_ms: 2000 },
    { id: 3, scene_id: 2, start_ms: 2000, end_ms: 4000 },
    { id: 4, scene_id: 3, start_ms: 4000, end_ms: 6000 },
    { id: 5, scene_id: 4, start_ms: 6000, end_ms: 8000 },
  ],
  beat: [{ id: 1, title: '跨场拍' }, { id: 2, title: '共用场景' }],
  sceneBeat: [
    { scene_id: 1, beat_id: 1 }, { scene_id: 2, beat_id: 1 },
    { scene_id: 4, beat_id: 1 }, { scene_id: 2, beat_id: 2 },
  ],
}
const stored = { 'beat:1': { start: 100, end: 7500 } }
const clips = chapterClips(rows, 1, stored)
const span = (start: number, end: number) => ({ start, end })
const clip = (key: string) => clips.find((item) => nodeKey(item) === key)!

describe('track clips', () => {
  it('uses full scene timing, combines adjacent links and splits separated links', () => {
    expect(clips.filter((item) => item.type === 'beat')).toMatchObject([
      { id: 1, sceneIds: [1, 2], ...span(0, 4000) },
      { id: 1, sceneIds: [4], ...span(6000, 8000) },
      { id: 2, sceneIds: [2], ...span(2000, 4000) },
    ])
  })

  it('moves or resizes shots with their scene and previews linked beats', () => {
    expect(linkedSpans(clips, clip('scene:1'), span(500, 2500))).toEqual({
      'scene:1': span(500, 2500), 'shot:1': span(500, 1500), 'shot:2': span(1500, 2500),
    })
    const changes = linkedSpans(clips, clip('scene:1'), span(0, 3000))
    expect(changes).toEqual({ 'scene:1': span(0, 3000), 'shot:1': span(0, 1500), 'shot:2': span(1500, 3000) })
    expect(previewSpans(clips, linkedSpans(clips, clip('scene:2'), span(2000, 4500)))).toMatchObject({
      'beat:1:1': span(0, 4500), 'beat:1:4': span(6000, 8000), 'beat:2:2': span(2000, 4500),
    })
  })

  it('recalculates the scene and beat when editing a shot', () => {
    const changes = linkedSpans(clips, clip('shot:3'), span(2300, 4300))
    expect(changes).toEqual({ 'scene:2': span(2300, 4300), 'shot:3': span(2300, 4300) })
    expect(chapterClips(rows, 1, stored, changes).filter((item) => item.type === 'beat')).toMatchObject([
      { id: 1, ...span(0, 4300) }, { id: 1, ...span(6000, 8000) }, { id: 2, ...span(2300, 4300) },
    ])
  })

  it('resizes the scenes and shots in the selected beat segment', () => {
    expect(linkedSpans(clips, clip('beat:1'), span(0, 6000))).toEqual({
      'scene:1': span(0, 3000), 'shot:1': span(0, 1500), 'shot:2': span(1500, 3000),
      'scene:2': span(3000, 6000), 'shot:3': span(3000, 6000),
    })
  })
})
