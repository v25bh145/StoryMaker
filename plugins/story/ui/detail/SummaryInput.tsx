import { useRef, useState } from 'react'
import { nodeLabel } from '../copy'
import type { GraphNode } from '../graph/model'

export interface SummaryReference { id: number; type: string; label: string }

export function SummaryInput({ value, nodes, references, onChange, onReference, onRemove }: {
  value: string
  nodes: GraphNode[]
  references: SummaryReference[]
  onChange: (value: string) => void
  onReference: (reference: SummaryReference, summary: string) => void
  onRemove: (reference: SummaryReference) => void
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState(0)
  const [open, setOpen] = useState(false)
  const [type, setType] = useState('')
  const [index, setIndex] = useState(0)
  const match = open ? /\/([^/\n[\]]{0,60})$/.exec(value.slice(0, caret)) : null
  const terms = (match?.[1] ?? '').trim().toLocaleLowerCase().split(/\s+/)
  const options = match ? nodes.filter((node) => (!type || type === node.type) &&
    terms.every((term) => `${node.label} ${nodeLabel(node.type)} ${node.type}`.toLocaleLowerCase().includes(term))).slice(0, 12) : []
  const choose = (node: GraphNode) => {
    if (!match) return
    const label = node.label.replace(/\n/g, ' ')
    const next = match.index + label.length
    onReference({ id: Number(node.id.split(':')[1]), type: node.type, label },
      value.slice(0, match.index) + label + value.slice(caret))
    setOpen(false)
    setIndex(0)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(next, next) })
  }
  return <div className="field summary-input" data-field="summary">
    <label htmlFor="beat-summary-input">摘要</label>
    <textarea id="beat-summary-input" ref={input} value={value} rows={5} placeholder="输入摘要，键入 / 引用故事节点"
      aria-expanded={Boolean(match)} onBlur={(event) => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) setOpen(false) }}
      onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
      onChange={(event) => {
        setCaret(event.currentTarget.selectionStart)
        setOpen(true)
        setIndex(0)
        onChange(event.currentTarget.value)
      }}
      onKeyDown={(event) => {
        if (!match) return
        if (event.key === 'Escape') { event.preventDefault(); setOpen(false); return }
        if (!options.length) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          setIndex((current) => (current + options.length + (event.key === 'ArrowDown' ? 1 : -1)) % options.length)
        }
        if (event.key === 'Enter') { event.preventDefault(); choose(options[index] ?? options[0]!) }
      }} />
    {match && <div className="summary-references" role="group" aria-label="引用故事节点">
      <select aria-label="引用的节点类型" value={type} onChange={(event) => { setType(event.target.value); setIndex(0) }}>
        <option value="">所有节点类型</option>
        {[...new Set(nodes.map((node) => node.type))].map((key) => <option key={key} value={key}>{nodeLabel(key)}</option>)}
      </select>
      {options.length ? options.map((node, option) => <button key={node.id} type="button" data-active={option === index}
        onPointerDown={(event) => event.preventDefault()} onClick={() => choose(node)}>
        <strong>{node.label}</strong><small>{nodeLabel(node.type)}</small>
      </button>) : <p className="muted">{nodes.length ? '没有匹配的节点' : '没有可引用的节点'}</p>}
    </div>}
    {references.length > 0 && <div className="summary-chips" role="group" aria-label="已引用节点">
      {references.map((reference) => <button key={`${reference.type}:${reference.id}`} type="button"
        aria-label={`移除引用 ${reference.label}`} onClick={() => onRemove(reference)}
        title={`移除引用 · ${nodeLabel(reference.type)}`}>
        {reference.label}<span aria-hidden="true">×</span>
      </button>)}
    </div>}
  </div>
}
