import { useState } from 'react'
import { NODE_BY_TABLE, nodeLabel } from '../copy'
import { RELATION_LABELS, type Column, type Fields, type TableMeta } from './Related'
import type { GraphNode } from '../graph/model'
import { useStoryLocale } from '../locale'
import { FieldMarkdown, ResultMarkdown } from '../ResultMarkdown'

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
  alternatives?: Record<string, unknown[]>
  deleteReason?: string
  impacts?: Record<'cascade' | 'dependent' | 'blockers' | 'softRefs', Array<{ table: string; column: string; count: number }>>
}

export type PreviewVariants = Record<string, Record<string, number>>
export type PreviewEdits = Record<string, Fields>
const actions = { insert: '新增', update: '修改', delete: '删除' }

export function ChangePreview({ changes, edits, onEdits, nodes, tables, labels, nodeTypes, disabled, showAll = false, deferClosed = false, selection, variants }: {
  changes: Change[]; edits: PreviewEdits; onEdits?: (update: (current: PreviewEdits) => PreviewEdits) => void
  nodes: GraphNode[]; tables: TableMeta[]; labels: Record<string, string>; nodeTypes: Record<string, { table: string }>
  disabled: boolean; showAll?: boolean; deferClosed?: boolean
  variants?: { selected: PreviewVariants; choose: (key: string, field: string, index: number) => void }
  selection?: { allowDelete?: boolean; excluded: string[]; toggle: (key: string) => void }
}) {
  const t = useStoryLocale()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const order = new Map(changes.map((change, index) => [change.key, index]))
  const nodeGroups = new Map<string, Change[]>()
  const relationGroups = new Map<string, Change[]>()
  for (const change of changes) {
    const table = change.table ?? nodeTypes[change.type]?.table ?? change.type
    const type = nodeTypes[change.type] ? change.type : NODE_BY_TABLE[table]
    const groups = type ? nodeGroups : relationGroups
    const group = type || table
    const members = groups.get(group)
    if (members) members.push(change)
    else groups.set(group, [change])
  }
  const choose = (change: Change, key: string, value: unknown) => {
    onEdits?.((current) => ({ ...current, [change.key]: { ...current[change.key], [key]: value } }))
  }
  const references = (column: Column | undefined, field: string, owner: Change) => {
    const table = field === 'reader_reveal_beat_id' ? nodeTypes.beat?.table : column?.foreignKey?.table
    const type = Object.keys(nodeTypes).find((key) => nodeTypes[key]?.table === table)
    if (!type) return null
    return [
      ...(field === 'reader_reveal_beat_id' ? [{ value: -1, label: '尚未揭示' }] : []),
      ...nodes.filter((node) => node.type === type).map((node) => ({ value: Number(node.id.split(':')[1]), label: node.label })),
      ...changes.filter((change) => change.ref && change.type === type
        && (!(owner.key.startsWith('operation:') || owner.key.startsWith('node:'))
          || order.get(change.key)! < order.get(owner.key)!)).map((change) => ({
        value: change.ref!, label: change.ref === '@beat' ? '本拍' : String(edits[change.key]?.name ?? edits[change.key]?.title
          ?? change.after.name ?? change.after.title ?? change.after.statement ?? `新增${nodeLabel(change.type)}`),
      })),
    ]
  }
  const renderChange = (change: Change) => {
    const excluded = selection?.excluded.includes(change.key)
    const open = expanded[change.key] ?? (showAll || order.get(change.key) === 0)
    return <details className="summary-change" data-action={change.action} key={change.key} open={open}
      onToggle={deferClosed ? (event) => {
        if (event.target !== event.currentTarget) return
        const next = event.currentTarget.open
        setExpanded((current) => current[change.key] === next ? current : { ...current, [change.key]: next })
      } : undefined}>
      <summary><b>{actions[change.action]}{RELATION_LABELS[change.type] ?? nodeLabel(change.type)}</b><span className="change-reason"><ResultMarkdown text={change.reason} inline /></span></summary>
      {change.deleteReason && <p className="continuity-item" role="note">
        {t('另一批建议删除此项，理由为「', 'Another batch proposed deletion because “')}{change.deleteReason}
        {t('」。默认保留原记录，勾选后仅写入下方修改。', '”. Leave unchecked to keep the record unchanged, or select to apply only the update below.')}
      </p>}
      {selection && (selection.allowDelete || change.action !== 'delete') && <label className="preview-selection">
        <input type="checkbox" checked={!excluded} disabled={disabled} onChange={() => selection.toggle(change.key)} />
        写入此项变更
      </label>}
      {change.impacts && <ul className="deletion-impacts">
        {(['cascade', 'dependent', 'blockers', 'softRefs'] as const).flatMap((kind) => (change.impacts?.[kind] ?? []).map((row) =>
          <li key={`${kind}:${row.table}:${row.column}`}>{kind === 'cascade' ? '级联删除' : kind === 'dependent' ? '删除依赖' : kind === 'blockers' ? '解除关联' : '重置引用'} {row.count} 行 {RELATION_LABELS[row.table] ?? nodeLabel(NODE_BY_TABLE[row.table] ?? row.table)}</li>))}
      </ul>}
      {(!deferClosed || open) && Object.keys({ ...change.before, ...change.after }).filter((key) => !['id', 'created_at', 'updated_at'].includes(key)).map((key) => {
        const column = tables.find((table) => table.name === (change.table ?? nodeTypes[change.type]?.table ?? change.type))?.columns.find((item) => item.name === key)
        const options = references(column, key, change)
        const label = labels[key] ?? key
        const read = (value: unknown) => value == null ? '空' : options
          ? options.find((option) => option.value === value)?.label ?? String(value)
          : String(value)
        const value = Object.hasOwn(edits[change.key] ?? {}, key) ? edits[change.key]?.[key] : (Object.hasOwn(change.raw ?? {}, key) ? change.raw?.[key] : change.after[key])
        const alternatives = change.alternatives?.[key]
        const variant = variants?.selected[change.key]?.[key] ?? 0
        const editable = onEdits && change.editable?.includes(key)
        const choices = change.choices?.[key] ?? column?.enum
        const numeric = /INT|REAL|NUM/i.test(column?.type ?? '')
        const render = (entry: unknown) => key === 'form' && change.table === 'T3_5_manuscript'
          ? ({ short_story: t('短篇小说', 'Short story'), novel: t('长篇小说', 'Novel'), script: t('剧本', 'Script') } as Record<string, string>)[String(entry)] ?? read(entry)
          : !options && !choices && typeof entry === 'string'
          ? <div className="result-markdown"><ResultMarkdown text={entry} /></div>
          : read(entry)
        return <div className="summary-diff" key={key}>
          <strong>{label}</strong>
          {key in change.before && <div className="before">{render(change.before[key])}</div>}
          {key in change.after && <div className="after">
            {variants && alternatives?.length ? <>
              <label className="summary-variant">
                {t('分批建议', 'Batch suggestions')}
                <select aria-label={`${label}${t('版本', ' version')}`} disabled={disabled || excluded} value={variant}
                  onChange={(event) => variants.choose(change.key, key, Number(event.target.value))}>
                  {alternatives.map((_, index) => <option value={index} key={index}>{index + 1} / {alternatives.length}</option>)}
                </select>
              </label>
              {render(alternatives[variant])}
            </> : !editable ? render(value) : options ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={disabled || excluded}
              onChange={(event) => choose(change, key, options.find((option) => String(option.value) === event.target.value)?.value ?? null)}>
              <option value="">（空）</option>
              {options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
            </select> : choices ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={disabled || excluded}
              onChange={(event) => choose(change, key, choices.find((option) => String(option) === event.target.value) ?? null)}>
              {!change.choices?.[key] && <option value="">（空）</option>}
              {choices.map((option) => <option value={option} key={option}>{option}</option>)}
            </select> : numeric ? <input aria-label={`修改${label}`} type="number" value={String(value ?? '')} disabled={disabled || excluded}
              onChange={(event) => choose(change, key, event.target.value === '' ? null : event.target.valueAsNumber)} />
              : <>
                <textarea aria-label={`修改${label}`} rows={key === 'body_md' ? 12 : key === 'summary' ? 4 : 1} value={String(value ?? '')} disabled={disabled || excluded}
                  onChange={(event) => choose(change, key, event.target.value)} />
                {typeof value === 'string' && value.trim() &&
                  <FieldMarkdown text={value} label={t('Markdown 预览', 'Markdown preview')} />}
              </>}
          </div>}
        </div>
      })}
    </details>
  }
  return <div className="change-groups">
    {([
      [nodeGroups, t('节点', 'Nodes')],
      [relationGroups, t('关联', 'Links')],
    ] as const).map(([groups, title]) => groups.size > 0 && <section key={title} aria-label={title}>
      <h4>{title}</h4>
      {[...groups].map(([type, members]) => <div key={type} className="change-group">
        <h5>{RELATION_LABELS[type] ?? nodeLabel(type)} <small>{members.length}</small></h5>
        {members.map(renderChange)}
      </div>)}
    </section>)}
  </div>
}
