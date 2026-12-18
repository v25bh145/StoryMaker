import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Patch } from './changes'
import { parseBlocks, type Block } from './model'

export type Suggestion = {
  paragraph: number
  original: string
  text: string
  op: 'before' | 'after' | 'delete' | 'replace'
  reason: string
}

export function ProseSuggestions({
  editor, blocks, suggestions, snapshot, locked, locate, patch,
}: {
  editor: Editor
  blocks: Block[]
  suggestions: Suggestion[]
  snapshot: Block[]
  locked: boolean
  locate: (index: number) => void
  patch: (patches: Patch[], label: string) => boolean
}) {
  type Acceptance = { original: Block; inserted: Block[]; removed: boolean; order: number }
  const [accepted, setAccepted] = useState<Record<number, Acceptance>>({})
  const [ignored, setIgnored] = useState<number[]>([])
  const indexOf = (s: Suggestion) => {
    const original = snapshot[s.paragraph - 1]
    return original?.md === s.original ? blocks.findIndex((b) => b.id === original.id && b.md === s.original) : -1
  }
  const blockIds = new Set(blocks.map((block) => block.id))
  const applied = (n: number) => {
    const change = accepted[n]
    if (!change) return false
    return (change.removed && indexOf(suggestions[n]) < 0)
      || change.inserted.some((block) => block.id !== change.original.id && blockIds.has(block.id))
  }
  const available = suggestions
    .map((_, n) => n)
    .filter((n) => !applied(n) && !ignored.includes(n) && indexOf(suggestions[n]) >= 0)
  const apply = (indices: number[]) => {
    if (locked) return
    const patches: Patch[] = []
    const next = { ...accepted }
    const used = new Set<number>()
    for (const n of indices) {
      const s = suggestions[n]
      const i = indexOf(s)
      if (i < 0 || used.has(i) || ignored.includes(n) || applied(n)) continue
      const original = blocks[i]
      const removed = s.op === 'delete' || s.op === 'replace'
      const earlier = accepted[n]?.original.id === original.id ? accepted[n].inserted : undefined
      const inserted = earlier?.length ? earlier.map((block) => ({ ...block, owner: original.owner }))
        : s.op === 'delete' ? [] : parseBlocks(editor, s.text, original.owner)
      if (s.op !== 'delete' && !s.text.trim()) continue
      if (s.op === 'replace') inserted[0].id = original.id
      patches.push({ index: i + Number(s.op === 'after'), count: Number(removed), insert: inserted })
      next[n] = { original, inserted, removed, order: s.paragraph - 1 }
      used.add(i)
    }
    // ProseMirror always keeps one editable paragraph.
    if (patches.length === blocks.length && patches.every((p) => p.count && !p.insert.length))
      patches[0].insert.push(...parseBlocks(editor, '', blocks[patches[0].index].owner))
    if (patch(patches, '采纳创作建议')) setAccepted(next)
  }
  const inverse = (a: Acceptance): Patch | undefined => {
    let index = blocks.findIndex((b) => b.id === a.inserted[0]?.id)
    if (a.inserted.length) {
      if (index < 0 || !a.inserted.every((b, j) => blocks[index + j]?.id === b.id && blocks[index + j].md === b.md))
        return
    } else {
      // Adjacent deletions may be undone in any order.
      if (blocks.some((b) => b.id === a.original.id)) return
      const following = new Set(snapshot.slice(a.order + 1).map((b) => b.id))
      for (const entry of Object.values(accepted)) {
        if (entry.order > a.order) entry.inserted.forEach((b) => following.add(b.id))
      }
      index = blocks.findIndex((b) => following.has(b.id))
      if (index < 0) index = blocks.length
    }
    return { index, count: a.inserted.length, insert: a.removed ? [a.original] : [] }
  }
  const undo = (inversePatch: Patch) => {
    if (!locked) patch([inversePatch], '取消采纳创作建议')
  }
  return (
    <div className="prose-suggestions">
      {!!suggestions.length && (
        <div className="suggestion-actions">
          <button className="primary" disabled={locked || !available.length} onClick={() => apply(available)}>
            全部采纳
          </button>
          <small>已忽略 {ignored.length} 条</small>
        </div>
      )}
      {suggestions.map((s, n) => {
        const done = applied(n) ? accepted[n] : undefined
        const skipped = ignored.includes(n)
        const patch = done && inverse(done)
        const i = done ? (patch?.index ?? -1) : indexOf(s)
        const valid = i >= 0
        return (
          <article key={n} className={skipped ? 'ignored' : done ? 'accepted' : ''}>
            <b>
              第 {s.paragraph} 段 {{ before: '段前插入', after: '段后插入', replace: '替换', delete: '删除' }[s.op]}
            </b>
            <p>{s.reason}</p>
            <blockquote>{s.original}</blockquote>
            {s.op !== 'delete' && <pre>{s.text}</pre>}
            {!valid && <p role="alert">目标已变化，请核对正文后重新生成。</p>}
            <div className="suggestion-actions">
              <button disabled={!valid} onClick={() => locate(Math.min(i, blocks.length - 1))}>
                定位
              </button>
              <button
                disabled={locked || !valid || skipped}
                onClick={() => (done ? patch && undo(patch) : apply([n]))}
              >
                {done ? '取消采纳' : '采纳'}
              </button>
              <button
                disabled={!!done}
                onClick={() => setIgnored(skipped ? ignored.filter((j) => j !== n) : [...ignored, n])}
              >
                {skipped ? '取消忽略' : '忽略'}
              </button>
            </div>
          </article>
        )
      })}
    </div>
  )
}
