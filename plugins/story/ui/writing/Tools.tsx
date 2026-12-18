import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { GraphNode } from '../graph/model'
import { TaskProgress } from '../TaskProgress'
import { patchBlocks } from './changes'
import { ProseSuggestions, type Suggestion } from './ProseSuggestions'
import { SkillPicker } from '../Skills'
import { OutputMode, type AssistantMode, StoryMemory, type MemoryResult, type MemoryOptions } from '../StoryMemory'
import { StoryReply } from '../ResultMarkdown'
import { useStoryJob, isStoryJobActive } from '../useStoryJob'
import { call, messageOf } from '../api'
import { FIELD_LABELS } from '../copy'
import type { TableMeta } from '../detail/Related'
import { reviewIssueLabel } from '../panels'
import type { ReviewRow } from '../types'
import { ChangePreview, type Change, type PreviewVariants } from '../detail/ChangePreview'
import {
  type Work,
  type Chapter,
  type Anchor,
  type Library,
  delta,
  units,
  baseFor,
  restoreAnchors,
  storedBlocks,
} from './model'

type Generated = {
  memory?: MemoryResult
  issues?: ReviewRow[]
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
  const start = async (args: object, skillPaths: string[]) => {
    setStarting(true)
    setError('')
    setId('')
    try {
      const result = await call<{ job: { id: string } }>(
        'story.jobs.start',
        { path: dbPath, kind: 'story_generate', args, skillPaths },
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
      {starting && <p role="status">正在提交…</p>}
      <TaskProgress id={id} job={job} label="分析进度" />
      {id && busy && (
        <button
          className="writing-action"
          disabled={job?.cancelRequested}
          onClick={() => void call('story.tasks.cancel', { id }).catch((e) => setError(messageOf(e)))}
        >
          {job?.cancelRequested ? '正在取消…' : '取消分析'}
        </button>
      )}
      {problem && (
        <p role="alert" className="error-text">
          {problem}
        </p>
      )}
    </>
  )
  return { busy, start, status, id, result: job?.state === 'succeeded' ? job.result : undefined }
}

function Changes({ work }: { work: Work }) {
  const diff = delta(work.original, work.value.blocks)
  return (
    <section className="writing-diff">
      <h3>正文增量改动</h3>
      {!diff.changed.length && !diff.removed.length && <p>正文没有变化</p>}
      {diff.removed.map((b) => (
        <article key={b.paragraph}>
          删除 原第 {b.paragraph} 段<del>{b.md}</del>
        </article>
      ))}
      {diff.changed.map(({ before, after }) => {
        const old = before?.md ?? '',
          next = after.md
        let i = 0,
          j = 0
        while (i < old.length && old[i] === next[i]) i++
        while (j < Math.min(old.length, next.length) - i && old[old.length - 1 - j] === next[next.length - 1 - j]) j++
        return (
          <article key={after.paragraph}>
            <small>
              {!old ? '新增' : !next ? '删除' : old === next ? '移动' : '修改'} 第 {after.paragraph} 段
            </small>
            <div>
              {next.slice(0, i)}
              <del>{old.slice(i, old.length - j)}</del>
              <ins>{next.slice(i, next.length - j)}</ins>
              {next.slice(next.length - j)}
            </div>
          </article>
        )
      })}
    </section>
  )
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
  const [memory, setMemory] = useState<MemoryOptions>({ bodies: true })
  const [snapshot, setSnapshot] = useState(work.value.blocks)
  const [skills, setSkills] = useState<string[]>([])
  const [mode, setMode] = useState<AssistantMode>('edit')
  const { start, busy, status, result, id: jobId } = useGeneration(dbPath)
  const blocks = work.value.blocks
  const writing = {
    purpose: 'assist',
    episode: id,
    selection: anchor?.quote,
    position: anchor?.start,
    delta: delta(work.original, blocks),
    current: blocks.map((b, i) => ({ paragraph: i + 1, md: b.md, owner: b.owner })),
    references: work.value.links.filter((link) => link.start >= 0).map((link) => ({ key: link.target })),
  }
  const send = () => {
    setSnapshot(blocks)
    void start({ prompt, memory, writing, mode }, skills)
  }
  const suggestions = result?.suggestions ?? []
  return (
    <section className="writing-panel" role="dialog" aria-label="页内创作助手">
      <button className="writing-close" title="关闭 Esc" aria-label="关闭" onClick={close}>
        ×
      </button>
      <h3>创作助手</h3>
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
        args={{ prompt, writing }}
        value={memory}
        sent={result?.memory}
        onChange={setMemory}
        disabled={busy}
      />
      <OutputMode value={mode} onChange={setMode} disabled={busy} />
      <SkillPicker value={skills} onChange={setSkills} disabled={busy} />
      <details>
        <summary>正文增量改动 {writing.delta.changed.length + writing.delta.removed.length} 段</summary>
        <Changes work={work} />
      </details>
      <button className="primary" disabled={(!prompt.trim() && !skills.length) || busy} onClick={send}>
        {mode === 'reply' ? '发送问题' : '发送'}
      </button>
      {status}
      {result?.reply && <StoryReply text={result.reply} label="助手回答" />}
      {!!suggestions.length && (
        <ProseSuggestions key={jobId} {...{ editor, blocks, suggestions, snapshot, locked, locate }}
          patch={(patches, label) => Boolean(patchBlocks(editor, blocks, patches, label))} />
      )}
      <button className="writing-action" onClick={(e) => e.currentTarget.closest('section')?.scrollTo({ top: 0 })}>
        ↑ 回到顶部
      </button>
    </section>
  )
}

export function Review({
  nodes,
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
  const owners = units(lib, id)
  if (!owners.length) owners.push({ key: 'new:1', title: '场 1', md: '' })
  const blocks = snapshot.value.blocks
  const [memory, setMemory] = useState<MemoryOptions>({})
  const [skills, setSkills] = useState<string[]>([])
  const prompt =
    '根据本章增量自动整理场、镜、拍和其他故事节点及关联的增删改，说明原文依据。保留共享记录，不修改稿章，不将引用本身入库。'
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [schema, setSchema] = useState<{ tables: TableMeta[]; nodeTypes: Record<string, { table: string }> }>()
  const [submitted, setSubmitted] = useState('')
  const input = JSON.stringify({ memory, skills })
  const [variants, setVariants] = useState<PreviewVariants>({})
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const generation = useGeneration(dbPath)
  const changes = generation.result?.changes ?? []
  const enabled = (c: Change) => overrides[c.key] ?? (c.action !== 'delete' && !c.deleteReason)
  const selected = changes.filter(enabled).map((c) => c.key)
  const excluded = changes.filter((c) => !enabled(c)).map((c) => c.key)
  useEffect(() => {
    if (!changes.length || schema) return
    let active = true
    void call<NonNullable<typeof schema>>('story.schema', { path: dbPath })
      .then((result) => {
        if (active) setSchema(result)
      })
      .catch((e) => {
        if (active) setError(messageOf(e))
      })
    return () => {
      active = false
    }
  }, [dbPath, changes.length, schema])
  useEffect(() => {
    void call<{ revision: string }>('story.chapterRevision', { path: dbPath })
      .then((r) => setRevision(r.revision))
      .catch((e) => setError(messageOf(e)))
  }, [])
  const diff = delta(snapshot.original, blocks)
  const writing = {
    episode: id,
    purpose: 'organize',
    delta: diff,
    removedOwners: diff.removed.map((b) => snapshot.original[b.paragraph - 1].owner),
    references: snapshot.value.links
      .filter((l) => l.start >= 0 && targets.has(l.target))
      .map((l) => ({ source: l.quote, target: targets.get(l.target), key: l.target })),
    owners: owners.filter((o) => !o.key.startsWith('new:'))
      .map((o) => ({ key: o.key, title: o.title, scene: o.scene })),
    blocks: blocks.map((b, i) => ({
      paragraph: i + 1,
      md: b.md,
      owner: b.owner.startsWith('new:') ? null : b.owner,
    })),
  }
  const analyze = () => {
    setSubmitted(input)
    setOverrides({})
    setVariants({})
    setError('')
    void generation.start({ prompt, memory, writing }, skills)
  }
  const stale =
    invalid ||
    work !== snapshot ||
    (generation.result && submitted !== input) ||
    (!!generation.result?.revision && generation.result.revision !== revision)
  const bad = blocks.some((b, i) => {
    const rank = owners.findIndex((o) => o.key === b.owner)
    return rank < 0 || (i > 0 && rank < owners.findIndex((o) => o.key === blocks[i - 1].owner))
  })
  const newScenes = owners.filter((o) => o.key.startsWith('new:') && blocks.some((b) => b.owner === o.key))
  const submit = async (direct: boolean) => {
    setSaving(true)
    setError('')
    try {
      const latest = await call<Library>('story.library', { path: dbPath })
      if (baseFor(latest, id) !== snapshot.base) throw new Error('正文已变化，请刷新后重试')
      const stored = storedBlocks(editor, [...units(lib, id), ...newScenes].map((unit) => ({
        ...unit,
        md: blocks.filter((b) => b.owner === unit.key).map((b) => b.md).join('\n\n'),
      })))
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
            selected: direct ? [] : selected,
            variants: direct ? undefined : variants,
            jobId: direct ? undefined : generation.id,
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
    <div
      className="writing-shade"
      onMouseDown={(e) => {
        if (!saving && e.target === e.currentTarget) close()
      }}
    >
      <section className="writing-panel review-body" role="dialog" aria-label="整理入库">
        <button className="writing-close" title="关闭 Esc" aria-label="关闭" disabled={saving} onClick={close}>
          ×
        </button>
        <h2>整理入库</h2>
        {!work.dirty ? (
          <p>本章没有待整理的改动</p>
        ) : (
          <>
            <Changes work={snapshot} />
            {!blocks.some((b) => b.md.trim()) && <strong className="error-text">确认后将清空本章正文。</strong>}
            <StoryMemory
              dbPath={dbPath}
              nodes={nodes}
              args={{ prompt, writing }}
              value={memory}
              onChange={setMemory}
              disabled={generation.busy || saving}
              sent={generation.result?.memory}
            />
            <SkillPicker value={skills} onChange={setSkills} disabled={generation.busy || saving} />
            {!generation.busy && generation.status}
            {generation.result && <h3>节点与关联</h3>}
            {generation.result?.reply && <p>{generation.result.reply}</p>}
            {changes.some((c) => c.alternatives && Object.keys(c.alternatives).length) && (
              <p>部分字段有多份分批建议，默认采用首个有改动的版本，可在对应字段切换。</p>
            )}
            {generation.result && !changes.length && <p>没有节点或关联变更。</p>}
            {!!generation.result?.issues?.length && (
              <div className="continuity-item" role="status">
                <strong>以下变更可能影响故事连续性</strong>
                {generation.result.issues.map((row, i) => (
                  <p key={i}>
                    {reviewIssueLabel(row.issue)} {row.detail}
                  </p>
                ))}
              </div>
            )}
            {!!changes.length && (
              <ChangePreview
                key={generation.id}
                changes={changes}
                edits={{}}
                nodes={nodes}
                labels={{ ...FIELD_LABELS, body_md: '正文' }}
                tables={schema?.tables ?? []}
                nodeTypes={schema?.nodeTypes ?? {}}
                disabled={saving || generation.busy}
                showAll
                variants={{
                  selected: variants,
                  choose: (key, field, index) => setVariants((prev) => ({
                    ...prev, [key]: { ...prev[key], [field]: index },
                  })),
                }}
                selection={{
                  allowDelete: true,
                  excluded,
                  toggle: (key) => setOverrides((prev) => ({ ...prev, [key]: excluded.includes(key) })),
                }}
              />
            )}
            {stale && <p className="error-text">预览已过期，请重新整理。</p>}
            <footer>
              {generation.busy && <div className="review-progress">{generation.status}</div>}
              {!!changes.length && (
                <small>
                  已选 {selected.length} / {changes.length} 项
                </small>
              )}
              <button
                disabled={!revision || generation.busy || saving || bad || invalid || work !== snapshot}
                onClick={() => void submit(true)}
                title="只写入正文和批注，保留现有编排"
              >
                不分析直接写入
              </button>
              <button
                className={generation.result ? '' : 'primary'}
                disabled={generation.busy || saving || invalid}
                onClick={analyze}
              >
                分析入库内容
              </button>
              {generation.result && (
                <button
                  className="primary"
                  disabled={!revision || generation.busy || saving || stale}
                  onClick={() => void submit(false)}
                >
                  确认并写入
                </button>
              )}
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
