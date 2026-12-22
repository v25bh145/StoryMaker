import { GRAPH_FIELDS, nodeLabel } from '../copy'
import type { GraphNode } from './model'

export type Operator = 'eq' | 'ne' | 'gte' | 'lte' | 'contains'
export interface Condition { field: string; op: Operator; value: string }
export type Filters = Record<string, Condition[]>
const operators: Array<[Operator, string]> = [['eq', '等于'], ['ne', '不等于'], ['gte', '大于等于'], ['lte', '小于等于'], ['contains', '包含']]
const unset: Condition = { field: '', op: 'eq', value: '' }
const names: Record<string, string> = { label: '标题', id: '编号', annotation_body: '批注内容', annotation_quote: '引用文字', annotation_scope: '批注范围', ...GRAPH_FIELDS }

function valueOf(node: GraphNode, field: string): unknown {
  if (field === 'label') return node.label
  if (field === 'id') return Number(node.id.split(':')[1])
  return node.attrs?.[field]
}

export function matchesConditions(node: GraphNode, conditions: Condition[]) {
  return conditions.every(({ field, op, value }) => {
    if (!field || value === '') return true
    const candidate = valueOf(node, field)
    if (candidate == null) return false
    if (op === 'gte' || op === 'lte') {
      if (typeof candidate !== 'number' || !Number.isFinite(Number(value))) return false
      return op === 'gte' ? candidate >= Number(value) : candidate <= Number(value)
    }
    if (op === 'contains') return String(candidate).toLocaleLowerCase().includes(value.toLocaleLowerCase())
    return (String(candidate) === value) === (op === 'eq')
  })
}

export function TypeConditions({ type, nodes, conditions, onChange }: { type: string; nodes: GraphNode[]; conditions: Condition[]; onChange: (next: Condition[]) => void }) {
  const fields = ['label', 'id', ...new Set(nodes.flatMap((node) => Object.keys(node.attrs ?? {})).filter((key) => key !== 'id'))]
  const update = (index: number, condition: Condition) => onChange(conditions.map((entry, i) => i === index ? condition : entry))
  return <section className="type-conditions" aria-label={`${(type === 'annotation' ? '批注' : nodeLabel(type))}的条件`}>
    <header><b>{(type === 'annotation' ? '批注' : nodeLabel(type))}</b><button onClick={() => onChange([...conditions, unset])}>加条件</button></header>
    {conditions.map((condition, index) => {
      const candidates = [...new Set(nodes.map((node) => valueOf(node, condition.field)).filter((value) => value != null))]
      const numeric = candidates.length > 0 && candidates.every((value) => typeof value === 'number')
      const selectValue = condition.op === 'eq' || condition.op === 'ne'
      return <div key={index} className="type-condition">
        <select aria-label="筛选字段" value={condition.field} onChange={(event) => update(index, { ...unset, field: event.target.value })}>
          <option value="">选择字段</option>{fields.map((field) => <option key={field} value={field}>{names[field] ?? field}</option>)}
        </select>
        <select aria-label="比较方式" disabled={!condition.field} value={condition.op} onChange={(event) => update(index, { ...condition, op: event.target.value as Operator, value: '' })}>
          {operators.filter(([op]) => numeric || (op !== 'gte' && op !== 'lte')).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
        </select>
        <button aria-label="移除条件" onClick={() => onChange(conditions.filter((_, i) => i !== index))}>×</button>
        {condition.field && (selectValue && candidates.length <= 150
          ? <select className="condition-value" aria-label="筛选值" value={condition.value} onChange={(event) => update(index, { ...condition, value: event.target.value })}>
            <option value="">选择值</option>{candidates.map(String).sort((a, b) => a.localeCompare(b, 'zh', { numeric: true })).map((value) => <option key={value}>{value}</option>)}
          </select>
          : <input className="condition-value" aria-label="筛选值" type={numeric && condition.op !== 'contains' ? 'number' : 'text'} value={condition.value} onChange={(event) => update(index, { ...condition, value: event.target.value })} />)}
      </div>
    })}
  </section>
}
