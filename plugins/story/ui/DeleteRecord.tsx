import { useState } from 'react'
import { call, messageOf, sdk } from './api'
import { nodeLabel } from './copy'

interface DeletePlan {
  label?: string
  revision?: string
  counts?: { cascade?: number; softRefs?: number }
  blockers?: Array<{ table: string; column: string; count: number; notNull: boolean }>
}

export function useDeleteRecord(dbPath: string | undefined, onDeleted: () => void, onError: (error: string) => void) {
  const [pending, setPending] = useState<{ type: string; id: number; label: string; warning?:string; plan: DeletePlan }>()
  const [choices, setChoices] = useState<Record<string, { action: string; value: string }>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const open = async ({ type, id, label, warning }: { type: string; id: number; label?: string; warning?:string }) => {
    if (!dbPath || busy || pending) return
    setBusy(true)
    try {
      const plan = await call<DeletePlan>('story.deletePlan', { path: dbPath, type, id }, 20_000)
      setChoices({})
      setError('')
      setPending({ type, id, warning, label: label || plan.label || `${nodeLabel(type)} #${id}`, plan })
    } catch (cause) { onError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  const blockers = pending?.plan.blockers ?? []
  const valid = blockers.every(({ table, column }) => {
    const choice = choices[`${table}.${column}`]
    return choice && (choice.action !== 'reassign' || /^[1-9]\d*$/.test(choice.value))
  })
  const remove = async () => {
    if (!dbPath || !pending || busy || !valid) return
    setBusy(true)
    setError('')
    try {
      const actions = blockers.map(({ table, column }) => {
        const { action, value } = choices[`${table}.${column}`]
        return { table, column, action, ...(action === 'reassign' ? { value: Number(value) } : {}) }
      })
      await call('story.deleteRecord', { path: dbPath, type: pending.type, id: pending.id, body: { actions, revision: pending.plan.revision } }, 30_000)
      setPending(undefined)
      onDeleted()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  const dialog = pending && <div className="graph-modal" role="dialog" aria-modal="true" aria-label="删除确认"
    onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setPending(undefined) }}>
    <div className="graph-modal-card">
      <h2>删除「{pending.label}」？</h2>
      {pending.warning&&<p className="error-text">{pending.warning}</p>}
      <p className="muted">关联记录将级联删除 {pending.plan.counts?.cascade ?? 0} 行，重置 {pending.plan.counts?.softRefs ?? 0} 处引用。</p>
      {blockers.map(({ table, column, count, notNull }) => {
        const key = `${table}.${column}`
        const choice = choices[key]
        return <div className="delete-blocker" key={key}>
          <code>{key}</code><span>{count} 行引用</span>
          <select aria-label={`处理 ${key}`} value={choice?.action ?? ''} disabled={busy}
            onChange={(event) => setChoices((previous) => ({ ...previous, [key]: { action: event.target.value, value: '' } }))}>
            <option value="" disabled>选择处理方式</option>
            {!notNull && <option value="null">清除引用</option>}
            {column!=='parent_manuscript_id'&&<option value="delete">一并删除</option>}<option value="reassign">改挂到其他记录</option>
          </select>
          {choice?.action === 'reassign' && <input aria-label="目标记录 ID" inputMode="numeric" value={choice.value} disabled={busy}
            onChange={(event) => setChoices((previous) => ({ ...previous, [key]: { ...choice, value: event.target.value } }))} />}
        </div>
      })}
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="graph-modal-actions">
        <button autoFocus disabled={busy} onClick={() => setPending(undefined)}>取消</button>
        <button className="danger" disabled={busy || !valid} onClick={() => void remove()}>确认删除</button>
      </div>
    </div>
  </div>
  return { open, dialog, busy }
}
