import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { GraphNode } from '../graph/model'
import { StoryMemory, type MemoryOptions } from '../StoryMemory'
import { StoryReply } from '../ResultMarkdown'
import { useStoryJob, isStoryJobActive } from '../useStoryJob'
import { call, messageOf } from '../api'
import { nodeLabel } from '../copy'
import type { Change } from '../detail/ChangePreview'
import {
  type Work,
  type Chapter,
  type Anchor,
  type Library,
  delta,
  units,
  uid,
  baseFor,
  parseBlocks,
  restoreAnchors,
} from './model'

type Suggestion = {
  paragraph: number
  original: string
  text: string
  op: 'before' | 'after' | 'delete' | 'replace'
  reason: string
}
type Generated = {
  plan?: { placement?: { paragraph: number; owner: string; title?: string }[] }
  reply?: string
  suggestions?: Suggestion[]
  changes?: Change[]
  revision?: string
}
type Common = { dbPath: string; work: Work; id: number; nodes: GraphNode[]; close: () => void }

function useGeneration(dbPath: string) {
  const [id, setId] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const { job, error: pollError } = useStoryJob<Generated>(id)
  const busy = starting || (!!id && isStoryJobActive(job))
  const start = async (args: object) => {
    setStarting(true)
    setError('')
    setId('')
    try {
      const result = await call<{ job: { id: string } }>(
        'story.jobs.start',
        { path: dbPath, kind: 'story_generate', args },
        30000
      )
      setId(result.job.id)
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setStarting(false)
    }
  }
  const problem = error || pollError || job?.error?.message
  const status = (
    <>
      {busy && (
        <p role="status">
          {job?.phase || '正在分析…'}{' '}
          {id && (
            <button onClick={() => void call('story.tasks.cancel', { id }).catch((e) => setError(messageOf(e)))}>
              取消分析
            </button>
          )}
        </p>
      )}
      {problem && (
        <p role="alert" className="error-text">
          {problem}
        </p>
      )}
    </>
  )
  return { busy, start, status, id, result: job?.result }
}

export function Assistant({
  dbPath,
  nodes,
  id,
  work,
  anchor,
  editor,
  locate,
  locked,
  close,
}: Common & {
  editor: Editor
  anchor?: Anchor
  locate: (i: number) => void
  locked: boolean
}) {
  const [prompt, setPrompt] = useState('')
  const [memory, setMemory] = useState<MemoryOptions>({})
  const [snapshot, setSnapshot] = useState(work.value.blocks)
  const [done, setDone] = useState<number[]>([])
  const [mini, setMini] = useState(false)
  const { start, busy, status, result } = useGeneration(dbPath)
  const blocks = work.value.blocks
  const writing = {
    purpose: 'assist',
    episode: id,
    selection: anchor?.quote,
    position: anchor?.start,
    original: work.original.map((b) => b.md),
    delta: delta(work.original, blocks),
    current: blocks.map((b, i) => ({ paragraph: i + 1, md: b.md })),
  }
  const send = () => {
    setSnapshot(blocks)
    setDone([])
    void start({ prompt, memory, writing })
  }
  const apply = (s: Suggestion, i: number, n: number) => {
    if (locked || i < 0 || blocks[i].md !== s.original) return
    const doc = editor.state.doc
    const pos = doc.resolve(0).posAtIndex(i, 0)
    const end = pos + doc.child(i).nodeSize
    const from = s.op === 'after' ? end : pos
    const to = s.op === 'before' ? pos : end
    const content = s.op === 'delete' ? [] : (editor.markdown!.parse(s.text).content ?? [])
    if (s.op !== 'delete' && !content.length) return
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        if (s.op === 'replace') tr.setMeta('writingReplacement', i)
        tr.replaceWith(
          from,
          to,
          content.map((node) => editor.schema.nodeFromJSON(node))
        )
        return true
      })
      .scrollIntoView()
      .run()
    setDone([...done, n])
  }
  return (
    <section className="writing-panel" role="dialog" aria-label="页内创作助手">
      <button className="writing-close" aria-label="关闭" onClick={close}>
        ×
      </button>
      <h3>
        创作助手 <button onClick={() => setMini(!mini)}>{mini ? '展开' : '折叠'}</button>
      </h3>
      {!mini && (
        <>
          {anchor?.quote && <blockquote>{anchor.quote.slice(0, 160)}</blockquote>}
          <textarea
            autoFocus
            placeholder="想问什么，或希望怎样修改这一章？"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <StoryMemory
            dbPath={dbPath}
            nodes={nodes}
            args={{ prompt }}
            value={memory}
            onChange={setMemory}
            disabled={busy}
          />
          <details>
            <summary>随请求发送本章原文与增量 · {blocks.length} 段</summary>
            <p>视角限制适用于节点。本章原文与改动会完整发送。</p>
            <pre>{writing.original.join('\n\n')}</pre>
            <pre>{JSON.stringify(writing.delta, null, 2)}</pre>
          </details>
          <button className="primary" disabled={!prompt.trim() || busy} onClick={send}>
            发送
          </button>
          {status}
          {result?.reply && <StoryReply text={result.reply} label="助手回答" />}
          {result?.suggestions?.map((s, n) => {
            const original = snapshot[s.paragraph - 1]
            const i = blocks.findIndex((b) => b.id === original?.id)
            const valid = i >= 0 && original?.md === s.original && blocks[i].md === s.original
            return done.includes(n) ? null : (
              <article key={n}>
                <b>
                  第 {s.paragraph} 段 ·{' '}
                  {{ before: '段前插入', after: '段后插入', replace: '替换', delete: '删除' }[s.op]}
                </b>
                <p>{s.reason}</p>
                <blockquote>{s.original}</blockquote>
                {s.op !== 'delete' && <pre>{s.text}</pre>}
                {!valid && <p role="alert">目标已变化或无法定位，请重新生成。</p>}
                <button disabled={!valid} onClick={() => locate(i)}>
                  定位
                </button>
                <button disabled={locked || !valid} onClick={() => apply(s, i, n)}>
                  采纳
                </button>
                <button onClick={() => setDone([...done, n])}>忽略</button>
              </article>
            )
          })}
        </>
      )}
    </section>
  )
}

export function Review({
  dbPath,
  id,
  work,
  lib,
  close,
  invalid,
  committed,
  targets,
  editor,
}: Common & {
  editor: Editor
  lib: Library
  targets: Map<string, string>
  invalid: boolean
  committed: (value: Chapter) => Promise<void>
}) {
  const [snapshot] = useState(work)
  const [revision, setRevision] = useState('')
  const [owners, setOwners] = useState(() => units(lib, id))
  const [blocks, setBlocks] = useState(snapshot.value.blocks)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [excluded, setExcluded] = useState<string[]>([])
  const generation = useGeneration(dbPath)
  const changes = generation.result?.changes ?? []
  const selected = changes.filter((c) => !excluded.includes(c.key)).map((c) => c.key)
  useEffect(() => {
    setExcluded(changes.filter((c) => c.action === 'delete').map((c) => c.key))
  }, [generation.result])
  useEffect(() => {
    if (!owners.length) setOwners([{ key: 'new:1', title: '场 1', md: '' }])
    void call<{ revision: string }>('story.chapterRevision', { path: dbPath })
      .then((r) => setRevision(r.revision))
      .catch((e) => setError(messageOf(e)))
  }, [])
  const diff = delta(snapshot.original, blocks)
  const analyze = () => {
    const references = snapshot.value.links
      .filter((l) => l.start >= 0 && targets.has(l.target))
      .map((l) => ({ source: l.quote, target: targets.get(l.target), key: l.target }))
    void generation.start({
      prompt:
        '仅根据本章增量整理需要新增、修改或删除的故事节点和关联，说明原文依据。谨慎复用已有节点，保留共享记录。不要修改场、镜、章、稿的结构，不要将引用自身入库。',
      writing: {
        episode: id,
        purpose: 'organize',
        delta: diff,
        references,
        owners: owners.map((o) => ({ key: o.key, title: o.title })),
        blocks: blocks.map((b, i) => ({ paragraph: i + 1, md: b.md, owner: b.owner })),
      },
    })
  }
  const placement = generation.result?.plan?.placement
  const assign = () => {
    const next = owners.slice()
    const updates = blocks.slice()
    for (const item of placement ?? []) {
      if (!updates[item.paragraph - 1]) continue
      if (!next.some((o) => o.key === item.owner)) {
        if (!item.owner.startsWith('new:') || !item.title) continue
        next.push({ key: item.owner, title: item.title, md: '' })
      }
      updates[item.paragraph - 1] = { ...updates[item.paragraph - 1], owner: item.owner }
    }
    setOwners(next)
    setBlocks(updates)
  }
  const stale =
    invalid || work !== snapshot || (!!generation.result?.revision && generation.result.revision !== revision)
  const bad = blocks.some((b, i) => {
    const rank = owners.findIndex((o) => o.key === b.owner)
    return rank < 0 || (i > 0 && rank < owners.findIndex((o) => o.key === blocks[i - 1].owner))
  })
  const newScenes = owners.filter((o) => o.key.startsWith('new:') && blocks.some((b) => b.owner === o.key))
  const submit = async () => {
    setSaving(true)
    setError('')
    try {
      const latest = await call<Library>('story.library', { path: dbPath })
      if (baseFor(latest, id) !== snapshot.base) throw new Error('正文已变化，请刷新后重试')
      // Validate anchors against the same Markdown and empty sections that will be loaded after commit.
      const stored = [...units(lib, id), ...newScenes].flatMap(({ key }) => {
        const md = blocks
          .filter((b) => b.owner === key)
          .map((b) => b.md)
          .join('\n\n')
        return parseBlocks(editor, md, key)
      })
      const { notes, links } = restoreAnchors(editor, { ...snapshot.value, blocks: stored })
      await call(
        'story.writeChapter',
        {
          path: dbPath,
          body: {
            action: 'commit',
            confirm: true,
            revision,
            episode: id,
            blocks: blocks.map(({ owner, md }) => ({ owner, md })),
            notes,
            newScenes,
            selected,
            jobId: selected.length ? generation.id : undefined,
          },
        },
        60000
      )
      await committed({ notes, links, blocks })
      close()
    } catch (e) {
      setError(messageOf(e))
      setSaving(false)
    }
  }
  return (
    <div className="writing-shade">
      <section className="writing-panel review-body" role="dialog" aria-label="整理入库">
        <button className="writing-close" disabled={saving} onClick={close}>
          取消
        </button>
        <h2>整理入库</h2>
        {!work.dirty ? (
          <p>本章没有待整理的改动</p>
        ) : (
          <>
            <h3>正文与场镜归属</h3>
            <p>
              新增或修改 {diff.changed.length} 段 · 删除 {diff.removed.length} 段 · 正文批注 {work.value.notes.length}{' '}
              条
            </p>
            {diff.removed.map((b) => (
              <del key={b.paragraph}>{b.md}</del>
            ))}
            {!blocks.some((b) => b.md.trim()) && <strong className="error-text">确认后将清空本章正文。</strong>}
            {blocks.map((b, i) => {
              const prior = diff.changed.find((c) => c.after.paragraph === i + 1)?.before
              return (
                <article key={b.id}>
                  <select
                    aria-label={'第 ' + (i + 1) + ' 段归属'}
                    value={b.owner}
                    onChange={(e) =>
                      setBlocks(blocks.map((item, j) => (i === j ? { ...item, owner: e.target.value } : item)))
                    }
                  >
                    {owners.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.title}
                      </option>
                    ))}
                  </select>
                  {prior && <del>{prior.md}</del>}
                  <pre>{b.md || '（空段）'}</pre>
                </article>
              )
            })}
            {owners
              .filter((o) => o.key.startsWith('new:'))
              .map((o) => (
                <label key={o.key}>
                  新场名{' '}
                  <input
                    value={o.title}
                    onChange={(e) =>
                      setOwners(owners.map((item) => (item === o ? { ...o, title: e.target.value } : item)))
                    }
                  />
                </label>
              ))}
            <button
              onClick={() =>
                setOwners([...owners, { key: 'new:' + uid(), title: '新场 ' + (owners.length + 1), md: '' }])
              }
            >
              ＋ 追加场
            </button>
            {bad && <p role="alert">请按场镜顺序分配段落。</p>}
            <h3>节点与关联</h3>
            <button disabled={generation.busy || saving} onClick={analyze}>
              分析增量与引用
            </button>
            {generation.status}
            {!!placement?.length && (
              <article>
                <b>建议调整场镜归属</b>
                {placement.map((item, i) => (
                  <p key={i}>
                    第 {item.paragraph} 段 →{' '}
                    {item.title || owners.find((o) => o.key === item.owner)?.title || item.owner}
                  </p>
                ))}
                <button onClick={assign}>填入上方预览</button>
              </article>
            )}
            {generation.result?.reply && <p>{generation.result.reply}</p>}
            {generation.result && !changes.length && <p>没有节点或关联变更。</p>}
            {changes.map((c) => (
              <article key={c.key}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.includes(c.key)}
                    onChange={(e) =>
                      setExcluded(e.target.checked ? excluded.filter((k) => k !== c.key) : [...excluded, c.key])
                    }
                  />
                  {{ delete: '删除', insert: '新增', update: '修改' }[c.action]} · {nodeLabel(c.type)} · {c.reason}
                </label>
                <pre>
                  {JSON.stringify(c.before)} → {JSON.stringify(c.after)}
                </pre>
                {c.impacts && <pre>{JSON.stringify(c.impacts, null, 2)}</pre>}
              </article>
            ))}
            {stale && <p className="error-text">预览已过期，请重新整理。</p>}
            <footer>
              将写入整章正文、批注及 {selected.length} 项故事变更。
              <button
                className="primary"
                disabled={
                  !revision || generation.busy || saving || bad || stale || newScenes.some((s) => !s.title.trim())
                }
                onClick={submit}
              >
                确认并写入
              </button>
            </footer>
          </>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
      </section>
    </div>
  )
}
