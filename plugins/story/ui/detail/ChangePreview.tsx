import { NODE_BY_TABLE, nodeLabel } from '../copy'
import { RELATION_LABELS, type Column, type Fields, type TableMeta } from './Related'
import type { GraphNode } from '../graph/model'

export interface Change {
  key: string
  type: string
  table?: string
  action: 'insert' | 'update' | 'delete'
  before: Fields
  after: Fields
  reason: string
  editable?: string[]
  raw?: Fields
  ref?: string | null
  choices?: Record<string, Array<string | number>>
  impacts?: Record<'cascade' | 'dependent' | 'blockers' | 'softRefs', Array<{ table: string; column: string; count: number }>>
}

export type PreviewEdits = Record<string, Fields>
const actions = { insert: '新增', update: '修改', delete: '删除' }

export function ChangePreview({ changes, edits, onEdits, nodes, tables, labels, nodeTypes, disabled, showAll = false, selection }: {
  changes: Change[]; edits: PreviewEdits; onEdits: (update: (current: PreviewEdits) => PreviewEdits) => void
  nodes: GraphNode[]; tables: TableMeta[]; labels: Record<string, string>; nodeTypes: Record<string, { table: string }>
  disabled: boolean; showAll?: boolean
  selection?: { excluded: string[]; toggle: (key: string) => void }
}) {
  const choose = (change: Change, key: string, value: unknown) => {
    onEdits((current) => ({ ...current, [change.key]: { ...current[change.key], [key]: value } }))
  }
  const references = (column: Column | undefined, field: string, owner: Change) => {
    const table = field === 'reader_reveal_beat_id' ? nodeTypes.beat?.table : column?.foreignKey?.table
    const type = Object.keys(nodeTypes).find((key) => nodeTypes[key]?.table === table)
    if (!type) return null
    return [
      ...(field === 'reader_reveal_beat_id' ? [{ value: -1, label: '尚未揭示' }] : []),
      ...nodes.filter((node) => node.type === type).map((node) => ({ value: Number(node.id.split(':')[1]), label: node.label })),
      ...changes.filter((change) => change.ref && change.type === type
        && (owner.key.startsWith('operation:') ? changes.indexOf(change) < changes.indexOf(owner)
          : !owner.key.startsWith('node:') || changes.indexOf(change) < changes.indexOf(owner))).map((change) => ({
        value: change.ref!, label: change.ref === '@beat' ? '本拍' : String(edits[change.key]?.name ?? edits[change.key]?.title
          ?? change.after.name ?? change.after.title ?? change.after.statement ?? `新增${nodeLabel(change.type)}`),
      })),
    ]
  }
  return <>
      {changes.map((change, index) => {
        const excluded = selection?.excluded.includes(change.key)
        return <details className="summary-change" data-action={change.action} key={change.key} open={showAll || index === 0}>
        <summary><b>{actions[change.action]}{RELATION_LABELS[change.type] ?? nodeLabel(change.type)}</b><span>{change.reason}</span></summary>
        {selection && change.action !== 'delete' && <label className="preview-selection">
          <input type="checkbox" checked={!excluded} disabled={disabled} onChange={() => selection.toggle(change.key)} />
          写入此项变更
        </label>}
        {change.impacts && <ul className="deletion-impacts">
          {(['cascade', 'dependent', 'blockers', 'softRefs'] as const).flatMap((kind) => (change.impacts?.[kind] ?? []).map((row) =>
            <li key={`${kind}:${row.table}:${row.column}`}>{kind === 'cascade' ? '级联删除' : kind === 'dependent' ? '删除依赖' : kind === 'blockers' ? '解除关联' : '重置引用'} {row.count} 行 · {RELATION_LABELS[row.table] ?? nodeLabel(NODE_BY_TABLE[row.table] ?? row.table)}</li>))}
        </ul>}
        {Object.keys({ ...change.before, ...change.after }).filter((key) => !['id', 'created_at', 'updated_at'].includes(key)).map((key) => {
          const column = tables.find((table) => table.name === (change.table ?? nodeTypes[change.type]?.table ?? change.type))?.columns.find((item) => item.name === key)
          const options = references(column, key, change)
          const label = labels[key] ?? key
          const read = (value: unknown) => value == null ? '空' : options
            ? options.find((option) => option.value === value)?.label ?? String(value)
            : String(value)
          const value = Object.hasOwn(edits[change.key] ?? {}, key) ? edits[change.key]?.[key] : (Object.hasOwn(change.raw ?? {}, key) ? change.raw?.[key] : change.after[key])
          const editable = change.editable?.includes(key)
          const choices = change.choices?.[key] ?? column?.enum
          const numeric = /INT|REAL|NUM/i.test(column?.type ?? '')
          return <div className="summary-diff" key={key}>
            <strong>{label}</strong>
            {key in change.before && <span className="before">{read(change.before[key])}{change.action === 'update' && <span aria-hidden="true"> →</span>}</span>}
            {key in change.after && <span className="after">
              {!editable ? read(value) : options ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={disabled || excluded}
                onChange={(event) => choose(change, key, options.find((option) => String(option.value) === event.target.value)?.value ?? null)}>
                <option value="">（空）</option>
                {options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
              </select> : choices ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={disabled || excluded}
                onChange={(event) => choose(change, key, choices.find((option) => String(option) === event.target.value) ?? null)}>
                {!change.choices?.[key] && <option value="">（空）</option>}
                {choices.map((option) => <option value={option} key={option}>{option}</option>)}
              </select> : numeric ? <input aria-label={`修改${label}`} type="number" value={String(value ?? '')} disabled={disabled || excluded}
                onChange={(event) => choose(change, key, event.target.value === '' ? null : event.target.valueAsNumber)} />
                : <textarea aria-label={`修改${label}`} rows={key === 'summary' ? 4 : 1} value={String(value ?? '')} disabled={disabled || excluded}
                  onChange={(event) => choose(change, key, event.target.value)} />}
            </span>}
          </div>
        })}
      </details>})}
  </>
}
