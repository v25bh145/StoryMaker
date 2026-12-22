import { AnnotatedField, AnnotationDetailHeading, AnnotationToggle, AnnotationItems, AnnotationProvider, useAnnotations } from '../Annotations'
import { useStoryLocale } from '../locale'
import type { JSONContent } from '@tiptap/core'
import type { WindowGroupInfo } from '@storymaker/manifest'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { useDeleteRecord } from '../DeleteRecord'
import { englishFieldLabel, englishNodeLabel, FIELD_LABELS, NODE_BY_TABLE, nodeLabel } from '../copy'
import { chapterName, type Library, type Workspace } from '../writing/model'
import type { Source } from '../writing/Backlinks'
import { GraphApp } from '../graph/App'
import type { GraphPayload } from '../graph/model'
import { RelatedPanel, relatedChanges, relatedDrafts, type Column, type TableMeta, type RelatedDrafts } from './Related'
import { BeatSummary } from './Summary'
import { SummaryInput, type SummaryReference } from './SummaryInput'
import './detail.css'

export interface DetailState {
  dbPath?: string
  type?: string
  id?: number | null
  draft?: boolean
  initial?: Record<string, unknown>
  position?: { beforeId?: number; afterId?: number }
  track?: { episodeId: number; start: number; end: number }
  sceneLink?: number
}

interface DetailDraft {
  values: Record<string, unknown>
  related: RelatedDrafts
  references: SummaryReference[]
  document?: JSONContent
  beatPosition?: string
}

const draftScope = ({ dbPath, type, id, draft }: DetailState, tab = 'fields') =>
  JSON.stringify(['detail', dbPath, type, id, !!draft, tab])

function isTextField(column: Column): boolean {
  return !column.foreignKey && !column.enum?.length && !/INT|REAL|NUM/i.test(column.type)
}

function replayFields(current: Record<string, unknown>, next: Record<string, unknown>, previous: Record<string, unknown>) {
  const fields = { ...current }
  for (const key of new Set([...Object.keys(next), ...Object.keys(previous)])) {
    if (Object.is(next[key], previous[key]) || !Object.is(current[key], previous[key])) continue
    if (key in next) fields[key] = next[key]
    else delete fields[key]
  }
  return fields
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
  neighbors?: { previous: number | null; next: number | null }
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

export function DetailApp({ embedded, onEmbeddedDirty, onEmbeddedSaved, onEmbeddedSave, onEmbeddedDeleted }: {
  embedded?: DetailState
  onEmbeddedDirty?: (dirty: boolean) => void
  onEmbeddedSaved?: (id: number) => void
  onEmbeddedDeleted?: () => void
  onEmbeddedSave?: (save: (() => Promise<boolean>) | null) => void
} = {}): React.ReactElement {
  const t = useStoryLocale()
  const [state, setState] = useState<DetailState>(embedded ?? {})
  const [notesShown, setNotesShown] = useState(false)
  const [tab, setTab] = useState<'fields' | 'related' | 'graph'>('fields')
  const [record, setRecord] = useState<RecordPayload | null>(null)
  const [schema, setSchema] = useState<SchemaPayload | null>(null)
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [original, setOriginal] = useState<Record<string, unknown>>({})
  const [related, setRelated] = useState<RelatedDrafts>({})
  const [options, setOptions] = useState<Record<string, Array<{ value: unknown; label: string }>>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [navigating, setNavigating] = useState(false)
  const [savedAt, setSavedAt] = useState('')
  const [conflict, setConflict] = useState(false)
  const [jobBusy, setJobBusy] = useState(false)
  const [nodes, setNodes] = useState<GraphPayload['nodes']>([])
  const [summaryReferences, setSummaryReferences] = useState<SummaryReference[]>([])
  const [summaryDocument, setSummaryDocument] = useState<JSONContent>()
  const [beatPosition, setBeatPosition] = useState<string>()
  const dirtyRef = useRef(false)
  const stateRef = useRef<DetailState>(embedded ?? {})

  const scope = draftScope(state, tab)
  const draftRef = useRef<DetailDraft>({ values, related, references: summaryReferences })
  draftRef.current = { values, related, references: summaryReferences, document: summaryDocument, beatPosition }
  const applyDraft = useCallback((draft: DetailDraft) => {
    draftRef.current = draft
    setValues(draft.values)
    setRelated(draft.related)
    setSummaryReferences(draft.references)
    setSummaryDocument(draft.document)
    setBeatPosition(draft.beatPosition)
  }, [])
  const editDraft = (label: string, patch: Partial<DetailDraft>, group?: string) => {
    const before = draftRef.current
    const after = { ...before, ...patch }
    if (JSON.stringify(before) === JSON.stringify(after)) return
    if (group) sdk.recordHistory(label, scope, before, after, group)
    applyDraft(after)
  }
  useEffect(() => {
    if (loading || saving || navigating || (tab !== 'fields' && tab !== 'related')) return
    return sdk.onHistoryApply<DetailDraft>(scope, (value, previous) => {
      const current = draftRef.current
      const next = { ...current }
      if (tab === 'fields') {
        next.values = replayFields(current.values, value.values, previous.values)
        if (value.values.summary !== previous.values.summary
          && current.values.summary === previous.values.summary) {
          next.references = value.references
          next.document = value.document
        }
      } else {
        next.related = Object.fromEntries(Object.entries(current.related).map(([table, rows]) => [
          table, rows.map((row) => {
            const target = value.related[table]?.find((item) => item.key === row.key)
            const prior = previous.related[table]?.find((item) => item.key === row.key)
            return target && prior && !row.removed
              ? { ...row, fields: replayFields(row.fields, target.fields, prior.fields) } : row
          }),
        ]))
      }
      applyDraft(next)
      return next
    })
  }, [scope, tab, loading, saving, navigating, applyDraft])

  const table = useMemo(() => {
    if (!schema || !state.type) return null
    const name = schema.nodeTypes[state.type]?.table
    return schema.tables.find((item) => item.name === name) ?? null
  }, [schema, state.type])

  const oldSchema = (schema?.schemaVersion ?? 26) < (schema?.currentSchemaVersion ?? 26)

  const editableColumns = useMemo(
    () => (table?.columns ?? [])
      .filter((column) => !column.primaryKey && !column.readonly && !['created_at', 'updated_at'].includes(column.name))
      .map(referenceColumn),
    [table],
  )

  const relations = useMemo(() => relatedChanges(related, schema?.tables ?? []), [related, schema])
  const dirty = Boolean(table && (relations.length || beatPosition !== undefined
    || editableColumns.some((column) => values[column.name] !== original[column.name])))

  useEffect(() => {
    dirtyRef.current = dirty
    if (embedded) onEmbeddedDirty?.(dirty && !loading)
    else sdk.setContext({ 'focus.dirty': dirty })
  }, [dirty, embedded, loading, onEmbeddedDirty])

  const loadSchema = useCallback(async (path: string) => {
    const payload = await call<SchemaPayload>('story.schema', { path }, 20_000)
    setSchema(payload)
    return payload
  }, [])

  const load = useCallback(async (next: DetailState, recoverDraft = false) => {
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
        setJobBusy((jobs.jobs ?? []).some((job) => (job.state === 'queued' || job.state === 'running') && job.dbPath === next.dbPath && (job as { kind?: string }).kind !== 'beat_summary'))
      } catch { setJobBusy(false) }
      if (next.draft) {
        const name = schemaPayload.nodeTypes[next.type]?.table
        const meta = schemaPayload.tables.find((item) => item.name === name)
        const blank = Object.fromEntries((meta?.columns ?? []).filter((column) => !column.primaryKey && !column.readonly && !['created_at', 'updated_at'].includes(column.name)).map((column) => [column.name, initialValue(column)]))
        const initial = { ...blank, ...(next.initial ?? {}) }
        setOriginal(initial)
        const recovered = recoverDraft ? await sdk.readHistory<DetailDraft>(draftScope(next)) : null
        applyDraft(recovered ?? { values: initial, related: {}, references: [] })
        return
      }
      if (next.id == null) return
      const payload = await call<RecordPayload>('story.record', { path: next.dbPath, type: next.type, id: next.id }, 20_000)
      setRecord(payload)
      setOriginal(payload.fields)
      const recovered = recoverDraft ? await sdk.readHistory<DetailDraft>(draftScope(next)) : null
      applyDraft(recovered ?? { values: payload.fields, related: relatedDrafts(payload.related ?? {}), references: [] })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setLoading(false)
    }
  }, [applyDraft, loadSchema])

  useEffect(() => {
    let disposed = false
    if (embedded) void load(embedded, true)
    else void sdk.whenReady.then((init) => {
      if (disposed) return
      const saved = (init.state ?? {}) as DetailState
      const next = saved.type === 'draft' ? {...saved,type:'manuscript'} : saved
      stateRef.current = next
      setState(next)
      void load(next, true)
    })
    const offEvent = sdk.onEvent('story.dbChanged', (payload) => {
      const changed = payload as { dbPath?: string; types?: string[] } | null
      const current = stateRef.current
      if (changed?.dbPath === current.dbPath && !changed?.types?.includes('annotation') && !dirtyRef.current) void load(current)
    })
    return () => {
      disposed = true
      offEvent()
    }
  }, [embedded, load])

  useEffect(() => {
    if (state.type !== 'beat' || !state.dbPath) return
    let cancelled = false
    const refresh = () => void call<GraphPayload>('story.graph', { path: state.dbPath }, 30_000)
      .then((result) => { if (!cancelled) setNodes(result.nodes) })
      .catch(() => undefined)
    refresh()
    const off = sdk.onEvent('story.dbChanged', (payload) => {
      if ((payload as { dbPath?: string })?.dbPath === state.dbPath) refresh()
    })
    return () => { cancelled = true; off() }
  }, [state.dbPath, state.type])

  const relatedGroups = Object.keys(related).join(',')
  useEffect(() => {
    if (!state.dbPath || !schema) return
    const path = state.dbPath
    let cancelled = false
    const columns = [...editableColumns, ...(tab === 'related'
      ? schema.tables.filter((entry) => relatedGroups.split(',').includes(entry.name)).flatMap((entry) => entry.columns.map(referenceColumn))
      : [])]
    const tables = new Set(columns.flatMap((column) => column.foreignKey ? [column.foreignKey.table] : []))
    for (const name of tables) {
      const loadOptions = async () => {
        const nodeDef = Object.values(schema.nodeTypes).find((item) => item.table === name)
        const found: Array<{ value: unknown; label: string }> = []
        for (let offset = 0; !cancelled; offset += 500) {
          const batch = await call<{ rows: Array<Record<string, unknown>>; total: number }>('story.rows', { path, table: name, limit: 500, offset, order: 'id' }, 20_000)
          for (const row of batch.rows) {
            const label = name === schema.nodeTypes.state_change?.table
              ? `${row.old_value || '—'} → ${row.new_value || '—'}`
              : (nodeDef?.labelField && row[nodeDef.labelField]) || row.label || row.title || row.name || `编号 ${row.id}`
            found.push({ value: row.id, label: String(label) })
          }
          if (!batch.rows.length || offset + batch.rows.length >= batch.total) break
        }
        if (!cancelled) setOptions((previous) => ({ ...previous, [name]: found }))
      }
      void loadOptions().catch((cause) => { if (!cancelled) setError(messageOf(cause)) })
    }
    return () => { cancelled = true }
  }, [editableColumns, relatedGroups, schema, state.dbPath, tab])

  const acceptRecord = useCallback(async (id: number) => {
    const previous = stateRef.current
    sdk.clearHistoryDraft(draftScope(previous), true)
    sdk.clearHistoryDraft(draftScope(previous, 'related'), true)
    const next = { dbPath: previous.dbPath, type: previous.type, draft: false, id }
    if (!embedded && previous.draft && next.dbPath && next.type) {
      void sdk.request('main', 'window.retarget', { dedupeKey: `story-detail:${next.dbPath}:${next.type}:${id}` }, { timeoutMs: 4000 }).catch(() => undefined)
    }
    stateRef.current = next
    setState(next)
    setBeatPosition(undefined)
    setSummaryReferences([])
    if (!embedded) sdk.saveState(next)
    await load(next)
    onEmbeddedSaved?.(id)
    setSavedAt(new Date().toLocaleTimeString())
  }, [embedded, load, onEmbeddedSaved])

  const insertion = beatPosition ?? (state.position?.beforeId ? String(state.position.beforeId) : state.position?.afterId ? 'after' : '')
  const position = state.draft && state.type === 'beat'
    ? insertion === 'after' ? state.position
      : insertion && insertion !== 'end' ? { beforeId: Number(insertion) } : {}
    : state.position

  const save = useCallback(async (): Promise<boolean> => {
    if (!state.dbPath || !state.type || !table || saving || oldSchema || jobBusy) return false
    if (!dirty && !state.draft) return true
    setSaving(true)
    setError('')
    try {
      if (state.draft) {
        const fields = Object.fromEntries(Object.entries(values).filter(([, value]) => value != null))
        if (state.type === 'beat') delete fields.ordinal
        const related = state.sceneLink == null ? [] : [{ table: 'T3_3_scene_beat', row: { scene_id: state.sceneLink } }]
        const result = await call<{ node?: { id?: number }; label?: string }>('story.createRecord', {
          path: state.dbPath, type: state.type, fields, position, track: state.track, related,
        }, 30_000)
        const id = result.node?.id
        setSavedAt(new Date().toLocaleTimeString())
        if (!embedded) sdk.setContext({ 'focus.dirty': false })
        if (id != null) await acceptRecord(id)
        return true
      }
      const id = state.id
      if (id == null) return false
      const changed = Object.fromEntries(editableColumns.filter((column) => JSON.stringify(values[column.name] ?? null) !== JSON.stringify(original[column.name] ?? null)).map((column) => [column.name, values[column.name] ?? null]))
      const base = Object.fromEntries(Object.keys(changed).map((name) => [name, original[name] ?? null]))
      await call('story.saveRecord', { path: state.dbPath, type: state.type, id, fields: changed, base, related: relations }, 30_000)
      sdk.clearHistoryDraft(draftScope(state))
      sdk.clearHistoryDraft(draftScope(state, 'related'))
      await load(state)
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
  }, [editableColumns, original, state, table, values, dirty, relations, load, saving, oldSchema, jobBusy, acceptRecord, embedded, position])


  const overwrite = useCallback(async () => {
    if (!state.dbPath || !state.type || state.id == null || !table) return
    try {
      const latest = await call<RecordPayload>('story.record', { path: state.dbPath, type: state.type, id: state.id }, 20_000)
      const fields = Object.fromEntries(editableColumns.filter((column) => values[column.name] !== original[column.name]).map((column) => [column.name, values[column.name] ?? null]))
      const base = Object.fromEntries(Object.keys(fields).map((name) => [name, latest.fields[name] ?? null]))
      const changes = relatedChanges(related, schema?.tables ?? [], latest.related)
      await call('story.saveRecord', { path: state.dbPath, type: state.type, id: state.id, fields, base, related: changes }, 30_000)
      await load(state)
      setConflict(false)
      setError('')
      setSavedAt(new Date().toLocaleTimeString())
      if (!embedded) void sdk.setContext({ 'focus.dirty': false })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
      if (codeOf(cause) === 'E_JOB_BUSY') setJobBusy(true)
    }
  }, [editableColumns, state, table, values, load, original, related, schema, embedded])

  useEffect(() => {
    if (embedded) {
      onEmbeddedSave?.(save)
      return () => onEmbeddedSave?.(null)
    }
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
  }, [save, state.type, embedded, onEmbeddedSave])

  const visit = async (id: number | null | undefined) => {
    if (id == null || !state.dbPath || !state.type || navigating || saving || loading) return
    setNavigating(true)
    try {
      let discard = false
      if (dirtyRef.current) {
        const choice = await sdk.confirm({
          title: '未保存的修改', message: '切换记录前要保存当前修改吗？',
          buttons: ['取消', '放弃修改', '保存后切换'], cancelId: 0, defaultId: 2,
        })
        if (choice === 0 || (choice === 2 && !await save())) return
        discard = choice === 1
        if (discard) {
          sdk.clearHistoryDraft(draftScope(state), true)
          sdk.clearHistoryDraft(draftScope(state, 'related'), true)
        }
      }
      const dedupeKey = `story-detail:${state.dbPath}:${state.type}:${id}`
      const groups = await sdk.request<WindowGroupInfo[]>('main', 'window.query', { typeId: 'story-detail', dedupeKey })
      const existing = groups.flatMap((group) => group.tabs).find((entry) => entry.dedupeKey === dedupeKey)
      if (existing) {
        if (discard) await load(state)
        await sdk.request('main', 'window.focus', { id: existing.id })
        return
      }
      await sdk.request('main', 'window.retarget', { dedupeKey })
      const next = { dbPath: state.dbPath, type: state.type, id }
      stateRef.current = next
      sdk.saveState(next)
      setState(next)
      setRecord(null)
      setRelated({})
      setOriginal({})
      setValues({})
      setSavedAt('')
      setConflict(false)
      setSummaryReferences([])
      setBeatPosition(undefined)
      setTab('fields')
      await load(next)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setNavigating(false) }
  }

  const label = record?.meta?.label || text(values.name || values.title || values.statement || values.subject || values.alias || values.id)

  const typeLabel = t(nodeLabel(state.type), englishNodeLabel(state.type))
  const draftTitle = t(`新建${typeLabel}`, `New ${typeLabel}`)
  const filename = state.dbPath?.split(/[\\/]/).pop() || '故事详情'
  useEffect(() => {
    if (embedded) return
    document.title = filename
    const node = state.draft ? draftTitle : label || typeLabel
    sdk.setTitle(`${node} ${filename}${dirty ? ' •' : ''}`)
  }, [filename, dirty, label, state.draft, draftTitle, typeLabel, embedded])
  const annotationTarget = state.type && state.id != null && !state.draft && record ? { type: state.type, id: state.id } : undefined
  const center = state.type && state.id != null && !state.draft ? `${state.type}:${state.id}` : null

  const bodyReferences = useBodyReferences(tab === 'related' ? state.dbPath : undefined, center)
  const removal = useDeleteRecord(state.dbPath, () => {
    if (embedded) onEmbeddedDeleted?.()
    else void sdk.request('main', 'window.close', { id: sdk.windowId, force: true }).catch((cause) => setError(messageOf(cause)))
  }, setError)
  const summaryFields = Object.fromEntries(editableColumns
    .filter((column) => !['summary', 'ordinal'].includes(column.name)
      && (state.draft ? values[column.name] != null && (values[column.name] !== initialValue(column) || column.name in (state.initial ?? {})) : values[column.name] !== original[column.name]))
    .map((column) => [column.name, values[column.name]]))
  const summaryBase = state.draft ? undefined : Object.fromEntries(editableColumns
    .map(({ name }) => [name, original[name] ?? null]))
  const status = saving ? t('保存中…', 'Saving…') : loading ? t('正在读取…', 'Loading…') : dirty ? t('未保存', 'Unsaved') : savedAt ? t(`已保存 ${savedAt}`, `Saved ${savedAt}`) : state.draft ? t('待保存', 'Draft') : t('已保存', 'Saved')

  return (
    <AnnotationProvider dbPath={state.dbPath}><div className={`detail-app${embedded ? ' embedded-detail' : ''}`}>
      <header className="detail-top">
        <div>
          {!embedded && <p className="detail-file" title={state.dbPath}>{filename}</p>}
          <AnnotationDetailHeading key={center ?? 'draft'} target={annotationTarget}>{dirty && <span className="dirty-dot" title="未保存" />}{state.draft ? draftTitle : label || t('读取中…', 'Loading…')}</AnnotationDetailHeading>
          <p className="detail-path">{center ? typeLabel : state.dbPath}</p>
        </div>
        <div className="detail-actions">
          {!embedded && center && <div className="detail-neighbors" role="group" aria-label={t('遍历同类记录', 'Browse similar records')}>
            <button disabled={record?.neighbors?.previous == null || loading || navigating || saving}
              onClick={() => void visit(record?.neighbors?.previous)}>{t('上一个', 'Previous')}</button>
            <button disabled={record?.neighbors?.next == null || loading || navigating || saving}
              onClick={() => void visit(record?.neighbors?.next)}>{t('下一个', 'Next')}</button>
          </div>}
          {!state.draft && ['beat','scene','shot'].includes(state.type??'') && <button onClick={()=>void call('story.openGraph',{path:state.dbPath,focus:{type:state.type,id:state.id,writing:true}}).catch(e=>setError(messageOf(e)))}>跳转到正文</button>}
          {!embedded && <button disabled={!center} onClick={() => void call('story.openGraph', { path: state.dbPath, focus: { type: state.type, id: state.id } }).catch((cause) => setError(messageOf(cause)))}>{t('在全图中查看', 'View in Graph')}</button>}
          {state.draft && state.type === 'beat' && <button onClick={() => void call('story.openGraph', { path: state.dbPath, generation: true }).catch((cause) => setError(messageOf(cause)))}>{t('创作助手', 'Writing Assistant')}</button>}
          {annotationTarget && <AnnotationToggle targets={[annotationTarget]} shown={notesShown} onChange={setNotesShown} />}
          {!state.draft && state.type && state.id != null && <button className="danger" disabled={!record || loading || saving || jobBusy || oldSchema || removal.busy}
            onClick={() => void removal.open({ type: state.type!, id: state.id!, label })}>{t('删除…', 'Delete…')}</button>}
          <button className="primary" onClick={() => void save()} disabled={loading || !table || saving || oldSchema || jobBusy || (!dirty && !state.draft)}>{t('保存', 'Save')}</button>
        </div>
      </header>

      {removal.dialog}
      {error && <div className="banner error">{error}{conflict && <><button onClick={() => { setConflict(false); void load(state) }}>{t('重新加载', 'Reload')}</button><button onClick={() => void overwrite()}>{t('覆盖我的修改', 'Overwrite My Changes')}</button></>}</div>}
      {jobBusy && <div className="banner warn">{t('这个库上有后台作业正在写入，保存已暂时禁用；作业结束后刷新即可。', 'A background task is writing to this library. Refresh after it finishes to edit.')}</div>}
      {oldSchema && <div className="banner warn">{t('请在故事设置中升级此数据库后编辑。', 'Update this library in Story Settings before editing.')}</div>}

      {center && <nav className="detail-tabs" aria-label={t('节点详情', 'Record details')}>
        <button aria-current={tab === 'fields' ? 'page' : undefined} onClick={() => setTab('fields')}>{t('记录', 'Record')}</button>
        <button aria-current={tab === 'related' ? 'page' : undefined} onClick={() => setTab('related')}>{t('关联记录', 'Related Records')}</button>
        <button aria-current={tab === 'graph' ? 'page' : undefined} onClick={() => setTab('graph')}>{t('关联图谱', 'Related Graph')}</button>
      </nav>}
      {notesShown && annotationTarget && <DetailNotes target={annotationTarget} all={tab !== 'fields'} />}
      {tab === 'graph' && center && state.dbPath && <DetailGraph dbPath={state.dbPath} center={center} />}
      {table && state.id != null && <div className="detail-related-host" hidden={tab !== 'related'}>
        <RelatedPanel
        drafts={related} tables={schema?.tables ?? []} parent={table.name} parentId={state.id} disabled={loading || saving || oldSchema || jobBusy}
        change={(group, rows, field) => editDraft('编辑故事关联', { related: { ...draftRef.current.related, [group]: rows } },
          field && isTextField(field.column) ? JSON.stringify([group, field.key, field.column.name]) : undefined)}
        lookup={(column, value) => {
          const reference = referenceColumn(column)
          return reference.foreignKey ? options[reference.foreignKey.table]?.find((item) => item.value === value)?.label : undefined
        }}
        field={(column, value, onChange, key) => {
          const reference = referenceColumn(column)
          return <Field key={key} column={reference} value={value} onChange={onChange} dbPath={state.dbPath ?? ''} friendly
            options={reference.foreignKey ? options[reference.foreignKey.table] : undefined} />
        }}
        references={center && state.dbPath ? bodyReferences : undefined} />
      </div>}
      <main className="detail-body" hidden={tab !== 'fields'}>
        {loading ? <p className="muted">{t('正在读取…', 'Loading…')}</p> : (
          <>
            <section className="detail-card">
              <h2>{t('基本信息', 'Basic Information')}</h2>
              <div className="field-grid">
                {state.type === 'beat' && <AnnotatedField target={annotationTarget} field="ordinal" value={text(values.ordinal)} shown={notesShown}>
                  <label className="field"><span className="annotation-field-label">{state.draft ? '插入位置' : '顺序'}</span>
                  {state.draft ? <select aria-label={t('插入位置', 'Insert position')} value={insertion}
                    onChange={(event) => editDraft('调整拍顺序', { beatPosition: event.target.value })}>
                    <option value="">{t('请选择', 'Choose a position')}</option>
                    <option value="end">{t('放在末尾', 'At the end')}</option>
                    {state.position?.afterId && <option value="after">{t('在所选拍之后', 'After the selected beat')}</option>}
                    {nodes.filter((node) => node.type === 'beat').sort((a, b) => Number(a.attrs?.ordinal) - Number(b.attrs?.ordinal))
                      .map((node) => <option key={node.id} value={node.id.split(':')[1]}>在「{node.label}」之前</option>)}
                  </select> : <output>第 {text(values.ordinal)} 拍</output>}
                  </label>
                </AnnotatedField>}
                {editableColumns.filter((column) => state.type !== 'beat' || column.name !== 'ordinal').map((column) => (
                  <AnnotatedField key={`${center ?? 'draft'}:${column.name}`} target={annotationTarget} field={column.name}
                    value={text(values[column.name])} shown={notesShown} wide={!column.foreignKey && !column.enum?.length && isLongField(column.name)}>
                  {state.type === 'beat' && column.name === 'summary'
                    ? <SummaryInput key={`${state.dbPath}:${state.id ?? 'new'}`} label={t('摘要', 'Summary')} value={text(values.summary)} nodes={nodes}
                      placeholder={t('输入摘要，键入 / 引用故事节点或批注', 'Enter a summary. Type / to reference story records or annotations.')}
                      document={summaryDocument ?? null}
                      onChange={(summary, references, document) => editDraft('编辑摘要', {
                        values: { ...draftRef.current.values, summary }, references, document,
                      }, 'summary')} />
                    :
                  <Field
                    key={column.name}
                    column={column}
                    value={values[column.name]}
                    options={column.foreignKey ? options[column.foreignKey.table] : undefined}
                    dbPath={state.dbPath ?? ''}
                    onChange={(value) => editDraft(`编辑${FIELD_LABELS[column.name] ?? column.name}`, { values: { ...draftRef.current.values, [column.name]: value } }, isTextField(column) ? column.name : undefined)}
                  />}
                  </AnnotatedField>
                ))}
              </div>
            </section>

            {state.type === 'beat' && state.dbPath && <BeatSummary dbPath={state.dbPath} id={state.id}
              summary={text(values.summary)} fields={summaryFields} beforeFields={summaryBase} labels={FIELD_LABELS} nodes={nodes}
              references={summaryReferences}
              hasContext={['title', 'goal', 'obstacle', 'outcome', 'function_tag'].some((name) => text(values[name]).trim())}
              tables={schema?.tables ?? []} nodeTypes={schema?.nodeTypes ?? {}} position={position} atEnd={insertion === 'end'} track={state.track} sceneLink={state.sceneLink}
              disabled={oldSchema || jobBusy || saving || relations.length > 0} draftRelations={relations.length > 0} onApplied={(id) => void acceptRecord(id)} />}
          </>
        )}
      </main>

      <footer className="detail-foot">
        <span className={dirty ? 'dirty' : ''}>{status}</span>

      </footer>
    </div></AnnotationProvider>
  )
}

function DetailNotes({ target, all }: { target: { type: string; id: number }; all: boolean }) {
  const notes = useAnnotations()?.forNode(target).filter((note) => all || !note.field) ?? []
  return notes.length ? <div className="detail-card"><AnnotationItems notes={notes} /></div> : null
}

function useBodyReferences(dbPath: string | undefined, target: string | null) {
  const t = useStoryLocale()
  const [sources, setSources] = useState<Source[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    setSources(undefined)
    setError('')
    if (!dbPath || !target) return
    let request = 0
    const refresh = () => {
      const current = ++request
      void Promise.all([
        call<Library>('story.library', { path: dbPath }, 60_000),
        call<Workspace | null>('story.workspaceRead', { path: dbPath }),
      ]).then(([library, workspace]) => {
        if (current !== request) return
        setSources(library.episodes.flatMap((episode) =>
          (workspace?.work[episode.id]?.value.links ?? []).filter((link) => link.target === target)
            .map((link) => ({ episode: episode.id, title: chapterName(library, episode), link }))))
        setError('')
      }).catch((cause) => { if (current === request) setError(messageOf(cause)) })
    }
    refresh()
    const watch = (payload: unknown) => {
      if ((payload as { dbPath?: string })?.dbPath === dbPath) refresh()
    }
    const offLinks = sdk.onEvent('story.workspaceLinksChanged', watch)
    const offRecord = sdk.onEvent('story.dbChanged', watch)
    return () => { request++; offLinks(); offRecord() }
  }, [dbPath, target])
  return { count: sources?.length, content: <section className="detail-body-links">
    <h2>{t('正文引用', 'Manuscript References')} {sources?.length}</h2>
    {error && <p className="banner error" role="alert">{error}</p>}
    {!error && !sources && <p className="muted">{t('正在读取…', 'Loading…')}</p>}
    {sources?.length === 0 && <p className="muted">{t('暂无正文引用。', 'No manuscript references yet.')}</p>}
    {sources && sources.length > 0 && <ul>{sources.map(({ episode, title, link }) =>
      <li key={link.id}>
        <button type="button" onClick={() => void call('story.openGraph', {
          path: dbPath, bodyFocus: { episode, linkId: link.id },
        }).catch((cause) => setError(messageOf(cause)))}>{title}</button>
        <blockquote>{link.quote}</blockquote>
        {link.start < 0 && <small>{t('原文已变动，可打开章节查看。', 'The quoted text changed. Open the chapter to review it.')}</small>}
      </li>)}</ul>}
  </section> }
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

function referenceColumn(column: Column): Column {
  if (column.name !== 'reader_reveal_beat_id') return column
  return { ...column, foreignKey: { table: 'T2_1_beat', column: 'id' } }
}

function Field({
  column,
  value,
  options,
  dbPath,
  onChange,
  friendly = false,
}: {
  column: Column
  value: unknown
  options?: Array<{ value: unknown; label: string }>
  dbPath: string
  friendly?: boolean
  onChange: (value: unknown) => void
}) {
  const t = useStoryLocale()
  const label = t(FIELD_LABELS[column.name] ?? (friendly ? '补充信息' : column.name), englishFieldLabel(column.name))
  const common = { value: value == null ? '' : String(value) }
  if (column.foreignKey) {
    return (
      <label className="field" data-field={column.name}>
        <span className="annotation-field-label">{label}{column.notNull && <b>*</b>}</span>
        <span className="field-ref">
          <ReferenceSelect label={label} value={value}
            options={column.name === 'reader_reveal_beat_id' ? [{ value: -1, label: '尚未揭示' }, ...(options ?? [])] : options}
            onChange={(next) => onChange(column.name === 'reader_reveal_beat_id' && next == null ? -1 : next)} />
          {value != null && Number(value) >= 0 && column.foreignKey && NODE_BY_TABLE[column.foreignKey.table] && (() => {
            const type = NODE_BY_TABLE[column.foreignKey!.table]
            const id = Number(value)
            const label = (options ?? []).find((option) => Number(option.value) === id)?.label ?? String(value)
            return (
              <>
                <button type="button" className="ref-link" title={t('打开详情', 'Open Details')} onClick={() => void sdk.request('plugin:story', 'story.openDetail', { path: dbPath, type, id }).catch(() => undefined)}>{t('详情', 'Details')}</button>
                <button type="button" className="ref-link" title={t('在图谱中查看', 'View in Graph')} onClick={() => void sdk.request('plugin:story', 'story.openGraph', { path: dbPath, focus: { type, id } }).catch(() => undefined)}>{t('图谱', 'Graph')}</button>
                <button type="button" className="ref-link" title={t('复制名称和 ID', 'Copy Name and ID')} onClick={() => void navigator.clipboard.writeText(`${label} (${type}:${id})`).catch(() => undefined)}>{t('复制', 'Copy')}</button>
                <button type="button" className="ref-link" title={t('清除引用', 'Clear Reference')} onClick={() => onChange(column.name === 'reader_reveal_beat_id' ? -1 : null)}>{t('清除', 'Clear')}</button>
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
        <span className="annotation-field-label">{label}{column.notNull && <b>*</b>}</span>
        <select {...common} onChange={(event) => onChange(column.enum?.find((option) => String(option) === event.target.value) ?? null)}>
          <option value="">{t('请选择', 'Select an option')}</option>
          {column.enum.map((option) => <option key={option} value={option}>{friendly ? t(String(DISPLAY_VALUES[String(option)] ?? option), String(option)) : option}</option>)}
        </select>
      </label>
    )
  }
  if (column.type.toUpperCase() === 'INTEGER' && (column.name === 'original' || column.name === 'truth' || column.name === 'directed')) {
    return (
      <label className="field" data-field={column.name}>
        <span className="annotation-field-label">{label}</span>
        <select value={value == null ? '' : String(value)} onChange={(event) => onChange(event.target.value === '' ? null : Number(event.target.value))}>
          <option value="">{t('（空）', '(Empty)')}</option>
          <option value="1">{t('是', 'Yes')}</option>
          <option value="0">{t('否', 'No')}</option>
        </select>
      </label>
    )
  }
  if (isLongField(column.name)) {
    return (
      <label className="field wide" data-field={column.name}>
        <span className="annotation-field-label">{label}{column.notNull && <b>*</b>}</span>
        <textarea data-history-edit rows={4} value={value == null ? '' : String(value)} onChange={(event) => onChange(event.target.value)} />
      </label>
    )
  }
  const numeric = column.type.toUpperCase().includes('INT') || column.type.toUpperCase().includes('REAL')
  return (
    <label className="field" data-field={column.name}>
      <span className="annotation-field-label">{label}{column.notNull && <b>*</b>}</span>
      <input
        type={numeric ? 'number' : 'text'}
        data-history-edit={!numeric || undefined}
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


const DISPLAY_VALUES: Record<string, string> = {
  actor: '行动者', witness: '在场见证', mentioned: '被提及', location: '地点',
  public: '公开', secret: '秘密', rumored: '传闻', start: '开始', changed: '发生变化', end: '结束',
  knows: '知道', suspects: '怀疑', unaware: '不知情', misled: '被误导',
  planted: '埋设', emphasized: '强调', paid: '回收', subverted: '反转',
}

function ReferenceSelect({ label, value, options, onChange }: { label: string; value: unknown; options?: Array<{ value: unknown; label: string }>; onChange: (value: unknown) => void }) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLocaleLowerCase()
  const matches = (options ?? []).filter((item) => item.label.toLocaleLowerCase().includes(needle))
  const selected = options?.find((item) => item.value === value)
  const visible = matches.slice(0, 100)
  if (selected && !visible.includes(selected)) visible.unshift(selected)
  return <span className="reference-select">
    {(options?.length ?? 0) > 20 && <input aria-label={`搜索${label}`} placeholder={`搜索${label}`} value={query} onChange={(event) => setQuery(event.target.value)} />}
    <select aria-label={label} value={String(value ?? '')} onChange={(event) => onChange(event.target.value === '' ? null : Number(event.target.value))}>
      <option value="">{options ? '请选择' : '正在读取选项…'}</option>
      {value != null && !selected && <option value={String(value)}>已选记录</option>}
      {visible.map((item) => <option key={String(item.value)} value={String(item.value)}>{item.label}</option>)}
    </select>
  </span>
}
