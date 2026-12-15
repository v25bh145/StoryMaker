import { useEffect, useMemo, useState } from 'react'
import { call, messageOf } from './api'
import { FIELD_LABELS, NODE_TYPES, nodeLabel } from './copy'
import type { Column, TableMeta } from './detail/Related'
import type { GraphNode } from './graph/model'

type MemoryFields = Record<string, string | number | null>

export interface MemoryOptions {
  view?: 'auto' | 'objective' | 'reader' | 'character'
  beatId?: number
  sceneId?: number
  positionMode?: 'auto' | 'end'
  povId?: number
  pins?: string[]
  exclude?: string[]
  edits?: Record<string, MemoryFields>
}

export interface MemoryResult {
  scope: { beatId?: number; ordinal: number; view: string; povId?: number }
  entries: Array<{ key: string; id: number; type: string; label: string; reason: string; details: Record<string, unknown> }>
}

const VIEW_NAMES = { auto: '自动', objective: '客观事实', reader: '读者已知', character: '角色已知' }
const PAGE_SIZE = 40
const EMPTY_NODES: GraphNode[] = []
const numberOf = (id: string) => Number(id.split(':')[1])

export function StoryMemory({ dbPath, nodes = EMPTY_NODES, args, value, onChange, disabled, hidePosition, sent }: {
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
  const [query, setQuery] = useState('')
  const [type, setType] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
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
  const pins = new Set(value.pins)
  const excluded = new Set(value.exclude)
  const selectedNode = (id: string): GraphNode => catalog.get(id) ?? { id, type: id.split(':')[0], label: id }
  const search = query.trim().toLowerCase()
  const pinnedKeys = [...pins].filter((key) => !excluded.has(key))
  const candidates = open && !viewingSent ? [...catalog.values()].filter((node) => !pins.has(node.id) && !excluded.has(node.id)
    && (!type || node.type === type) && (!search || [node.label, node.id, nodeLabel(node.type), entries.get(node.id)?.label]
      .some((text) => text?.toLowerCase().includes(search)))) : []

  const update = (field: 'pins' | 'exclude', key: string) => {
    const values = value[field] ?? []
    if (values.length >= 200 && !values.includes(key)) {
      setActionError(field === 'pins' ? '最多固定 200 个节点。' : '最多删除 200 个上下文节点。')
      return
    }
    setEditing('')
    setActionError('')
    onChange({ ...value, [field]: values.includes(key) ? values.filter((item) => item !== key) : [...values, key] })
  }
  const save = (key: string, fields: MemoryFields) => {
    const edits = { ...value.edits }
    const edited = Object.keys(fields).length > 0
    if (edited) {
      if ((!pins.has(key) && pins.size >= 200) || (!Object.hasOwn(edits, key) && Object.keys(edits).length >= 200)) {
        setActionError('最多修改 200 个节点，且固定节点已满时只能修改已固定的节点。')
        return
      }
      edits[key] = fields
    } else {
      delete edits[key]
    }
    setEditing('')
    setActionError('')
    onChange({ ...value, edits, pins: edited && !pins.has(key) ? [...pins, key] : value.pins })
  }
  const renderNode = (node: GraphNode, section: 'list' | 'pinned' | 'removed') => {
    const key = node.id
    const entry = entries.get(key)
    const removed = section === 'removed'
    const pinned = section === 'pinned'
    const label = (removed ? node.label : entry?.label) ?? node.label
    const note = removed ? '已从上下文删除' : entry?.reason
      ?? (pending ? '' : pinned ? '当前视角未纳入' : '未自动选入')
    return <div className="memory-row" key={key}>
      <details className="memory-entry">
        <summary><strong>{label}</strong><small>{nodeLabel(node.type)}{note && ` · ${note}`}{value.edits?.[key] && ' · 已修改'}</small></summary>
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
      </div>
      {data && data.scope.view !== 'objective' && <p className="muted">受限视角仅使用可见事实、近期实体和位置编号。全书简介、摘要、批注与技能不会发送。请检查自行输入的内容。</p>}
      {sent && <label><input type="checkbox" checked={viewingSent} onChange={(event) => setShowSent(event.target.checked)} />查看上次任务实际使用的记忆</label>}
      {data && (viewingSent || !pending) && <p className="muted">截至第 {data.scope.ordinal} 拍 · {VIEW_NAMES[data.scope.view as keyof typeof VIEW_NAMES]} · {data.entries.length} 条上下文</p>}
      {!viewingSent && pending && <p className="muted">正在读取故事记忆…</p>}
      {!viewingSent && !pending && preview?.error && <p role="alert" className="error-text">{preview.error}</p>}
      {actionError && <p role="alert" className="error-text">{actionError}</p>}
      {viewingSent ? <section className="memory-section" aria-label="上次实际使用的记忆">
        {data?.entries.map((entry) => <details className="memory-entry" key={entry.key}>
          <summary><strong>{entry.label}</strong><small>{nodeLabel(entry.type)} · {entry.reason}</small></summary>
          <MemoryDetails entry={entry} />
        </details>)}
        {!data?.entries.length && <p className="muted">上次任务未使用故事记忆。</p>}
      </section> : <>
        <section className="memory-section" aria-label="已固定节点">
          <h4>已固定节点 <small>{pinnedKeys.length}</small></h4>
          {pinnedKeys.map((key) => renderNode(selectedNode(key), 'pinned'))}
        </section>
        <section className="memory-section" aria-label="已删除节点">
          <h4>已删除节点 <small>{excluded.size}</small></h4>
          {[...excluded].map((key) => renderNode(selectedNode(key), 'removed'))}
        </section>
        <section className="memory-section" aria-label="节点列表">
          <h4>节点列表 <small>{candidates.length}</small></h4>
          <div className="memory-controls">
            <label>节点类型 <select value={type} onChange={(event) => { setType(event.target.value); setLimit(PAGE_SIZE) }}>
              <option value="">全部类型</option>
              {NODE_TYPES.map((kind) => <option key={kind} value={kind}>{nodeLabel(kind)}</option>)}
            </select></label>
            <label>搜索节点 <input type="search" value={query} placeholder="名称、类型或编号"
              onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE) }} /></label>
          </div>
          {candidates.slice(0, limit).map((node) => renderNode(node, 'list'))}
          {!candidates.length && <p className="muted">没有符合条件的节点。</p>}
          {candidates.length > limit && <button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多节点</button>}
        </section>
      </>}
    </>}
  </details>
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
