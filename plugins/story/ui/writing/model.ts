import type { Editor, JSONContent } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'

export type Episode = { id: number; manuscript_id: number; no: number; title: string }
export type Anchor = { id: string; quote: string; start: number; stop: number }
export type Note = Anchor & { body: string }
export type Link = Anchor & { target: string; label: string }
export type Block = { id: string; md: string; owner: string }
export type Chapter = { blocks: Block[]; notes: Note[]; links: Link[] }
export type Book = { id: number; title: string; form: string }
export type Library = {
  books: Book[]
  episodes: Episode[]
  scenes: { id: number; episode_id: number; ordinal: number; slugline: string; body_md: string }[]
  shots: { id: number; scene_id: number; ordinal: number; description: string; body_md: string }[]
  notes: (Note & { episode_id: number })[]
}
export type Unit = { key: string; title: string; scene?: string; md: string }
export type Work = { times?: Record<string, number>; base: string; original: Block[]; value: Chapter; dirty: boolean }
export type Workspace = {
  current?: number
  recent: Record<number, number>
  work: Record<number, Work>
  scroll: Record<number, number>
}
export const uid = () => crypto.randomUUID()
export const paragraphKey = (chapter: number, block: Block) => 'p:' + chapter + ':' + block.id
export const chapterName = (lib: Library, ep: Episode) =>
  (lib.books.find((b) => b.id === ep.manuscript_id)?.title || '稿件 ' + ep.manuscript_id) +
  ' / 第 ' +
  ep.no +
  ' 章 ' +
  (ep.title || '')

export function units(lib: Library, episode: number): Unit[] {
  const byScene = new Map<number, Library['shots']>()
  for (const shot of lib.shots) {
    const list = byScene.get(shot.scene_id)
    if (list) list.push(shot)
    else byScene.set(shot.scene_id, [shot])
  }
  return lib.scenes
    .filter((s) => s.episode_id === episode)
    .flatMap<Unit>((scene) => {
      const title =
        '场 ' +
        scene.ordinal +
        (scene.slugline && scene.slugline !== '场 ' + scene.ordinal ? ' ' + scene.slugline : '')
      const shots = byScene.get(scene.id) ?? []
      if (!shots.length) return [{ key: 'scene:' + scene.id, title, md: scene.body_md }]
      return shots.map((shot, i) => ({
        key: 'shot:' + shot.id,
        title: '镜 ' + shot.ordinal + (shot.description ? ' ' + shot.description.slice(0, 32) : ''),
        scene: i === 0 ? 'scene:' + scene.id + '|' + title : undefined,
        md: shot.body_md,
      }))
    })
}
export function baseFor(lib: Library, id: number) {
  return JSON.stringify([units(lib, id).map((u) => [u.key, u.md]), lib.notes.filter((n) => n.episode_id === id)])
}
export function documentFor(editor: Editor, blocks: Block[]): JSONContent {
  return {
    type: 'doc',
    content: blocks.map((block) =>
      block.md ? (editor.markdown!.parse(block.md).content?.[0] ?? { type: 'paragraph' }) : { type: 'paragraph' }
    ),
  }
}
export function parseBlocks(editor: Editor, md: string, owner: string): Block[] {
  const content = md ? editor.markdown!.parse(md).content : undefined
  return (content?.length ? content : [{ type: 'paragraph' }]).map((node) => ({
    id: uid(),
    owner,
    md: editor.markdown!.serialize({ type: 'doc', content: [node] }),
  }))
}
// An empty scene/shot is still a valid owner, but it contributes no line.
// ProseMirror needs exactly one editable paragraph when the entire chapter is empty.
export function storedBlocks(editor: Editor, owners: Unit[]): Block[] {
  const blocks = owners.flatMap((u) => u.md ? parseBlocks(editor, u.md, u.key) : [])
  return blocks.length ? blocks : [{ id: uid(), md: '', owner: owners[0]?.key ?? 'new:1' }]
}

export function readChapter(editor: Editor, lib: Library, id: number, prior?: Work): Work {
  const base = baseFor(lib, id)
  if (prior?.dirty) return prior
  const owners = units(lib, id)
  if (prior?.base === base) {
    // Rebuild older clean workspaces that cached a placeholder per empty owner.
    const empty = new Set(owners.filter((u) => !u.md).map((u) => u.key))
    if (prior.value.blocks.length <= 1 || !prior.value.blocks.some((b) => empty.has(b.owner))) return prior
  }
  const blocks = storedBlocks(editor, owners)
  const notes = lib.notes.filter((n) => n.episode_id === id)
  const links = prior?.value.links ?? []
  if (prior) {
    // Keep a target identity only when it can be located unambiguously.
    const old = prior.value.blocks
    const unique = new Map<string, string | null>()
    const seen = new Set<string>()
    for (const b of old) unique.set(b.md, unique.has(b.md) ? null : b.id)
    for (const b of blocks) {
      if (seen.has(b.md)) unique.set(b.md, null)
      seen.add(b.md)
    }
    blocks.forEach((block, i) => {
      if (old[i]?.md === block.md) block.id = old[i].id
      else block.id = unique.get(block.md) ?? block.id
    })
  }
  const value = restoreAnchors(editor, { blocks, notes, links })
  return { base, original: blocks, value, dirty: false }
}

// Prefer exact document positions. A shifted quote must have a single verified match.
export function restoreAnchors(editor: Editor, value: Chapter): Chapter {
  if (!value.links.length && !value.notes.length) return value
  const doc = editor.schema.nodeFromJSON(documentFor(editor, value.blocks))
  let text = ''
  const offsets: number[] = []
  const locate = <T extends Anchor>(a: T): T => {
    if (a.start < 0) return a
    const matches = (start: number, stop: number) =>
      start >= 0 && start < stop && stop <= doc.content.size && doc.textBetween(start, stop, '\n') === a.quote
    if (matches(a.start, a.stop)) return a
    if (!offsets.length) {
      doc.descendants((node, pos) => {
        if (node.isTextblock) {
          text += '\n'
          offsets.push(pos)
        }
        if (node.text) {
          text += node.text
          for (let i = 0; i < node.text.length; i++) offsets.push(pos + i)
        }
      })
    }
    const index = text.indexOf(a.quote)
    if (index >= 0 && text.indexOf(a.quote, index + 1) < 0) {
      const start = offsets[index]
      const stop = offsets[index + a.quote.length - 1] + 1
      if (matches(start, stop)) return { ...a, start, stop }
    }
    return { ...a, start: -1, stop: -1 }
  }
  return { ...value, notes: value.notes.map(locate), links: value.links.map(locate) }
}

// Position mapping follows actual edits, never the first string matching a quote.
export function edited(editor: Editor, tr: Transaction, chapter: Chapter): Chapter {
  const blocks: Block[] = tr.getMeta('writingBlocks') ?? []
  if (!blocks.length) {
    const positions: { pos: number; index: number }[] = []
    tr.before.forEach((_node, pos, index) => {
      const mapped = tr.mapping.mapResult(pos + 1, 1)
      if (!mapped.deletedAcross && chapter.blocks[index]) positions.push({ pos: mapped.pos, index })
    })
    let cursor = 0
    editor.state.doc.forEach((node, pos) => {
      while (cursor < positions.length && positions[cursor].pos <= pos) cursor++
      const match = positions[cursor]
      const previous = match && match.pos < pos + node.nodeSize ? chapter.blocks[match.index] : undefined
      if (previous && tr.before.child(match.index) === node) {
        blocks.push(previous)
        return
      }
      blocks.push({
        id: previous?.id ?? uid(),
        md: editor.markdown!.serialize({ type: 'doc', content: [node.toJSON()] }),
        owner: previous?.owner ?? blocks.at(-1)?.owner ?? chapter.blocks[0].owner,
      })
    })
  }
  const remap = <T extends Anchor>(a: T): T => {
    if (a.start < 0) return a
    const start = tr.mapping.map(a.start, 1),
      stop = tr.mapping.map(a.stop, -1)
    const quote = start < stop ? editor.state.doc.textBetween(start, stop, '\n') : ''
    return quote ? { ...a, start, stop, quote } : { ...a, start: -1, stop: -1 }
  }
  return { blocks, notes: chapter.notes.map(remap), links: chapter.links.map(remap) }
}

export function delta(original: Block[], blocks: Block[]) {
  const before = new Map(original.map((b, i) => [b.id, { paragraph: i + 1, md: b.md }]))
  const current = new Set(blocks.map((b) => b.id))
  const removed = original.flatMap((b) => (current.has(b.id) ? [] : [before.get(b.id)!]))
  // Compare surviving paragraphs in order so insertions and deletions don't flag the rest of the chapter.
  const retained = original.filter((b) => current.has(b.id))
  let index = 0
  const changed = blocks.flatMap((b, i) => {
    const old = before.get(b.id)
    const unchanged = old && retained[index++].id === b.id && old.md === b.md
    return unchanged ? [] : [{ before: old, after: { paragraph: i + 1, md: b.md } }]
  })
  return { removed, changed }
}
