import { nodeLabel } from '../copy'

export function NewNodeSelect<T extends string>({ types, disabled, label = "新增节点", onSelect }: {
  types: readonly T[]; disabled?: boolean; label?: string; onSelect: (type: T) => void
}) {
  return <select aria-label={label} value="" disabled={disabled} onChange={(event) => {
    const type = types.find((item) => item === event.currentTarget.value)
    if (type) onSelect(type)
  }}>
    <option value="" disabled>＋ 新增节点</option>
    {types.map((type) => <option key={type} value={type}>{nodeLabel(type)}</option>)}
  </select>
}
