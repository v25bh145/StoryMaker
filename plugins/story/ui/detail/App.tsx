import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { nodeLabel } from '../copy'
import { GraphApp } from '../graph/App'
import type { GraphPayload } from '../graph/model'
import './detail.css'

interface DetailState {
  dbPath?: string
  type?: string
  id?: number | null
  draft?: boolean
  initial?: Record<string, unknown>
}

interface Column {
  name: string
  type: string
  notNull?: boolean
  default?: unknown
  primaryKey?: boolean
  readonly?: boolean
  enum?: Array<string | number>
  foreignKey?: { table: string; column: string; onDelete?: string }
}

interface TableMeta {
  name: string
  primaryKey: string[]
  readonly: boolean
  columns: Column[]
}

interface SchemaPayload {
  schemaVersion?: number
  currentSchemaVersion?: number
  tables: TableMeta[]
  nodeTypes: Record<string, { table: string; labelField?: string }>
}

interface RecordPayload {
  node: Record<string, unknown>
  fields: Record<string, unknown>
  related: Record<string, Array<Record<string, unknown>>>
  meta: { type: string; table: string; label: string }
}

const FIELD_LABELS: Record<string, string> = {
  kind: '类型', name: '名称', description: '描述', importance: '重要度', original: '原创',
  from_entity_id: '起点实体', to_entity_id: '终点实体', label: '标签', directed: '有向', strength: '强度',
  target_entity_id: '目标实体', from: '起点', alias: '称谓', type: '类型',
  title: '标题', summary: '摘要', function_tag: '功能', goal: '目标', obstacle: '阻碍', outcome: '结果',
  value_from: '起始价值', value_to: '终了价值', emotion: '情绪', tension: '张力', timeline_id: '时间线',
  location_entity_id: '地点', pov_entity_id: '视角', story_time_text: '故事时间', story_time_order: '时间顺序',
  ordinal: '序号', statement: '陈述', truth: '真相', about_entity_id: '关于实体',
  reader_reveal_beat_id: '读者揭示拍', subject: '主题', premise: '前提', motif: '母题', slugline: '场标题',
  episode_id: '章节', draft_id: '草稿', location: '地点', time_of_day: '时段', int_ext: '内外景',
  bgm: '配乐', word_count: '字数', duration_sec: '时长（秒）', parent_draft_id: '父草稿', form: '形式',
  no: '章节号', target_form: '目标形式', language: '语言', created_at: '创建时间', updated_at: '修改时间',
}

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function isLongField(name: string): boolean {
  return /description|summary|backstory|statement|premise|motif|limits|exceptions|enforcement|rules|geography|atmosphere|voice|appearance/i.test(name)
}

function initialValue(column: Column): unknown {
  const numeric = column.type.toUpperCase().includes('INT') || column.type.toUpperCase().includes('REAL')
  if (column.default !== null && column.default !== undefined) {
    const raw = String(column.default)
    const sqlString = raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw
    return numeric ? Number(sqlString) : sqlString
  }
  if (column.enum?.length) return column.enum[0]
  return null
}

export function DetailApp(): React.ReactElement {
  const [state, setState] = useState<DetailState>({})
  const [tab, setTab] = useState<'fields' | 'graph'>('fields')
  const [record, setRecord] = useState<RecordPayload | null>(null)
  const [schema, setSchema] = useState<SchemaPayload | null>(null)
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [original, setOriginal] = useState<Record<string, unknown>>({})
  const [related, setRelated] = useState<Record<string, Array<Record<string, unknown>>>>({})
  const [relatedOriginal, setRelatedOriginal] = useState<Record<string, Array<Record<string, unknown>>>>({})
  const [relatedDeleted, setRelatedDeleted] = useState<Set<string>>(() => new Set())
  const [options, setOptions] = useState<Record<string, Array<{ value: unknown; label: string }>>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState('')
  const [conflict, setConflict] = useState(false)
  const [jobBusy, setJobBusy] = useState(false)
  const dirtyRef = useRef(false)
  const stateRef = useRef<DetailState>({})

  const table = useMemo(() => {
    if (!schema || !state.type) return null
    const name = schema.nodeTypes[state.type]?.table
    return schema.tables.find((item) => item.name === name) ?? null
  }, [schema, state.type])

  const oldSchema = (schema?.schemaVersion ?? 24) < (schema?.currentSchemaVersion ?? 24)

  const editableColumns = useMemo(
    () => (table?.columns ?? []).filter((column) => !column.primaryKey && !column.readonly && !['created_at', 'updated_at'].includes(column.name)),
    [table],
  )

  const dirty = useMemo(() => {
    if (!table) return false
    if (JSON.stringify(related) !== JSON.stringify(relatedOriginal) || relatedDeleted.size > 0) return true
    return editableColumns.some((column) => JSON.stringify(values[column.name] ?? null) !== JSON.stringify(original[column.name] ?? null))
  }, [editableColumns, original, related, relatedDeleted, relatedOriginal, values, table])

  useEffect(() => {
    dirtyRef.current = dirty
    sdk.setContext({ 'focus.dirty': dirty })
  }, [dirty])

  const loadSchema = useCallback(async (path: string) => {
    const payload = await call<SchemaPayload>('story.schema', { path }, 20_000)
    setSchema(payload)
    return payload
  }, [])

  const load = useCallback(async (next: DetailState) => {
    if (!next.dbPath || !next.type) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      await call('story.service.ensure', {}, 20_000)
      const schemaPayload = await loadSchema(next.dbPath)
      try {
        const jobs = await call<{ jobs: Array<{ state: string; dbPath: string }> }>('story.jobs.list', undefined, 10_000)
        setJobBusy((jobs.jobs ?? []).some((job) => (job.state === 'queued' || job.state === 'running') && job.dbPath === next.dbPath))
      } catch { setJobBusy(false) }
      if (next.draft) {
        const name = schemaPayload.nodeTypes[next.type]?.table
        const meta = schemaPayload.tables.find((item) => item.name === name)
        const blank = Object.fromEntries((meta?.columns ?? []).filter((column) => !column.primaryKey && !column.readonly && !['created_at', 'updated_at'].includes(column.name)).map((column) => [column.name, initialValue(column)]))
        setValues({ ...blank, ...(next.initial ?? {}) })
        setOriginal({})
        return
      }
      if (next.id == null) return
      const payload = await call<RecordPayload>('story.record', { path: next.dbPath, type: next.type, id: next.id }, 20_000)
      setRecord(payload)
      setValues(payload.fields)
      setOriginal(payload.fields)
      setRelated(JSON.parse(JSON.stringify(payload.related || {})))
      setRelatedOriginal(JSON.parse(JSON.stringify(payload.related || {})))
      setRelatedDeleted(new Set())
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setLoading(false)
    }
  }, [loadSchema])

  useEffect(() => {
    let disposed = false
    void sdk.whenReady.then((init) => {
      if (disposed) return
      const next = (init.state ?? {}) as DetailState
      stateRef.current = next
      setState(next)
      void load(next)
    })
    const offEvent = sdk.onEvent('story.dbChanged', (payload) => {
      const changed = payload as { dbPath?: string } | null
      const current = stateRef.current
      if (changed?.dbPath === current.dbPath && !dirtyRef.current) void load(current)
    })
    return () => {
      disposed = true
      offEvent()
    }
  }, [load])

  // 外键下拉：按表懒加载一次。
  useEffect(() => {
    if (!state.dbPath || !editableColumns.length) return
    let cancelled = false
    const tables = [...new Set(editableColumns.filter((column) => column.foreignKey).map((column) => column.foreignKey!.table))]
    for (const name of tables) {
      if (options[name]) continue
      void call<{ rows: Array<Record<string, unknown>> }>('story.rows', { path: state.dbPath, table: name, limit: 500, order: 'id', dir: 'asc' }, 20_000)
        .then((payload) => {
          if (cancelled) return
          const labelField = schema?.nodeTypes && Object.values(schema.nodeTypes).find((item) => item.table === name)?.labelField
          setOptions((previous) => ({
            ...previous,
            [name]: payload.rows.map((row) => ({
              value: row.id,
              label: String((labelField && row[labelField]) || row.name || row.title || row.label || row.statement || row.subject || `#${row.id}`),
            })),
          }))
        })
        .catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [editableColumns, options, schema, state.dbPath])

  const save = useCallback(async (): Promise<boolean> => {
    if (!state.dbPath || !state.type || !table) return false
    if (!dirty && !state.draft) return true
    setSaving(true)
    setError('')
    try {
      if (state.draft) {
        const result = await call<{ node?: { id?: number }; label?: string }>('story.createRecord', { path: state.dbPath, type: state.type, fields: values }, 30_000)
        const id = result.node?.id
        setSavedAt(new Date().toLocaleTimeString())
        sdk.setContext({ 'focus.dirty': false })
        if (id != null) {
          setOriginal(values)
          setState((previous) => ({ ...previous, draft: false, id }))
          stateRef.current = { ...stateRef.current, draft: false, id }
          void sdk.request("main", "window.retarget", { dedupeKey: `story-detail:${state.dbPath}:${state.type}:${id}` }, { timeoutMs: 4000 }).catch(() => undefined)
          void load({ dbPath: state.dbPath, type: state.type, id })
        }
        return true
      }
      const id = state.id
      if (id == null) return false
      const changed = Object.fromEntries(editableColumns.filter((column) => JSON.stringify(values[column.name] ?? null) !== JSON.stringify(original[column.name] ?? null)).map((column) => [column.name, values[column.name] ?? null]))
      const base = Object.fromEntries(Object.keys(changed).map((name) => [name, original[name] ?? null]))
      await call('story.saveRecord', { path: state.dbPath, type: state.type, id, fields: changed, base }, 30_000)
      setOriginal((previous) => ({ ...previous, ...changed }))
      setSavedAt(new Date().toLocaleTimeString())
      setConflict(false)
      return true
    } catch (cause) {
      if (codeOf(cause) === 'E_STALE') setConflict(true)
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
      return false
    } finally {
      setSaving(false)
    }
  }, [editableColumns, original, state, table, values, dirty])


  const overwrite = useCallback(async () => {
    if (!state.dbPath || !state.type || state.id == null || !table) return
    try {
      const latest = await call<RecordPayload>('story.record', { path: state.dbPath, type: state.type, id: state.id }, 20_000)
      const fields = Object.fromEntries(editableColumns.map((column) => [column.name, values[column.name] ?? null]))
      const base = Object.fromEntries(editableColumns.map((column) => [column.name, latest.fields[column.name] ?? null]))
      let pruneOldProfile = false
      if (state.type === 'entity' && values.kind && original.kind && values.kind !== original.kind) {
        const choice = await sdk.confirm({ title: '修改实体类型', message: `把类型从 ${String(original.kind)} 改为 ${String(values.kind)}？`, detail: '新类型档案会自动创建；旧类型档案会在保存后删除。取消则回退整个类型修改。', buttons: ['取消', '继续'], cancelId: 0, defaultId: 0 })
        if (choice !== 1) {
          setValues((previous) => ({ ...previous, kind: original.kind }))
          return false
        }
        pruneOldProfile = true
      }
      const relatedPayload = [
        ...Object.entries(related).map(([table, rows]) => ({ table, op: 'upsert', rows })),
        ...[...relatedDeleted].map((item) => { const [table, pk] = item.split('|'); return { table, op: 'delete', pk } }),
      ]
      await call('story.saveRecord', { path: state.dbPath, type: state.type, id: state.id, fields, base, ...(pruneOldProfile ? { pruneOldProfile: true } : {}), ...(relatedPayload.length ? { related: relatedPayload } : {}) }, 30_000)
      setOriginal(latest.fields)
      setConflict(false)
      setError('')
      setSavedAt(new Date().toLocaleTimeString())
      void sdk.setContext({ 'focus.dirty': false })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
      if (codeOf(cause) === 'E_JOB_BUSY') setJobBusy(true)
    }
  }, [editableColumns, state, table, values])

  useEffect(() => {
    const offSave = sdk.onRequest('window.save', async (payload) => {
      if ((payload as { dryRun?: boolean } | null)?.dryRun === true) return { supported: true }
      const ok = await save()
      if (!ok) throw new Error('保存失败')
      return { saved: true }
    })
    const offClose = sdk.onBeforeClose(async () => {
      if (!dirtyRef.current) return true
      const choice = await sdk.confirm({
        title: '未保存的修改',
        message: `${nodeLabel(state.type)}有未保存的修改。`,
        detail: '关闭前是否保存？',
        buttons: ['取消', '不保存关闭', '保存并关闭'],
        cancelId: 0,
        defaultId: 2,
      })
      if (choice === 0) return false
      if (choice === 2) return save()
      return true
    })
    return () => { offSave(); offClose() }
  }, [save, state.type])

  const label = record?.meta?.label || text(values.name || values.title || values.statement || values.subject || values.alias || values.id)

  const relatedMeta = (name: string) => schema?.tables.find((item) => item.name === name)
  const updateRelated = (table: string, index: number, column: string, value: unknown) => {
    setRelated((previous) => ({
      ...previous,
      [table]: (previous[table] ?? []).map((row, rowIndex) => rowIndex === index ? { ...row, [column]: value } : row),
    }))
  }
  const deleteRelated = (table: string, row: Record<string, unknown>) => {
    const meta = relatedMeta(table)
    if (!meta) return
    const key = `${table}|${meta.primaryKey.map((name) => String(row[name] ?? '')).join(',')}`
    setRelated((previous) => ({ ...previous, [table]: (previous[table] ?? []).filter((item) => item !== row) }))
    setRelatedDeleted((previous) => new Set(previous).add(key))
  }

  const filename = state.dbPath?.split(/[\\/]/).pop() || '故事详情'
  useEffect(() => {
    document.title = filename
    sdk.setTitle(dirty ? `${filename} •` : filename)
  }, [filename, dirty])
  const center = state.type && state.id != null && !state.draft ? `${state.type}:${state.id}` : null

  const relatedEntries = Object.entries(related)
  const status = saving ? '保存中…' : dirty ? '未保存' : savedAt ? `已保存 ${savedAt}` : '已保存'

  return (
    <div className="detail-app">
      <header className="detail-top">
        <div>
          <p className="detail-file" title={state.dbPath}>{filename}</p>
          <h1>{dirty && <span className="dirty-dot" title="未保存" />}{state.draft ? `新建${nodeLabel(state.type)}` : label || '读取中…'}</h1>
          <p className="detail-path">{center ? nodeLabel(state.type) : state.dbPath}</p>
        </div>
        <div className="detail-actions">
          <button disabled={!center} onClick={() => void call('story.openGraph', { path: state.dbPath, focus: { type: state.type, id: state.id } }).catch((cause) => setError(messageOf(cause)))}>在全图中查看</button>
          <button className="primary" onClick={() => void save()} disabled={saving || oldSchema || jobBusy || (!dirty && !state.draft)}>保存</button>
        </div>
      </header>

      {error && <div className="banner error">{error}{conflict && <><button onClick={() => { setConflict(false); void load(state) }}>重新加载</button><button onClick={() => void overwrite()}>覆盖我的修改</button></>}</div>}
      {jobBusy && <div className="banner warn">这个库上有后台作业正在写入，保存已暂时禁用；作业结束后刷新即可。</div>}
      {oldSchema && <div className="banner warn">请在故事设置中升级此数据库后编辑。</div>}

      {center && <nav className="detail-tabs" aria-label="节点详情">
        <button aria-current={tab === 'fields' ? 'page' : undefined} onClick={() => setTab('fields')}>记录</button>
        <button aria-current={tab === 'graph' ? 'page' : undefined} onClick={() => setTab('graph')}>关联图谱</button>
      </nav>}
      {tab === 'graph' && center && state.dbPath && <DetailGraph dbPath={state.dbPath} center={center} />}
      <main className="detail-body" hidden={tab !== 'fields'}>
        {loading ? <p className="muted">正在读取…</p> : (
          <>
            <section className="detail-card">
              <h2>基本信息</h2>
              <div className="field-grid">
                {editableColumns.map((column) => (
                  <Field
                    key={column.name}
                    column={column}
                    value={values[column.name]}
                    options={column.foreignKey ? options[column.foreignKey.table] : undefined}
                    dbPath={state.dbPath ?? ''}
                    onChange={(value) => setValues((previous) => ({ ...previous, [column.name]: value }))}
                  />
                ))}
              </div>
            </section>

            {relatedEntries.length > 0 && (
              <section className="detail-card">
                <h2>关联</h2>
                {relatedEntries.map(([name, rows]) => (
                  <div className="related-block" key={name}>
                    <h3>{name} <small>{rows.length}</small></h3>
                    {rows.length === 0 ? <p className="muted">没有关联行</p> : (
                      <div className="related-table">
                        {rows.slice(0, 20).map((row, index) => {
                          const meta = relatedMeta(name)
                          const columns = (meta?.columns ?? []).filter((column) => !column.primaryKey && !column.readonly && column.name !== 'created_at')
                          return (
                            <div className="related-row" key={`${name}:${index}`}>
                              {columns.slice(0, 6).map((column) => (
                                <label key={column.name} title={column.name}>
                                  <span>{FIELD_LABELS[column.name] || column.name}</span>
                                  {column.enum ? (
                                    <select value={String(row[column.name] ?? '')} onChange={(event) => updateRelated(name, index, column.name, column.enum?.find((option) => String(option) === event.target.value) ?? null)}>
                                      <option value="">—</option>
                                      {column.enum.map((option) => <option key={option} value={option}>{option}</option>)}
                                    </select>
                                  ) : (
                                    <input value={text(row[column.name])} onChange={(event) => updateRelated(name, index, column.name, event.target.value)} />
                                  )}
                                </label>
                              ))}
                              <button className="link danger" onClick={() => deleteRelated(name, row)}>删除</button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </main>

      <footer className="detail-foot">
        <span className={dirty ? 'dirty' : ''}>{status}</span>

      </footer>
    </div>
  )
}

function DetailGraph({ dbPath, center }: { dbPath: string; center: string }) {
  const [data, setData] = useState<GraphPayload | null>(null)
  const [error, setError] = useState('')
  const request = useRef(0)
  const load = useCallback(() => {
    const sequence = ++request.current
    setError('')
    void call<GraphPayload>('story.graph', { path: dbPath }, 60_000)
      .then((payload) => { if (sequence === request.current) setData(payload) })
      .catch((cause) => { if (sequence === request.current) setError(messageOf(cause)) })
  }, [dbPath])
  useEffect(() => {
    load()
    const off = sdk.onEvent('story.dbChanged', (payload) => {
      if ((payload as { dbPath?: string })?.dbPath === dbPath) load()
    })
    return () => { request.current += 1; off() }
  }, [dbPath, load])
  return <section className="detail-graph">
    {error && <div className="banner error">{error}<button onClick={load}>重试</button></div>}
    {!error && !data && <p className="page-loading">正在读取关联图谱…</p>}
    {data && <GraphApp dbPath={dbPath} data={data} center={center} onChange={load} />}
  </section>
}

const NODE_BY_TABLE: Record<string, string> = {
  T1_2_entity: 'entity', T1_7_relation: 'relation', T1_3_alias: 'alias', T1_1_timeline: 'timeline',
  T1_8_world_rule: 'world_rule', T1_9_plotline: 'plotline', T1_10_theme: 'theme', T2_1_beat: 'beat',
  T2_4_foreshadow: 'foreshadow', T2_7_state_change: 'state_change', T2_5_fact: 'fact', T2_6_knowledge: 'knowledge', T3_5_draft: 'draft',
  T3_1_episode: 'episode', T3_2_scene: 'scene', T3_4_shot: 'shot',
}

function Field({
  column,
  value,
  options,
  dbPath,
  onChange,
}: {
  column: Column
  value: unknown
  options?: Array<{ value: unknown; label: string }>
  dbPath: string
  onChange: (value: unknown) => void
}) {
  const label = FIELD_LABELS[column.name] ?? column.name
  const common = { id: `field-${column.name}`, value: value == null ? '' : String(value) }
  if (column.foreignKey) {
    return (
      <label className="field" data-field={column.name}>
        <span>{label}{column.notNull && <b>*</b>}</span>
        <span className="field-ref">
          <select value={value == null ? '' : String(value)} onChange={(event) => onChange(event.target.value === '' ? null : Number(event.target.value))}>
            <option value="">（空）</option>
            {(options ?? []).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
          </select>
          {value != null && column.foreignKey && NODE_BY_TABLE[column.foreignKey.table] && (() => {
            const type = NODE_BY_TABLE[column.foreignKey!.table]
            const id = Number(value)
            const label = (options ?? []).find((option) => Number(option.value) === id)?.label ?? String(value)
            return (
              <>
                <button type="button" className="ref-link" title="打开详情" onClick={() => void sdk.request('plugin:story', 'story.openDetail', { path: dbPath, type, id }).catch(() => undefined)}>详情</button>
                <button type="button" className="ref-link" title="在图谱中查看" onClick={() => void sdk.request('plugin:story', 'story.openGraph', { path: dbPath, focus: { type, id } }).catch(() => undefined)}>图谱</button>
                <button type="button" className="ref-link" title="聚焦该节点" onClick={() => void sdk.request('plugin:story', 'story.openGraph', { path: dbPath, focus: { type, id } }).catch(() => undefined)}>聚焦</button>
                <button type="button" className="ref-link" title="复制名称和 ID" onClick={() => void navigator.clipboard.writeText(`${label} (${type}:${id})`).catch(() => undefined)}>复制</button>
                <button type="button" className="ref-link" title="清除引用" onClick={() => onChange(null)}>清除</button>
              </>
            )
          })()}
        </span>
      </label>
    )
  }
  if (column.enum?.length) {
    return (
      <label className="field" data-field={column.name}>
        <span>{label}{column.notNull && <b>*</b>}</span>
        <select {...common} onChange={(event) => onChange(column.enum?.find((option) => String(option) === event.target.value) ?? null)}>
          {!column.notNull && <option value="">（空）</option>}
          {column.enum.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
    )
  }
  if (column.type.toUpperCase() === 'INTEGER' && (column.name === 'original' || column.name === 'truth' || column.name === 'directed')) {
    return (
      <label className="field" data-field={column.name}>
        <span>{label}</span>
        <select value={value == null ? '' : String(value)} onChange={(event) => onChange(event.target.value === '' ? null : Number(event.target.value))}>
          <option value="">（空）</option>
          <option value="1">是</option>
          <option value="0">否</option>
        </select>
      </label>
    )
  }
  if (isLongField(column.name)) {
    return (
      <label className="field wide" data-field={column.name}>
        <span>{label}{column.notNull && <b>*</b>}</span>
        <textarea rows={4} value={value == null ? '' : String(value)} onChange={(event) => onChange(event.target.value)} />
      </label>
    )
  }
  const numeric = column.type.toUpperCase().includes('INT') || column.type.toUpperCase().includes('REAL')
  return (
    <label className="field" data-field={column.name}>
      <span>{label}{column.notNull && <b>*</b>}</span>
      <input
        type={numeric ? 'number' : 'text'}
        value={value == null ? '' : String(value)}
        onChange={(event) => {
          const raw = event.target.value
          if (raw === '') onChange(null)
          else onChange(numeric ? Number(raw) : raw)
        }}
      />
    </label>
  )
}
