import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { isStoryJobActive, useStoryJob } from './useStoryJob'
import { call, messageOf } from './api'
import { useStoryLocale } from './locale'
import { FIELD_LABELS, NODE_TYPES, nodeLabel } from './copy'
import type { Column, TableMeta } from './detail/Related'
import type { GraphNode } from './graph/model'

type MemoryFields = Record<string, string | number | null>

export type AssistantMode = 'edit' | 'reply' | 'auto'

export function OutputMode({ value, onChange, disabled }: {
  value: AssistantMode; onChange: (mode: AssistantMode) => void; disabled: boolean
}) {
  const t = useStoryLocale()
  return <label className="field writing-mode"><span>{t('输出方式', 'Response mode')}</span>
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as AssistantMode)}>
      <option value="edit">{t('修改内容', 'Edit content')}</option>
      <option value="reply">{t('仅回答', 'Reply Only')}</option>
      <option value="auto">{t('自动', 'Automatic')}</option>
    </select>
  </label>
}

export interface MemoryOptions {
  view?: 'auto' | 'objective' | 'reader' | 'character'
  beatId?: number
  sceneId?: number
  positionMode?: 'auto' | 'end'
  povId?: number
  pins?: string[]
  exclude?: string[]
  edits?: Record<string, MemoryFields>
  bodies?: boolean
}

export interface MemoryResult {
  defaultPins?: string[]
  scope: { beatId?: number; ordinal: number; view: string; povId?: number }
  entries: Array<{ key: string; id: number; type: string; label: string; reason: string; details: Record<string, unknown> }>
}

const VIEW_NAMES = { auto: '自动', objective: '客观事实', reader: '读者已知', character: '角色已知' }
const PAGE_SIZE = 40
const EMPTY_NODES: GraphNode[] = []
const numberOf = (id: string) => Number(id.split(':')[1])

export function StoryMemory({ dbPath, nodes = EMPTY_NODES, args, value, onChange, disabled: locked, hidePosition, sent }: {
  dbPath: string
  nodes?: GraphNode[]
  args: Record<string, unknown>
  value: MemoryOptions
  onChange: (value: MemoryOptions) => void
  disabled: boolean
  hidePosition?: boolean
  sent?: MemoryResult
}) {
  const [open, setOpen] = useState(false)
  const [showSent, setShowSent] = useState(false)
  const [preview, setPreview] = useState<{ input: string; nodes: GraphNode[]; memory?: MemoryResult; error?: string }>()
  const [actionError, setActionError] = useState('')
  const [selection, setSelection] = useState<{ id: string; input: string }>()
  const [notice, setNotice] = useState('')
  const { job, error: pollError } = useStoryJob<{ keys: string[] }>(selection?.id ?? '')
  const [editing, setEditing] = useState('')
  const input = JSON.stringify({ ...args, memory: value })
  useEffect(() => {
    if (!open) return
    let current = true
    const timer = window.setTimeout(() => {
      void call<{ memory: MemoryResult }>('story.memory', { path: dbPath, args: JSON.parse(input) }, 20_000)
        .then(({ memory }) => { if (current) setPreview({ input, nodes, memory }) })
        .catch((cause) => { if (current) setPreview({ input, nodes, error: messageOf(cause) }) })
    }, 150)
    return () => { current = false; window.clearTimeout(timer) }
  }, [dbPath, input, nodes, open])
  const viewingSent = showSent && Boolean(sent)
  const pending = preview?.input !== input || preview?.nodes !== nodes
  const data = viewingSent ? sent : preview?.memory
  const entries = useMemo(() => new Map(preview?.memory?.entries.map((entry) => [entry.key, entry])), [preview])
  const catalog = useMemo(() => {
    const all = new Map<string, GraphNode>()
    for (const entry of entries.values()) all.set(entry.key, { id: entry.key, type: entry.type, label: entry.label })
    for (const node of nodes) all.set(node.id, node)
    return all
  }, [entries, nodes])
  const pins = new Set(value.pins ?? preview?.memory?.defaultPins)
  const excluded = new Set(value.exclude)
  const selectedNode = (id: string): GraphNode => catalog.get(id) ?? { id, type: id.split(':')[0], label: id }
  const disabled = locked || Boolean(selection) || (Boolean(args.writing) && !value.pins && pending)
  const apply = (field: 'pins' | 'exclude', keys: string[], remove: boolean) => {
    const next = field === 'pins' ? new Set(pins) : new Set(excluded)
    for (const key of keys) {
      if (remove) next.delete(key)
      else next.add(key)
    }
    setEditing('')
    setActionError('')
    setNotice('')
    onChange({ ...value, [field]: [...next] })
  }
  const bulk = (section: Section, keys: string[], remove = false) =>
    apply(section === 'removed' || remove ? 'exclude' : 'pins', keys, section !== 'list')
  const update = (field: 'pins' | 'exclude', key: string) =>
    apply(field, [key], (field === 'pins' ? pins : excluded).has(key))
  const autoSelect = async () => {
    setActionError('')
    setNotice('')
    setSelection({ id: '', input })
    try {
      const { job } = await call<{ job: { id: string } }>('story.jobs.start', {
        path: dbPath, kind: 'story_context', args: { ...args, memory: { ...value, pins: [...pins] } },
      }, 30_000)
      setSelection({ id: job.id, input })
    } catch (cause) {
      setSelection(undefined)
      setActionError(messageOf(cause))
    }
  }
  useEffect(() => {
    if (!selection?.id || (!pollError && isStoryJobActive(job))) return
    setSelection(undefined)
    if (pollError || job?.state !== 'succeeded' || !job.result) {
      setActionError(pollError || job?.error?.message || '上下文预处理已取消。')
    } else if (selection.input !== input || locked) {
      setActionError('任务内容已变化，请重新选择上下文。')
    } else {
      const fresh = job.result.keys.filter((key) => !pins.has(key) && !excluded.has(key))
      if (fresh.length) apply('pins', fresh, false)
      setNotice(`预处理新增固定节点 ${fresh.length} 个。`)
    }
  }, [selection, job, pollError, input, locked])
  const save = (key: string, fields: MemoryFields) => {
    const edits = { ...value.edits }
    const edited = Object.keys(fields).length > 0
    if (edited) {
      edits[key] = fields
    } else {
      delete edits[key]
    }
    setEditing('')
    setActionError('')
    onChange({ ...value, edits, pins: edited && !pins.has(key) ? [...pins, key] : value.pins })
  }
  const renderNode = (node: GraphNode, section: Section) => {
    const key = node.id
    const entry = entries.get(key)
    const removed = section === 'removed'
    const pinned = section === 'pinned'
    const label = (removed ? node.label : entry?.label) ?? node.label
    const note = removed ? '已从上下文删除' : entry?.reason
      ?? (pending ? '' : pinned ? '当前视角未纳入' : '未自动选入')
    return <div className="memory-row" key={key}>
      <details className="memory-entry">
        <summary><strong>{label}</strong><small>{nodeLabel(node.type)}{note && ` ${note}`}{value.edits?.[key] && ' 已修改'}</small></summary>
        {entry && !removed && <MemoryDetails entry={entry} />}
        <button type="button" onClick={() => {
          setActionError('')
          void call('story.openDetail', { path: dbPath, type: node.type, id: numberOf(key) }).catch((cause) => setActionError(messageOf(cause)))
        }}>打开来源</button>
      </details>
      <div className="memory-actions">
        {removed ? <button type="button" disabled={disabled} onClick={() => update('exclude', key)}>恢复</button> : <>
          <button type="button" disabled={disabled} onClick={() => update('pins', key)}>{pinned ? '取消固定' : '添加并固定'}</button>
          <button type="button" disabled={disabled} aria-expanded={editing === key}
            onClick={() => { setActionError(''); setEditing(editing === key ? '' : key) }}>修改</button>
          <button type="button" disabled={disabled} onClick={() => update('exclude', key)}>删除</button>
        </>}
      </div>
      {editing === key && !removed && <MemoryEditor dbPath={dbPath} node={node} nodes={nodes} edits={value.edits?.[key]}
        disabled={disabled} onSave={(fields) => save(key, fields)} onCancel={() => setEditing('')} />}
    </div>
  }

  return <details className="story-memory" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>上下文控制</summary>
    {open && <>
      <div className="memory-controls">
        {!hidePosition && <label>叙事位置 <select disabled={disabled} value={value.beatId ? `beat:${value.beatId}` : value.sceneId ? `scene:${value.sceneId}` : value.positionMode === 'end' ? 'end' : ''}
          onChange={(event) => {
            const id = event.target.value
            onChange({ ...value, positionMode: id === 'end' ? 'end' : 'auto',
              beatId: id.startsWith('beat:') ? numberOf(id) : undefined, sceneId: id.startsWith('scene:') ? numberOf(id) : undefined })
          }}>
          <option value="">自动</option>
          <option value="end">故事末尾</option>
          <optgroup label="拍">{nodes.filter((node) => node.type === 'beat').sort((a, b) => Number(a.attrs?.ordinal) - Number(b.attrs?.ordinal))
            .map((node) => <option key={node.id} value={node.id}>{node.label}</option>)}</optgroup>
          <optgroup label="场景">{nodes.filter((node) => node.type === 'scene')
            .map((node) => <option key={node.id} value={node.id}>{node.label}</option>)}</optgroup>
        </select></label>}
        <label>视角 <select disabled={disabled} value={value.view ?? 'auto'}
          onChange={(event) => onChange({ ...value, view: event.target.value as MemoryOptions['view'] })}>
          {Object.entries(VIEW_NAMES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        {value.view === 'character' && <label>角色 <select disabled={disabled} value={value.povId ?? ''}
          onChange={(event) => onChange({ ...value, povId: Number(event.target.value) || undefined })}>
          <option value="">当前拍视角</option>
          {nodes.filter((node) => node.type === 'entity' && node.attrs?.kind === 'character')
            .map((node) => <option key={node.id} value={numberOf(node.id)}>{node.label}</option>)}
        </select></label>}
        <label className="memory-bodies">
          <input type="checkbox" aria-label="传入正文" disabled={disabled} checked={Boolean(value.bodies)}
            onChange={(event) => onChange({ ...value, bodies: event.target.checked || undefined })} />
          传入正文
        </label>
        {!viewingSent && <button type="button" disabled={disabled} onClick={() => void autoSelect()}
          title="用已配置的语言模型分析任务和候选节点，保留已固定与已删除的选择">
          {selection ? '正在选择…' : '由llm预处理选择上下文'}
        </button>}
      </div>
      {notice && <p role="status" className="muted">{notice}</p>}
      <p className="muted memory-bodies-note">
        同时选中上下级节点时，只附带所选下级的正文。{Boolean(args.writing) && '本章草稿会随任务发送。'}
        预处理会把任务和候选节点信息发送给已配置的语言模型，并固定推荐节点。
      </p>
      {data && data.scope.view !== 'objective' && <p className="muted">受限视角仅使用可见事实、近期实体和位置编号。不附带库中正文、全书简介、摘要与批注。请检查自行输入的内容。</p>}
      {sent && <label><input type="checkbox" checked={viewingSent} onChange={(event) => setShowSent(event.target.checked)} />查看上次任务实际使用的记忆</label>}
      {data && (viewingSent || !pending) && <p className="muted">截至第 {data.scope.ordinal} 拍 {VIEW_NAMES[data.scope.view as keyof typeof VIEW_NAMES]} {data.entries.length} 条上下文</p>}
      {!viewingSent && pending && <p className="muted">正在读取故事记忆…</p>}
      {!viewingSent && !pending && preview?.error && <p role="alert" className="error-text">{preview.error}</p>}
      {actionError && <p role="alert" className="error-text">{actionError}</p>}
      {viewingSent ? <section className="memory-section" aria-label="上次实际使用的记忆">
        {data?.entries.map((entry) => <details className="memory-entry" key={entry.key}>
          <summary><strong>{entry.label}</strong><small>{nodeLabel(entry.type)} {entry.reason}</small></summary>
          <MemoryDetails entry={entry} />
        </details>)}
        {!data?.entries.length && <p className="muted">上次任务未使用故事记忆。</p>}
      </section> : <>
        <MemorySection section="pinned" nodes={[...pins].filter((key) => !excluded.has(key)).map(selectedNode)}
          {...{ entries, renderNode, bulk, disabled }} />
        <MemorySection section="removed" nodes={[...excluded].map(selectedNode)}
          {...{ entries, renderNode, bulk, disabled }} />
        <MemorySection section="list" nodes={[...catalog.values()].filter((node) => !pins.has(node.id) && !excluded.has(node.id))}
          {...{ entries, renderNode, bulk, disabled }} />
      </>}
    </>}
  </details>
}

type Section = 'list' | 'pinned' | 'removed'
const sectionTitles = { list: '节点列表', pinned: '已固定节点', removed: '已删除节点' }

function MemorySection({ section, nodes, entries, renderNode, bulk, disabled }: {
  section: Section
  nodes: GraphNode[]
  entries: Map<string, MemoryResult['entries'][number]>
  renderNode: (node: GraphNode, section: Section) => ReactNode
  bulk: (section: Section, keys: string[], remove?: boolean) => void
  disabled: boolean
}) {
  const [query, setQuery] = useState('')
  const [type, setType] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const search = query.trim().toLowerCase()
  const matches = nodes.filter((node) => (!type || node.type === type) && (!search ||
    [node.label, node.id, nodeLabel(node.type), entries.get(node.id)?.label]
      .some((text) => text?.toLowerCase().includes(search))))
  const count = matches.length
  const title = sectionTitles[section]
  const apply = (remove = false) => bulk(section, matches.map((node) => node.id), remove)
  return <section className="memory-section" aria-label={title}>
    <h4>{title} <small>{count === nodes.length ? count : `${count}/${nodes.length}`}</small></h4>
    <div className="memory-controls memory-filter">
      <label>节点类型 <select value={type} onChange={(event) => { setType(event.target.value); setLimit(PAGE_SIZE) }}>
        <option value="">全部类型</option>
        {NODE_TYPES.map((kind) => <option key={kind} value={kind}>{nodeLabel(kind)}</option>)}
      </select></label>
      <label>搜索节点 <input type="search" value={query} placeholder="名称、类型或编号"
        onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE) }} /></label>
    </div>
    <div className="memory-actions">
      <button type="button" disabled={disabled || !count} onClick={() => apply()}>
        {section === 'list' ? '全部添加' : section === 'pinned' ? '全部取消固定' : '全部恢复'} ({count})
      </button>
      {section === 'list' && <button type="button" disabled={disabled || !count}
        onClick={() => apply(true)}>全部删除 ({count})</button>}
    </div>
    <div className="memory-rows">
      {matches.slice(0, limit).map((node) => renderNode(node, section))}
      {count > limit && <button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多节点</button>}
    </div>
    {!count && (nodes.length > 0 || section === 'list') && <p className="muted">没有符合条件的节点。</p>}
  </section>
}

function MemoryDetails({ entry }: { entry: MemoryResult['entries'][number] }) {
  return <dl>{Object.entries(entry.details).filter(([name]) => name !== 'id').map(([name, field]) =>
    <div key={name}><dt>{FIELD_LABELS[name] ?? name}</dt><dd>{String(field)}</dd></div>)}</dl>
}

function MemoryEditor({ dbPath, node, nodes, edits, disabled, onSave, onCancel }: {
  dbPath: string
  node: GraphNode
  nodes: GraphNode[]
  edits?: MemoryFields
  disabled: boolean
  onSave: (fields: MemoryFields) => void
  onCancel: () => void
}) {
  const [source, setSource] = useState<{ columns: Column[]; fields: MemoryFields; nodeTypes: Record<string, { table: string }> }>()
  const [draft, setDraft] = useState<MemoryFields>(edits ?? {})
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    void Promise.all([
      call<{ tables: TableMeta[]; nodeTypes: Record<string, { table: string }> }>('story.schema', { path: dbPath }, 20_000),
      call<{ fields: MemoryFields; meta: { table: string } }>('story.record', { path: dbPath, type: node.type, id: numberOf(node.id) }, 20_000),
    ]).then(([schema, record]) => {
      if (!current) return
      const columns = schema.tables.find(({ name }) => name === record.meta.table)?.columns ?? []
      setSource({ columns: columns.filter((column) => !column.readonly && !column.primaryKey), fields: record.fields, nodeTypes: schema.nodeTypes })
    }).catch((cause) => { if (current) setError(messageOf(cause)) })
    return () => { current = false }
  }, [dbPath, node.id, node.type])
  return <div className="memory-editor">
    <p className="muted">修改内容仅用于本次任务。保存后固定此节点。</p>
    {source ? <div className="memory-fields">
      {source.columns.map((column) => {
        const { name } = column
        const current = Object.hasOwn(draft, name) ? draft[name] : source.fields[name]
        const set = (value: MemoryFields[string]) => setDraft((previous) => ({ ...previous, [name]: value }))
        const target = name === 'reader_reveal_beat_id' ? 'beat'
          : Object.keys(source.nodeTypes).find((kind) => source.nodeTypes[kind].table === column.foreignKey?.table)
        const choices = target ? [
          ...(name === 'reader_reveal_beat_id' ? [{ value: -1, label: '尚未揭示' }] : []),
          ...nodes.filter(({ type }) => type === target).map(({ id, label }) => ({ value: numberOf(id), label })),
        ] : column.enum?.map((value) => ({ value, label: value }))
        const numeric = /INT|REAL|NUM/i.test(column.type)
        const label = FIELD_LABELS[name] ?? name
        return <label key={name} className="memory-field">
          <span>{label}</span>
          {choices?.length ? <select aria-label={label} value={String(current ?? '')} disabled={disabled}
            onChange={(event) => set(choices.find(({ value }) => String(value) === event.target.value)?.value ?? null)}>
            {!column.notNull && <option value="">（空）</option>}
            {current != null && !choices.some(({ value }) => value === current) && <option value={current}>{current}</option>}
            {choices.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
          </select> : numeric ? <input aria-label={label} type="number" step="any" value={String(current ?? '')} disabled={disabled}
            onChange={(event) => set(event.target.value === '' ? null : event.target.valueAsNumber)} />
            : <textarea aria-label={label} rows={String(current ?? '').length > 72 ? 3 : 1} value={String(current ?? '')} disabled={disabled}
              onChange={(event) => set(event.target.value)} />}
        </label>
      })}
    </div> : <p className={error ? 'error-text' : 'muted'} role={error ? 'alert' : undefined}>{error || '正在读取节点字段…'}</p>}
    <div className="memory-actions">
      <button type="button" className="primary" disabled={disabled || !source || source.columns.some(({ name, notNull }) => notNull && draft[name] === null)}
        onClick={() => {
          if (source) onSave(Object.fromEntries(Object.entries(draft).filter(([name, value]) => value !== source.fields[name])))
        }}>保存上下文修改</button>
      {edits && <button type="button" disabled={disabled} onClick={() => onSave({})}>清除修改</button>}
      <button type="button" onClick={onCancel}>取消</button>
    </div>
  </div>
}
