import type { Editor } from '@tiptap/core'
import { Schema } from '@tiptap/pm/model'
import { describe, expect, it } from 'vitest'
import { delta, restoreAnchors, type Chapter } from '../ui/writing/model'

// Plain paragraph fixtures use the real ProseMirror position and textBetween semantics.
const editor = {
  schema: new Schema({
    nodes: {
      doc: { content: 'paragraph+' },
      paragraph: { content: 'text*' },
      text: {},
    },
  }),
  markdown: {
    parse: (text: string) => ({ content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }),
  },
} as unknown as Editor

function chapter(...lines: string[]): Chapter {
  const selection = { quote: '登船。\n船开', start: 3, stop: 10 }
  return {
    blocks: lines.map((md, i) => ({ id: String(i), md, owner: 'scene:1' })),
    links: [{ ...selection, id: 'reference', target: 'entity:2', label: '程青' }],
    notes: [{ ...selection, id: 'note', body: '核对时间' }],
  }
}

describe('正文跨段定位', () => {
  it('前一个场变为空场后，批注和引用仍定位到同一段连续原文', () => {
    const result = restoreAnchors(editor, chapter('', '程青登船。', '船开了。'))
    expect(result.notes[0]).toMatchObject({ start: 5, stop: 12 })
    expect(result.links[0]).toMatchObject({ start: 5, stop: 12 })
  })

  it('原位置不再匹配且有重复文本时，保留待定位状态', () => {
    const result = restoreAnchors(editor, chapter('', '程青登船。', '船开了。', '程青登船。', '船开了。'))
    expect(result.notes[0]).toMatchObject({ start: -1, stop: -1 })
    expect(result.links[0]).toMatchObject({ start: -1, stop: -1 })
  })

  it('增量以已入库的段落身份区分删除、修改和新增', () => {
    const { blocks } = chapter('前言', '第一段', '第二段')
    const current = [blocks[0], { ...blocks[1], md: '**第一段**' }, { ...blocks[2], id: 'new' }]
    const result = delta(blocks, current)
    expect(result.removed).toEqual([{ paragraph: 3, md: '第二段' }])
    expect(result.changed.map((c) => c.before?.md)).toEqual(['第一段', undefined])
    expect(delta(blocks, blocks)).toEqual({ removed: [], changed: [] })
  })

  it('增删段落不会把后文标为修改，调换段落顺序仍记录为变更', () => {
    const blocks = chapter('前言', '第一段', '第二段').blocks
    const intro = { ...blocks[0], id: 'new', md: '序章' }
    expect(delta(blocks, [intro, ...blocks]).changed).toEqual([{ after: { paragraph: 1, md: '序章' } }])
    expect(delta(blocks, blocks.slice(1)).changed).toEqual([])
    expect(delta(blocks, [blocks[1], blocks[0], blocks[2]]).changed).toHaveLength(2)
  })
})
