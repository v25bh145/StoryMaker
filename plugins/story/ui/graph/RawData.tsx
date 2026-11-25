import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, detailsOf, messageOf, sdk } from '../api'
import type { RawMatch } from './App'
import './raw.css'

interface Column {
  name: string
  type: string
  notNull?: boolean
  primaryKey?: boolean
  readonly?: boolean
  enum?: Array<string | number>
  foreignKey?: { table: string }
  default?: unknown
}
interface TableMeta { name: string; primaryKey: string[]; readonly: boolean; columns: Column[] }
interface Schema { tables: TableMeta[]; views: TableMeta[]; schemaVersion?: number; currentSchemaVersion?: number }
type Row = Record<string, unknown>
type DisplayRow = { row: Row; key: string; isNew?: boolean; index?: number }

const PAGE = 100

function keyOf(meta: TableMeta, row: Row): string {
  return JSON.stringify(meta.primaryKey.length ? pkOf(meta, row) : row)
}
function pkOf(meta: TableMeta, row: Row): Record<string, unknown> {
  return Object.fromEntries(meta.primaryKey.map((name) => [name, row[name]]))
}
function isReadonly(column: Column, isNew = false): boolean {
  return Boolean(column.readonly || (column.primaryKey && !isNew))
}
function cellText(value: unknown): string {
  return value === null || value === undefined ? '∅' : String(value)
}
function defaultFor(column: Column): unknown {
  if (column.default == null) return undefined
  const raw = String(column.default)
  if (/^null$/i.test(raw)) return undefined
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'")
  const numeric = Number(raw)
  return Number.isFinite(numeric) ? numeric : undefined
}

export function RawData({ dbPath, initialMatch, onDirty }: { dbPath: string; initialMatch?: RawMatch; onDirty: (dirty: boolean) => void }) {
  const [schema, setSchema] = useState<Schema | null>(null)
  const [table, setTable] = useState(initialMatch?.table ?? 'T1_2_entity')
  const [rows, setRows] = useState<Row[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [order, setOrder] = useState('')
  const [dir] = useState<'asc' | 'desc'>('asc')
  const [filterColumn, setFilterColumn] = useState(initialMatch?.field ?? '')
  const [filterOp, setFilterOp] = useState(initialMatch ? 'eq' : 'contains')
  const [filterValue, setFilterValue] = useState(initialMatch?.value ?? '')
  const [appliedFilter, setAppliedFilter] = useState(initialMatch ? [{ column: initialMatch.field, op: 'eq', value: initialMatch.value }] : [])
  const [edits, setEdits] = useState<Map<string, { row: Row; values: Row }>>(new Map())
  const [inserts, setInserts] = useState<Row[]>([])
  const [deletes, setDeletes] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const requestRef = useRef(0)
  const [saved, setSaved] = useState('')
  const [conflict, setConflict] = useState(false)
  const [conflictRows, setConflictRows] = useState<string[]>([])
  const [jobBusy, setJobBusy] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [bulkAsk, setBulkAsk] = useState<{ count: number; cascade: number; soft: number; prepared: Array<{ pk: string; plan: { blockers?: Array<{ table: string; column: string }> } }> } | null>(null)

  const meta = useMemo(() => {
    if (!schema) return null
    return [...schema.tables, ...schema.views].find((item) => item.name === table) ?? null
  }, [schema, table])
  const oldSchema = (schema?.schemaVersion ?? 24) < (schema?.currentSchemaVersion ?? 24)
  const readonly = oldSchema || !meta || meta.readonly || !schema?.tables.some((item) => item.name === table)
  const dirty = edits.size > 0 || inserts.length > 0 || deletes.size > 0
  const dirtyCount = edits.size + inserts.length + deletes.size

  const load = useCallback(async () => {
    const request = ++requestRef.current
    setBusy(true)
    setError('')
    try {
      const currentSchema = schema ?? await call<Schema>('story.schema', { path: dbPath }, 30_000)
      if (request !== requestRef.current) return
      if (!schema) setSchema(currentSchema)
      const current = [...currentSchema.tables, ...currentSchema.views].find((item) => item.name === table)
      if (!current) return
      const filters = appliedFilter
      const result = await call<{ rows: Row[]; total: number }>('story.rows', { path: dbPath, table, limit: PAGE, offset, order: order || current.primaryKey[0], dir, filters }, 30_000)
      if (request !== requestRef.current) return
      setRows(result.rows)
      setTotal(result.total)
      try {
        const payload = await call<{ jobs: Array<{ state: string; dbPath: string }> }>('story.jobs.list', undefined, 10_000)
        if (request === requestRef.current) setJobBusy((payload.jobs ?? []).some((job) => (job.state === 'queued' || job.state === 'running') && job.dbPath === dbPath))
      } catch { if (request === requestRef.current) setJobBusy(false) }
    } catch (cause) {
      if (request === requestRef.current) setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      if (request === requestRef.current) setBusy(false)
    }
  }, [dbPath, dir, appliedFilter, offset, order, schema, table])

  useEffect(() => { void load() }, [load])

  const setCell = (row: Row, column: Column, value: unknown) => {
    if (!meta || readonly || isReadonly(column)) return
    const key = keyOf(meta, row)
    setEdits((previous) => {
      const next = new Map(previous)
      const current = next.get(key) ?? { row, values: { ...row } }
      const values = { ...current.values, [column.name]: value }
      const changed = Object.keys(values).some((name) => JSON.stringify(values[name] ?? null) !== JSON.stringify(current.row[name] ?? null))
      if (changed) next.set(key, { row: current.row, values }); else next.delete(key)
      return next
    })
  }


  const removeSelected = async () => {
    if (!meta || selected.size === 0) return
    const chosen = display.filter((item) => !item.isNew && selected.has(item.key))
    try {
      const prepared = await Promise.all(chosen.map(async (item) => {
        const pk = meta.primaryKey.length === 1 ? String(item.row[meta.primaryKey[0]!] ?? '') : meta.primaryKey.map((name) => `${name}=${String(item.row[name] ?? '')}`).join(',')
        const plan = await call<{ counts?: { cascade?: number; softRefs?: number }; blockers?: Array<{ table: string; column: string; count: number; notNull?: boolean }> }>('story.tableDeletePlan', { path: dbPath, table, pk }, 20_000)
        return { item, pk, plan }
      }))
      const hard = prepared.flatMap(({ plan }) => (plan.blockers ?? []).filter((blocker) => blocker.notNull))
      if (hard.length > 0) {
        setError(`不能批量删除：${hard.map((item) => `${item.table}.${item.column} × ${item.count}`).join('，')} 是 NOT NULL 引用。`)
        return
      }
      const cascade = prepared.reduce((sum, { plan }) => sum + (plan.counts?.cascade ?? 0), 0)
      const soft = prepared.reduce((sum, { plan }) => sum + (plan.counts?.softRefs ?? 0), 0)
      setBulkAsk({ count: chosen.length, cascade, soft, prepared })
      return
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const confirmBulk = async () => {
    if (!bulkAsk) return
    const ask = bulkAsk
    setBulkAsk(null)
    try {
      for (const { pk, plan } of ask.prepared) {
        const actions = (plan.blockers ?? []).map((blocker) => ({ table: blocker.table, column: blocker.column, action: 'null' }))
        await call('story.deleteTableRow', { path: dbPath, table, pk, body: { actions } }, 30_000)
      }
      setSelected(new Set())
      setSaved(`已删除 ${ask.count} 行`)
      await load()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const removeRow = async (row: Row) => {
    if (!meta) return
    const pk = meta.primaryKey.length === 1 ? String(row[meta.primaryKey[0]!] ?? '') : meta.primaryKey.map((name) => `${name}=${String(row[name] ?? '')}`).join(',')
    try {
      const plan = await call<{ counts?: { cascade?: number; blockers?: number; softRefs?: number }; blockers?: Array<{ table: string; column: string; count: number }> }>('story.tableDeletePlan', { path: dbPath, table, pk }, 20_000)
      const blockers = plan.blockers ?? []
      if (blockers.length > 0) {
        setError(`不能删除：${blockers.map((item) => `${item.table}.${item.column} × ${item.count}`).join('，')} 仍引用它。`)
        return
      }
      const counts = plan.counts ?? {}
      const choice = await sdk.confirm({ title: '删除行', message: '确定删除这一行？', detail: `将一并删除 ${counts.cascade ?? 0} 行关联数据；软引用 ${counts.softRefs ?? 0} 行会被置空/重置。`, buttons: ['取消', '删除'], cancelId: 0, defaultId: 0 })
      if (choice !== 1) return
      await call('story.deleteTableRow', { path: dbPath, table, pk, body: { actions: [] } }, 30_000)
      await load()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const save = useCallback(async (): Promise<boolean> => {
    if (!dirty) return true
    if (!meta || readonly || busy || saving.current) return false
    saving.current = true
    setBusy(true)
    setConflict(false)
    setConflictRows([])
    setError('')
    try {
      const updates = [...edits.values()].map(({ row, values }) => {
        const changedNames = Object.keys(values).filter((name) => JSON.stringify(values[name] ?? null) !== JSON.stringify(row[name] ?? null))
        const base = Object.fromEntries(changedNames.map((name) => [name, row[name] ?? null]))
        const next = Object.fromEntries(changedNames.map((name) => [name, values[name] ?? null]))
        return { pk: pkOf(meta, row), values: next, base }
      }).filter((item) => Object.keys(item.values).length > 0)
      const body = {
        updates,
        inserts: inserts.map((row) => ({ values: Object.fromEntries(meta.columns.filter((column) => !isReadonly(column, true) && row[column.name] !== undefined).map((column) => [column.name, row[column.name]])) })),
        deletes: [...deletes].map((key) => ({ pk: JSON.parse(key) })),
      }
      await call('story.mutateRows', { path: dbPath, table, body }, 30_000)
      setEdits(new Map()); setInserts([]); setDeletes(new Set())
      setSaved(`已保存 ${new Date().toLocaleTimeString()}`)
      await load()
      return true
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
      if (codeOf(cause) === 'E_JOB_BUSY') setJobBusy(true)
      if (codeOf(cause) === 'E_CONFLICT') {
        setConflict(true)
        const details = detailsOf(cause)
        const pk = details?.pk && typeof details.pk === 'object' ? JSON.stringify(details.pk) : ''
        setConflictRows([`${String(details?.table ?? table)} ${pk}`.trim()])
      }
      return false
    } finally {
      saving.current = false
      setBusy(false)
    }
  }, [busy, dbPath, deletes, dirty, edits, inserts, load, meta, readonly, table])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      if (dirty) void save()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dirty, save])

  useEffect(() => {
    onDirty(dirty)
  }, [dirty, onDirty])
  useEffect(() => () => { onDirty(false); sdk.setContext({ 'focus.dirty': false }) }, [onDirty])

  useEffect(() => {
    const offSave = sdk.onRequest('window.save', async (payload) => {
      if ((payload as { dryRun?: boolean } | null)?.dryRun === true) return { supported: true }
      const ok = await save()
      if (!ok) throw new Error('保存失败')
      return { saved: true }
    })
    const offClose = sdk.onBeforeClose(async () => {
      if (!dirty) return true
      const choice = await sdk.confirm({ title: '未保存的原始数据', message: `有 ${dirtyCount} 处未保存的修改。`, detail: '离开前是否保存？', buttons: ['取消', '不保存', '保存并离开'], cancelId: 0, defaultId: 2 })
      if (choice === 0) return false
      if (choice === 2) return save()
      return true
    })
    sdk.setContext({ 'focus.dirty': dirty })
    return () => { offSave(); offClose() }
  }, [dirty, dirtyCount, save])

  if (!schema || !meta) return <p className="page-loading">{error || '正在读取 schema…'}</p>

  const display: DisplayRow[] = [
    ...inserts.map((row, index) => ({ row: { ...row, __new: true, __index: index }, key: `new:${index}`, isNew: true, index })),
    ...rows.filter((row) => !deletes.has(keyOf(meta!, row))).map((row) => ({ row: (edits.get(keyOf(meta!, row))?.values ?? row) as Row, key: keyOf(meta!, row) })),
  ]
  const tableGroups = ['T0', 'T1', 'T2', 'T3'].map((prefix) => ({ prefix, items: schema.tables.filter((item) => item.name.startsWith(prefix)) }))
  tableGroups.push({ prefix: '视图', items: schema.views })
  const changeTable = (name: string) => {
    if (busy || name === table) return
    if (dirty && !window.confirm(`有 ${dirtyCount} 处未保存，切换会丢弃。继续？`)) return
    setRows([]); setTotal(0); setOffset(0); setOrder(''); setEdits(new Map()); setInserts([]); setDeletes(new Set()); setSelected(new Set())
    setFilterColumn(''); setFilterOp('contains'); setFilterValue(''); setAppliedFilter([])
    setSaved(''); setConflict(false); setConflictRows([])
    setTable(name)
  }

  return (
    <div className="raw-page">
      <header className="page-head">
        <div className="raw-table-picker">
          <h2>原始数据 <small>{total} 行</small></h2>
          <select aria-label="数据表" value={table} disabled={busy}
            onChange={(event) => changeTable(event.target.value)}>
            {tableGroups.filter((group) => group.items.length).map((group) => <optgroup key={group.prefix} label={group.prefix}>
              {group.items.map((item) => <option value={item.name} key={item.name}>{item.name}</option>)}
            </optgroup>)}
          </select>
        </div>
        <div className="raw-actions">
          <button onClick={() => void load()} disabled={busy}>刷新</button>
          <button onClick={() => { setInserts((previous) => [...previous, Object.fromEntries(meta.columns.map((column) => [column.name, defaultFor(column)]))]) }} disabled={busy || readonly || table === 'T0_1_meta'}>新增行</button>
          <button onClick={() => void removeSelected()} disabled={busy || readonly || selected.size === 0}>删除选中{selected.size ? ` (${selected.size})` : ''}</button>
          <button className="primary" onClick={() => void save()} disabled={!dirty || busy || readonly || jobBusy}>保存{dirty ? ` (${dirtyCount})` : ''}</button>
        </div>
      </header>
      {error && <div className="banner error">{error}</div>}
      {jobBusy && <div className="banner warn">这个库上有后台作业正在写入，保存已暂时禁用；作业结束后刷新即可。</div>}
      {oldSchema && <div className="banner warn">请在故事设置中升级此数据库后编辑。</div>}
      {conflict && (
        <div className="banner warn">
          数据已被外部修改，保存被拒绝。
          {conflictRows.length > 0 && <ul className="conflict-list">{conflictRows.map((row) => <li key={row}>{row}</li>)}</ul>}
          <button onClick={() => { setConflict(false); setConflictRows([]); setEdits(new Map()); setInserts([]); setDeletes(new Set()); void load() }}>重新加载</button>
          <button onClick={() => { setConflict(false); setConflictRows([]) }}>取消</button>
        </div>
      )}
      {readonly && !oldSchema && <div className="banner">此表只读。</div>}
      {saved && <div className="banner ok">{saved}</div>}

      <div className="raw-layout">
        <section className="raw-main">
          <div className="raw-toolbar">
            <select value={filterColumn} onChange={(event) => setFilterColumn(event.target.value)}><option value="">不过滤</option>{meta!.columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}</select>
            <select value={filterOp} onChange={(event) => setFilterOp(event.target.value)}>{['contains', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'is_null', 'not_null'].map((op) => <option key={op} value={op}>{op}</option>)}</select>
            <input placeholder="值" value={filterValue} onChange={(event) => setFilterValue(event.target.value)} />
            <button disabled={busy} onClick={() => { setOffset(0); setSelected(new Set()); setAppliedFilter(filterColumn && (filterValue !== '' || filterOp.endsWith('_null')) ? [{ column: filterColumn, op: filterOp, value: filterValue }] : []) }}>应用过滤</button>
            <span className="muted">{total === 0 ? 0 : offset + 1}–{Math.min(offset + PAGE, total)} / {total}</span>
            <button onClick={() => setOffset(Math.max(0, offset - PAGE))} disabled={busy || offset === 0}>上一页</button>
            <button onClick={() => setOffset(offset + PAGE)} disabled={busy || offset + PAGE >= total}>下一页</button>
          </div>
          <div className="raw-grid-wrap">
            <table className="raw-grid">
              <thead><tr><th><input type="checkbox" checked={display.length > 0 && display.every((item) => item.isNew || selected.has(item.key))} onChange={(event) => setSelected(event.target.checked ? new Set(display.filter((item) => !item.isNew).map((item) => item.key)) : new Set())} /></th><th>#</th><th>操作</th>{meta!.columns.map((column) => <th key={column.name} className={column.primaryKey ? 'pk' : ''}>{column.name}<small>{column.type}</small></th>)}</tr></thead>
              <tbody>
                {display.map(({ row, key, isNew, index }, rowIndex) => (
                  <tr key={key} className={isNew ? 'new' : ''}>
                    <td><input type="checkbox" checked={selected.has(key)} disabled={isNew} onChange={(event) => { setSelected((previous) => { const next = new Set(previous); if (event.target.checked) next.add(key); else next.delete(key); return next }) }} /></td>
                    <td className="num">{rowIndex + 1}</td>
                    <td><button className="row-del" disabled={busy || readonly} onClick={() => {
                      if (isNew) setInserts((previous) => previous.filter((_, itemIndex) => itemIndex !== index))
                      else { void removeRow(row) }
                    }}>删除</button></td>
                    {meta!.columns.map((column) => (
                      <td key={column.name} data-column={column.name} className={isReadonly(column, isNew) || readonly ? 'readonly' : ''}>
                        <Cell
                          column={column}
                          value={row[column.name]}
                          readonly={readonly || isReadonly(column, isNew)}
                          disabled={busy}
                          onChange={(value) => isNew
                            ? setInserts((previous) => previous.map((item, itemIndex) => itemIndex === index ? { ...item, [column.name]: value } : item))
                            : setCell(row, column, value)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      {bulkAsk && (
        <div className="raw-modal" role="dialog" aria-modal="true">
          <div className="raw-modal-card">
            <h3>批量删除行</h3>
            <p>确定删除选中的 {bulkAsk.count} 行？</p>
            <p className="muted">将一并删除 {bulkAsk.cascade} 行关联数据；可空引用会被置空，软引用 {bulkAsk.soft} 行会被重置。</p>
            <div className="raw-modal-actions">
              <button onClick={() => setBulkAsk(null)}>取消</button>
              <button className="danger" onClick={() => void confirmBulk()}>删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Cell({ column, value, readonly, disabled, onChange }: { column: Column; value: unknown; readonly: boolean; disabled: boolean; onChange: (value: unknown) => void }) {
  if (readonly) return <span className="cell-text" title={cellText(value)}>{cellText(value)}</span>
  if (column.enum?.length) return <select disabled={disabled} value={value == null ? '' : String(value)} onChange={(event) => {
    const raw = event.target.value
    onChange(raw === '' ? null : column.enum!.find((item) => String(item) === raw))
  }}><option value="">∅</option>{column.enum.map((item) => <option key={item} value={String(item)}>{item}</option>)}</select>
  const numeric = /INT|REAL|NUM/i.test(column.type)
  return <input disabled={disabled} step={column.type.includes('INT') ? 1 : 'any'} type={numeric ? 'number' : 'text'} value={value == null ? '' : String(value)} onChange={(event) => { const raw = event.target.value; onChange(raw === '' ? null : numeric ? Number(raw) : raw) }} />
}
