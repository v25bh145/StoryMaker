import type { Editor } from '@tiptap/core'
import { documentFor, uid, type Block, type Work, type Chapter, type Note } from './model'

export function updateWork(work: Work, value: Chapter, notes: Note[], time = Date.now()): Work {
  const times: Record<string, number> = {}
  const prev = new Map(work.value.blocks.map((b) => [b.id, b]))
  const current = new Map(value.blocks.map((b) => [b.id, b]))
  const same = (a: Block, b?: Block) => a.md === b?.md && a.owner === b?.owner
  for (const b of value.blocks) {
    if (!same(b, prev.get(b.id))) times[b.id] = time
    else if (work.times?.[b.id]) times[b.id] = work.times[b.id]
  }
  for (const b of work.original) {
    if (current.has(b.id)) continue
    if (prev.has(b.id)) times[b.id] = time
    else if (work.times?.[b.id]) times[b.id] = work.times[b.id]
  }
  const dirty =
    value.blocks.length !== work.original.length ||
    value.blocks.some((b, i) => !same(b, work.original[i])) ||
    value.notes.length !== notes.length ||
    value.notes.some(
      (n) =>
        !notes.some(
          (old) =>
            old.id === n.id &&
            old.start === n.start &&
            old.stop === n.stop &&
            old.body === n.body &&
            old.quote === n.quote
        )
    )
  return { ...work, value, dirty, times }
}

export type Row = { before?: Block; after?: Block; old?: number; index: number; kind?: 'add' | 'modify' | 'remove' }
export function lineChanges(original: Block[], current: Block[]) {
  const old = new Map(original.map((b, i) => [b.id, i]))
  const ids = new Set(current.map((b) => b.id))
  const rows: Row[] = []
  let cursor = 0
  let pending = 0
  function removed(end: number, index: number) {
    // Replacing a selection can give every pasted paragraph a fresh ID.
    // Pair those replacements within their gap between surviving paragraphs.
    while (pending < index && cursor < end && !ids.has(original[cursor].id)) {
      const before = original[cursor],
        after = current[pending]
      rows.push({
        before,
        after,
        old: cursor++,
        index: pending++,
        kind: before.md !== after.md || before.owner !== after.owner ? 'modify' : undefined,
      })
    }
    for (; pending < index; pending++) rows.push({ after: current[pending], index: pending, kind: 'add' })

    for (; cursor < end; cursor++) {
      const before = original[cursor]
      if (!ids.has(before.id)) rows.push({ before, old: cursor, index, kind: 'remove' })
    }
  }
  current.forEach((after, index) => {
    const i = old.get(after.id)
    if (i !== undefined) {
      removed(i, index)
      pending = index + 1
      const before = original[i]
      rows.push({
        before,
        after,
        old: i,
        index,
        kind: before.md !== after.md || before.owner !== after.owner ? 'modify' : undefined,
      })
      cursor = Math.max(cursor, i + 1)
    }
  })
  removed(original.length, current.length)
  return rows
}

export type Patch = { index: number; count: number; insert: Block[] }

// One transaction keeps unrelated annotations mapped and gives bulk acceptance one history entry.
export function patchBlocks(editor: Editor, current: Block[], patches: Patch[], label: string,
  applied?: (tr: Editor['state']['tr']) => void) {
  if (!patches.length || editor.isDestroyed || editor.view.composing) return
  const { tr, doc } = editor.state
  const root = doc.resolve(0)
  const blocks = current.slice()
  for (const { index, count, insert } of [...patches].sort((a, b) => b.index - a.index || b.count - a.count)) {
    const nodes = documentFor(editor, insert).content!.map((n) => editor.schema.nodeFromJSON(n))
    const from = root.posAtIndex(index, 0)
    const previous = count === 1 && nodes.length === 1 ? doc.child(index) : null
    if (previous?.isTextblock && previous.sameMarkup(nodes[0]) && !previous.content.eq(nodes[0].content)) {
      // Limit replacement to the changed range so notes and links on unchanged text survive.
      const next = nodes[0].content
      const start = previous.content.findDiffStart(next)!
      const { a, b } = previous.content.findDiffEnd(next)!
      const overlap = Math.max(0, start - Math.min(a, b))
      tr.replaceWith(from + 1 + start, from + 1 + a + overlap, next.cut(start, b + overlap))
    } else {
      tr.replaceWith(from, root.posAtIndex(index + count, 0), nodes)
    }
    blocks.splice(index, count, ...insert)
  }
  if (!blocks.length) blocks.push({ ...current[0], id: uid(), md: '' })
  tr.setMeta('writingBlocks', blocks)
  tr.setMeta('writingHistory', label)
  editor.view.dispatch(tr)
  applied?.(tr)
  return blocks
}
