import { useEffect, useState } from 'react'
import { call, messageOf } from './api'
import { FIELD_LABELS, nodeLabel } from './copy'
import type { GraphNode } from './graph/model'

export interface MemoryOptions {
  view?: 'auto' | 'objective' | 'reader' | 'character'
  beatId?: number
  sceneId?: number
  positionMode?: 'auto' | 'end'
  povId?: number
  pins?: string[]
  exclude?: string[]
}

export interface MemoryResult {
  scope: { beatId?: number; ordinal: number; view: string; povId?: number }
  entries: Array<{ key: string; id: number; type: string; label: string; reason: string; details: Record<string, unknown> }>
}

const VIEW_NAMES = { auto: '自动', objective: '客观事实', reader: '读者已知', character: '角色已知' }
const numberOf = (id: string) => Number(id.split(':')[1])

export function StoryMemory({ dbPath, nodes, args, value, onChange, disabled, hidePosition, sent }: {
  dbPath: string
  nodes: GraphNode[]
  args: Record<string, unknown>
  value: MemoryOptions
  onChange: (value: MemoryOptions) => void
  disabled: boolean
  hidePosition?: boolean
  sent?: MemoryResult
}) {
  const [open, setOpen] = useState(false)
  const [showSent, setShowSent] = useState(false)
  const [preview, setPreview] = useState<MemoryResult>()
  const [error, setError] = useState('')
  const key = JSON.stringify({ ...args, memory: value })
  useEffect(() => {
    if (!open) return
    let current = true
    setPreview(undefined)
    setError('')
    const timer = window.setTimeout(() => {
      void call<{ memory: MemoryResult }>('story.memory', { path: dbPath, args: JSON.parse(key) }, 20_000)
        .then(({ memory }) => { if (current) setPreview(memory) })
        .catch((cause) => { if (current) setError(messageOf(cause)) })
    }, 150)
    return () => { current = false; window.clearTimeout(timer) }
  }, [dbPath, key, open])
  const data = showSent && sent ? sent : preview
  const update = (field: 'pins' | 'exclude', key: string) => {
    const values = value[field] ?? []
    onChange({ ...value, [field]: values.includes(key) ? values.filter((item) => item !== key) : [...values, key] })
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
      {sent && <label><input type="checkbox" checked={showSent} onChange={(event) => setShowSent(event.target.checked)} />查看上次任务实际使用的记忆</label>}
      {data ? <>
        <p className="muted">截至第 {data.scope.ordinal} 拍 · {VIEW_NAMES[data.scope.view as keyof typeof VIEW_NAMES]} · {data.entries.length} 条</p>
        {data.entries.map((entry) => <details className="memory-entry" key={entry.key}>
          <summary><strong>{entry.label}</strong><small>{nodeLabel(entry.type)} · {entry.reason}</small></summary>
          <dl>{Object.entries(entry.details).filter(([name]) => name !== 'id').map(([name, field]) =>
            <div key={name}><dt>{FIELD_LABELS[name] ?? name}</dt><dd>{String(field)}</dd></div>)}</dl>
          {!showSent && <div className="task-actions">
            <button type="button" disabled={disabled} aria-pressed={value.pins?.includes(entry.key) ?? false}
              onClick={() => update('pins', entry.key)}>{value.pins?.includes(entry.key) ? '取消固定' : '固定此条'}</button>
            <button type="button" disabled={disabled} onClick={() => update('exclude', entry.key)}>排除此条</button>
            <button type="button" onClick={() => void call('story.openDetail', { path: dbPath, type: entry.type, id: entry.id }).catch((cause) => setError(messageOf(cause)))}>打开来源</button>
          </div>}
        </details>)}
        {!data.entries.length && <p className="muted">所选视角下没有故事记忆。</p>}
      </> : <p className="muted" role={error ? 'alert' : 'status'}>{error || '正在读取故事记忆…'}</p>}
      {data && error && <p role="alert">{error}</p>}
      {!showSent && Boolean(value.exclude?.length) && <div className="memory-controls">
        {value.exclude?.map((key) => <button type="button" key={key} disabled={disabled} onClick={() => update('exclude', key)}>
          恢复 {nodes.find(({ id }) => id === key)?.label ?? key}
        </button>)}
      </div>}
    </>}
  </details>
}
