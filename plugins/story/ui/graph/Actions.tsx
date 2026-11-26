import { useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { FIELD_LABELS, NODE_BY_TABLE, nodeLabel } from '../copy'
import { RELATION_LABELS } from '../detail/Related'
import type { GraphEdge, GraphNode, GraphPayload } from './model'
import type { Column } from '../detail/Related'

interface DeleteBlocker { table: string; column: string; count: number; notNull?: boolean; sample?: Array<Record<string, unknown>> }
interface DeletePlan { counts?: { cascade?: number; blockers?: number; softRefs?: number }; blockers?: DeleteBlocker[]; softRefs?: Array<{ table: string; column: string; default: unknown; count: number }> }

interface EdgeColumn { name: string; primaryKey?: boolean; readonly?: boolean; enum?: string[]; type?: string }
interface EdgeEditState { table: string; pk: Record<string, unknown>; columns: EdgeColumn[]; original: Record<string, unknown>; values: Record<string, unknown> }
interface LinkDefinition {
  left: string
  right: string
  label: string
  field?: string
  table?: string
  columns?: [string, string]
  options?: string[]
}
const LINKS: LinkDefinition[] = [
  { left: 'beat', right: 'timeline', label: '所属时间线', field: 'timeline_id' },
  { left: 'scene', right: 'episode', label: '所属章节', field: 'episode_id' },
  { left: 'episode', right: 'draft', label: '所属草稿', field: 'draft_id' },
  { left: 'shot', right: 'scene', label: '所属场景', field: 'scene_id' },
  { left: 'draft', right: 'draft', label: '父草稿', field: 'parent_draft_id' },
  { left: 'fact', right: 'entity', label: '事实涉及的实体', field: 'about_entity_id' },
  { left: 'fact', right: 'beat', label: '读者揭示拍', field: 'reader_reveal_beat_id' },
  { left: 'knowledge', right: 'fact', label: '知晓的事实', field: 'fact_id' },
  { left: 'knowledge', right: 'entity', label: '知晓者', field: 'entity_id' },
  { left: 'knowledge', right: 'beat', label: '从哪一拍知晓', field: 'since_beat_id' },
  { left: 'state_change', right: 'beat', label: '变化发生的拍', field: 'beat_id' },
  { left: 'state_change', right: 'entity', label: '发生变化的实体', field: 'entity_id' },
  { left: 'scene', right: 'beat', label: '将拍纳入场景', table: 'T3_3_scene_beat', columns: ['scene_id', 'beat_id'] },
  { left: 'beat', right: 'plotline', label: '加入情节线', table: 'T2_11_beat_plotline', columns: ['beat_id', 'plotline_id'] },
  { left: 'foreshadow', right: 'beat', label: '伏笔事件', table: 'T2_8_foreshadow_beat', columns: ['foreshadow_id', 'beat_id'], options: ['planted', 'emphasized', 'paid', 'subverted'] },
  { left: 'relation', right: 'beat', label: '关系事件', table: 'T2_9_relation_beat', columns: ['relation_id', 'beat_id'], options: ['start', 'changed', 'end'] },
  { left: 'alias', right: 'beat', label: '称谓事件', table: 'T2_10_alias_beat', columns: ['alias_id', 'beat_id'], options: ['start', 'end'] },
]
const EVENT_LABEL: Record<string, string> = { start: '开始', changed: '变化', end: '结束', planted: '埋设', emphasized: '强化', paid: '回收', subverted: '反转' }
interface ConnectDialog {
  source: GraphNode; target: GraphNode
  kind: 'relation' | 'alias' | 'beat_edge' | 'beat_entity' | 'knowledge' | 'link'
  subtype: string; directed: boolean; alias?: string; entityId?: string; state?: string
  link?: LinkDefinition
  base?: unknown
}
interface MergePreview {
  revision: string
  source: string
  target: string
  columns: Column[]
  fields: Record<string, unknown>
  conflicts: Array<{ key: string; column: string; source: unknown; target: unknown; meta?: Column }>
  changes: Array<{ table: string; count: number; deduplicated: number; items?: Array<{ label: string; action: string }> }>
}
const recordId = (node: GraphNode) => Number(node.id.split(':')[1])
const ACTION_LABELS: Record<string, string> = { move: '改为关联目标', remove: '移除内部连线', renumber: '移到目标下并顺延位置', deduplicate: '合并重复关联' }


export function useGraphActions(dbPath: string, data: GraphPayload | null, onChange: () => void, setError: (message: string) => void) {
  const [selectedEdge, setSelectedEdge] = useState<GraphEdge | null>(null)
  const [edgeEdit, setEdgeEdit] = useState<EdgeEditState | null>(null)
  const [edgeSaving, setEdgeSaving] = useState(false)
  const [connectDialog, setConnectDialog] = useState<ConnectDialog | null>(null)
  const [drop, setDrop] = useState<{ source: GraphNode; target: GraphNode } | null>(null)
  const [merge, setMerge] = useState<MergePreview | null>(null)
  const [choices, setChoices] = useState<Record<string, { mode: 'source' | 'target' | 'custom'; value: string }>>({})
  const [working, setWorking] = useState(false)
  const [dialogError, setDialogError] = useState('')
  const [deleteDialog, setDeleteDialog] = useState<{ node: GraphNode; plan: DeletePlan; actions: Record<string, { action: string; value: string }> } | null>(null)

  const createConnection = async (source: GraphNode, target: GraphNode, preferReveal = false) => {
    if (source.type === 'beat' && target.type === 'fact') [source, target] = [target, source]
    if (source.type === 'entity' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'relation', subtype: 'related', directed: true })
    } else if (source.type === 'fact' && target.type === 'beat' && !preferReveal) {
      const entity = (data?.nodes ?? []).find((node) => node.type === 'entity')
      setConnectDialog({ source, target, kind: 'knowledge', subtype: 'knows', directed: true, entityId: entity?.id.split(':')[1], state: 'knows' })
    } else if (source.type === 'beat' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_edge', subtype: 'causes', directed: true })
    } else if (source.type === 'entity' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else if (source.type === 'beat' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else {
      const link = LINKS.find(({ left, right }) => (left === source.type && right === target.type) || (left === target.type && right === source.type))
      if (!link) { setError('这两类节点之间暂没有可用的直接关联。'); return }
      if (link.left !== source.type) [source, target] = [target, source]
      try {
        const result = link.field && await call<{ fields: Record<string, unknown> }>('story.record', {
          path: dbPath, id: recordId(source), type: source.type,
        })
        setConnectDialog({ source, target, kind: 'link', link, base: result && link.field ? result.fields[link.field] : undefined,
          subtype: link.options?.[0] ?? '', directed: true })
      } catch (cause) { setError(messageOf(cause)) }
    }
  }

  const dropNode = (source: GraphNode, target: GraphNode) => {
    setDialogError('')
    if (source.type !== target.type) { void createConnection(source, target); return }
    setDrop({ source, target })
    setMerge(null)
    setChoices({})
  }

  const previewMerge = async () => {
    if (!drop) return
    setWorking(true)
    setDialogError('')
    try {
      setMerge(await call<MergePreview>('story.mergeRecords', {
        path: dbPath, type: drop.source.type,
        body: { sourceId: recordId(drop.source), targetId: recordId(drop.target), preview: true },
      }, 60_000))
    } catch (cause) { setDialogError(messageOf(cause)) }
    finally { setWorking(false) }
  }

  const confirmMerge = async () => {
    if (!drop || !merge) return
    setWorking(true)
    setDialogError('')
    try {
      const values = Object.fromEntries(merge.conflicts.filter(({ key }) => choices[key]).map((conflict) => {
        const choice = choices[conflict.key]!
        const column = conflict.meta
        const numeric = /INT|REAL|NUM/i.test(column?.type ?? '') || [conflict.source, conflict.target].some((value) => typeof value === 'number')
        const value = choice.mode === 'custom' ? (choice.value === '' ? null : numeric ? Number(choice.value) : choice.value) : conflict[choice.mode]
        if (numeric && typeof value === 'number' && !Number.isFinite(value)) throw new Error('请检查手填数值。')
        return [conflict.key, value]
      }))
      const confirmation = await sdk.confirm({
        title: '确认合并', message: `将「${merge.source}」合并到「${merge.target}」？`,
        detail: '源记录将移除。请确认已核对字段与关联改动。',
        buttons: ['返回', '合并'], cancelId: 0, defaultId: 0,
      })
      if (confirmation !== 1) return
      await call('story.mergeRecords', {
        path: dbPath, type: drop.source.type,
        body: { sourceId: recordId(drop.source), targetId: recordId(drop.target), revision: merge.revision, choices: values },
      }, 60_000)
      setDrop(null)
      setMerge(null)
      onChange()
    } catch (cause) { setDialogError(messageOf(cause)) }
    finally { setWorking(false) }
  }

  const display = (value: unknown, column?: Column) => {
    const type = column?.foreignKey && NODE_BY_TABLE[column.foreignKey.table]
    if (type && value != null) return data?.nodes.find((node) => node.id === `${type}:${value}`)?.label ?? '已关联'
    return String(value ?? '空')
  }

  const confirmConnection = async () => {
    if (!connectDialog || !dbPath) return
    const { source, target, kind, subtype, directed } = connectDialog
    const sid = Number(source.id.split(':')[1])
    const tid = Number(target.id.split(':')[1])
    setWorking(true)
    setDialogError('')
    try {
      if (kind === 'link') {
        const link = connectDialog.link!
        if (link.field) {
          await call('story.saveRecord', { path: dbPath, type: source.type, id: sid,
            fields: { [link.field]: tid }, base: { [link.field]: connectDialog.base } }, 20_000)
        } else if (link.table && link.columns) {
          const values = { [link.columns[0]]: sid, [link.columns[1]]: tid, ...(link.options ? { status: subtype } : {}) }
          await call('story.mutateRows', { path: dbPath, table: link.table, body: { inserts: [{ values }] } }, 20_000)
        }
      } else if (kind === 'relation') {
        await call('story.createRecord', { path: dbPath, type: 'relation', fields: { from_entity_id: directed ? sid : tid, to_entity_id: directed ? tid : sid, kind: subtype || 'related', directed: 1, strength: 3 } }, 20_000)
      } else if (kind === 'alias') {
        await call('story.createRecord', { path: dbPath, type: 'alias', fields: { target_entity_id: sid, from_entity_id: tid, alias: connectDialog.alias || source.label, type: subtype || 'nickname' } }, 20_000)
      } else if (kind === 'knowledge') {
        await call('story.createRecord', { path: dbPath, type: 'knowledge', fields: { fact_id: sid, entity_id: Number(connectDialog.entityId), state: connectDialog.state || 'knows', since_beat_id: tid } }, 20_000)
      } else if (kind === 'beat_edge') {
        await call('story.mutateRows', { path: dbPath, table: 'T2_3_beat_edge', body: { inserts: [{ values: { from_beat_id: directed ? sid : tid, to_beat_id: directed ? tid : sid, kind: subtype } }] } }, 20_000)
      } else {
        await call('story.mutateRows', { path: dbPath, table: 'T2_2_beat_entity', body: { inserts: [{ values: { beat_id: source.type === 'beat' ? sid : tid, entity_id: source.type === 'entity' ? sid : tid, role: subtype } }] } }, 20_000)
      }
      setConnectDialog(null)
      onChange()
    } catch (cause) {
      setDialogError(messageOf(cause))
    } finally { setWorking(false) }
  }

  const deleteNode = async (node: GraphNode) => {
    if (!dbPath) return
    const [type, rawId] = node.id.split(':')
    const id = Number(rawId)
    try {
      const plan = await call<DeletePlan>('story.deletePlan', { path: dbPath, type, id }, 20_000)
      const blockers = plan.blockers ?? []
      const actions = Object.fromEntries(blockers.map((item) => [`${item.table}.${item.column}`, { action: item.notNull ? 'delete' : 'null', value: '' }]))
      setDeleteDialog({ node, plan, actions })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const confirmDelete = async () => {
    if (!deleteDialog || !dbPath) return
    const [type, rawId] = deleteDialog.node.id.split(':')
    const actions = Object.entries(deleteDialog.actions).map(([key, value]) => {
      const [table, column] = key.split('.')
      return { table, column, action: value.action, ...(value.action === 'reassign' ? { value: value.value } : {}) }
    })
    try {
      await call('story.deleteRecord', { path: dbPath, type, id: Number(rawId), body: { actions } }, 30_000)
      setDeleteDialog(null)
      onChange()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const openEdgeEdit = async () => {
    if (!selectedEdge || !dbPath) return
    const table = selectedEdge.attrs?.table
    const pk = selectedEdge.attrs?.pk
    if (!table || !pk) return
    try {
      const filters = Object.entries(pk as Record<string, unknown>).map(([column, value]) => ({ column, op: 'eq', value }))
      const result = await call<{ columns: EdgeColumn[]; rows: Record<string, unknown>[] }>('story.rows', { path: dbPath, table, filters, limit: 1 }, 20_000)
      const row = result.rows[0]
      if (!row) throw new Error('这一行已经不存在')
      const schema = await call<{ tables: Array<{ name: string; columns: EdgeColumn[] }> }>('story.schema', { path: dbPath })
      const columns = schema.tables.find((item) => item.name === table)?.columns ?? []
      setEdgeEdit({ table: String(table), pk: pk as Record<string, unknown>, columns, original: { ...row }, values: { ...row } })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const saveEdgeEdit = async () => {
    if (!edgeEdit || !dbPath) return
    const changes: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(edgeEdit.values)) {
      if (value === edgeEdit.original[key]) continue
      const column = edgeEdit.columns.find((item) => item.name === key)
      const numeric = column?.type === 'INTEGER' || column?.type === 'REAL' || column?.type === 'NUMERIC'
      changes[key] = value === '' ? null : numeric ? Number(value) : value
    }
    if (Object.keys(changes).length === 0) { setEdgeEdit(null); return }
    setEdgeSaving(true)
    try {
      await call('story.mutateRows', { path: dbPath, table: edgeEdit.table, body: { updates: [{ pk: edgeEdit.pk, values: changes, base: edgeEdit.original }] } }, 20_000)
      setEdgeEdit(null)
      setSelectedEdge(null)
      onChange()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setEdgeSaving(false)
    }
  }

  const deleteEdge = async () => {
    if (!selectedEdge || !dbPath) return
    const table = selectedEdge.attrs?.table
    const pk = selectedEdge.attrs?.pk
    if (!table || !pk) {
      setError('这条边由节点字段派生，请到端点详情里修改。')
      return
    }
    const entries = Object.entries(pk as Record<string, unknown>)
    const query = entries.length === 1 ? String(entries[0]![1]) : entries.map(([key, value]) => `${key}=${String(value)}`).join(',')
    try {
      const plan = await call<{ counts?: { cascade?: number; blockers?: number } }>('story.tableDeletePlan', { path: dbPath, table, pk: query }, 20_000)
      const choice = await sdk.confirm({ title: '删除关系行', message: `删除 ${String(table)} 这一行？`, detail: `级联 ${plan.counts?.cascade ?? 0} 行；阻塞引用 ${plan.counts?.blockers ?? 0} 行。`, buttons: ['取消', '删除'], cancelId: 0, defaultId: 0 })
      if (choice !== 1) return
      await call('story.deleteTableRow', { path: dbPath, table, pk: query, body: { actions: [] } }, 30_000)
      setSelectedEdge(null)
      onChange()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }


  const dialogs = <>
      {drop && <div className="graph-modal" role="dialog" aria-label={merge ? '核对合并' : '选择节点操作'}>
        <div className="graph-modal-card">
          <h2>{drop.source.label} → {drop.target.label}</h2>
          {merge ? <>
            <p>保留「{merge.target}」的位置和 ID，移除「{merge.source}」。</p>
            {merge.changes.map((item, index) => <details className="merge-impact" key={`${item.table}:${index}`}>
              <summary>{RELATION_LABELS[item.table] ?? nodeLabel(NODE_BY_TABLE[item.table] ?? '相关记录')} · {item.count} 项调整
                {item.deduplicated > 0 && ` · ${item.deduplicated} 项移除或去重`}</summary>
              {item.items && <ul>{item.items.map(({ label, action }, row) => <li key={row}>{label} · {ACTION_LABELS[action]}</li>)}</ul>}
            </details>)}
            {Object.entries(merge.fields).filter(([name]) => !merge.conflicts.some(({ key }) => key === `record:${name}`)).map(([name, value]) =>
              <p key={name}>{FIELD_LABELS[name] ?? '补充信息'} · {display(value, merge.columns.find((column) => column.name === name))}</p>)}
            <div className="edge-edit-form">
              {merge.conflicts.map((conflict) => <div className="merge-choice" key={conflict.key}>
                <label><span>{FIELD_LABELS[conflict.column] ?? '关联补充信息'}</span>
                  <select value={choices[conflict.key]?.mode ?? 'target'} onChange={(event) => setChoices({ ...choices, [conflict.key]: {
                    mode: event.target.value as 'target' | 'source' | 'custom', value: choices[conflict.key]?.value ?? String(conflict.target ?? ''),
                  } })}>
                    <option value="target">保留目标 · {display(conflict.target, conflict.meta)}</option>
                    <option value="source">使用来源 · {display(conflict.source, conflict.meta)}</option>
                    <option value="custom">重新填写</option>
                  </select>
                </label>
                {choices[conflict.key]?.mode === 'custom' && <input aria-label={`修改${FIELD_LABELS[conflict.column] ?? '该字段'}`}
                  value={choices[conflict.key]?.value ?? ''} onChange={(event) => setChoices({
                    ...choices, [conflict.key]: { mode: 'custom', value: event.target.value },
                  })} />}
              </div>)}
            </div>
          </> : <p>选择如何处理这两个{nodeLabel(drop.source.type)}节点。</p>}
          {dialogError && <p role="alert">{dialogError}</p>}
          <footer><button disabled={working} onClick={() => { setDrop(null); setMerge(null) }}>取消</button>
            {!merge && ['entity', 'beat', 'draft'].includes(drop.source.type) && <button disabled={working} onClick={() => {
              setDrop(null)
              void createConnection(drop.source, drop.target)
            }}>建立关联</button>}
            <button disabled={working} className="primary" onClick={() => void (merge ? confirmMerge() : previewMerge())}>{merge ? '确认合并…' : '检查合并内容'}</button>
          </footer>
        </div>
      </div>}
      {selectedEdge && (() => {
        const source = data?.nodes.find((node) => node.id === selectedEdge.source)
        const target = data?.nodes.find((node) => node.id === selectedEdge.target)
        const attrs = selectedEdge.attrs ?? {}
        const table = attrs.table ? String(attrs.table) : ''
        return (
          <aside className="graph-modal" role="dialog" aria-label="连线详情">
            <div className="graph-modal-card"><header><b>{selectedEdge.type}</b><button onClick={() => setSelectedEdge(null)}>关闭</button></header>
            <p>{source?.label ?? selectedEdge.source} → {target?.label ?? selectedEdge.target}</p>
            {selectedEdge.label && <p className="muted">标签：{selectedEdge.label}</p>}
            {Object.entries(attrs).filter(([key]) => key !== 'table' && key !== 'pk').map(([key, value]) => <p key={key}><code>{key}</code> {String(value)}</p>)}
            {table ? <><p className="muted">表：{table}</p><button onClick={() => void openEdgeEdit()}>编辑关系</button><button className="danger" onClick={() => void deleteEdge()}>删除这条关系</button></> : <p className="muted">由节点字段派生，请到端点详情修改。</p>}
          </div></aside>
        )
      })()}
      {connectDialog && (
        <div className="graph-modal" role="dialog" aria-label="建立关系">
          <div className="graph-modal-card">
            <h2>连接「{connectDialog.source.label}」→「{connectDialog.target.label}」</h2>
            <div className="edge-edit-form">
              {connectDialog.source.type === 'fact' && connectDialog.target.type === 'beat' && <label><span>关联用途</span>
                <select value={connectDialog.kind} onChange={(event) => void createConnection(connectDialog.source, connectDialog.target, event.target.value === 'link')}>
                  <option value="knowledge">角色知晓</option><option value="link">向读者揭示</option>
                </select>
              </label>}
              {connectDialog.kind === 'link' && <div>
                <p><strong>{connectDialog.link?.label}</strong> · {connectDialog.target.label}</p>
                {connectDialog.link?.field && connectDialog.base != null && <p className="muted">原关联 · {
                  data?.nodes.find((node) => node.id === `${connectDialog.target.type}:${connectDialog.base}`)?.label ?? '已设置'
                }</p>}
                {!!connectDialog.link?.options?.length && <label><span>事件</span><select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>
                  {connectDialog.link.options.map((value) => <option key={value} value={value}>{EVENT_LABEL[value]}</option>)}
                </select></label>}
              </div>}
              {connectDialog.source.type === 'entity' && connectDialog.target.type === 'entity' && <label><span>连接类型</span><select value={connectDialog.kind} onChange={(event) => setConnectDialog({ ...connectDialog, kind: event.target.value as ConnectDialog['kind'], subtype: event.target.value === 'alias' ? 'nickname' : 'related' })}><option value="relation">关系</option><option value="alias">称谓</option></select></label>}
              {connectDialog.kind !== 'link' && <label><span>{connectDialog.kind === 'relation' ? '关系类型' : connectDialog.kind === 'alias' ? '称谓类型' : connectDialog.kind === 'knowledge' ? '知晓状态' : '关系类型'}</span>
                {connectDialog.kind === 'relation' && <input value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })} placeholder="kind，如 related" />}
                {connectDialog.kind === 'alias' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['formal','intimate','mocking','official','kinship','hostile','nickname','title','screen_name','pen_name','code_name','misname','other'].map((type) => <option key={type} value={type}>{type}</option>)}</select>}
                {connectDialog.kind === 'knowledge' && <select value={connectDialog.state} onChange={(event) => setConnectDialog({ ...connectDialog, state: event.target.value })}>{['knows','suspects','unaware','misled'].map((state) => <option key={state} value={state}>{state}</option>)}</select>}
                {connectDialog.kind === 'beat_edge' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['causes','enables','blocks','prevents','echoes'].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>}
                {connectDialog.kind === 'beat_entity' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['actor','witness','mentioned','location'].map((role) => <option key={role} value={role}>{role}</option>)}</select>}
              </label>}
              {connectDialog.kind === 'alias' && <label><span>称谓</span><input value={connectDialog.alias ?? ''} placeholder={connectDialog.source.label} onChange={(event) => setConnectDialog({ ...connectDialog, alias: event.target.value })} /></label>}
              {connectDialog.kind === 'knowledge' && <label><span>知晓实体</span><select value={connectDialog.entityId ?? ''} onChange={(event) => setConnectDialog({ ...connectDialog, entityId: event.target.value })}>{(data?.nodes ?? []).filter((node) => node.type === 'entity').map((node) => <option key={node.id} value={node.id.split(':')[1]}>{node.label}</option>)}</select></label>}
              {['relation', 'beat_edge'].includes(connectDialog.kind) && <label><span>方向</span><select value={connectDialog.directed ? 'forward' : 'reverse'} onChange={(event) => setConnectDialog({ ...connectDialog, directed: event.target.value === 'forward' })}><option value="forward">正向</option><option value="reverse">反向</option></select></label>}
            </div>
            {dialogError && <p role="alert">{dialogError}</p>}
            <footer><button disabled={working} onClick={() => setConnectDialog(null)}>取消</button><button disabled={working} className="primary" onClick={() => void confirmConnection()}>确认建立关联</button></footer>
          </div>
        </div>
      )}
      {edgeEdit && (
        <div className="graph-modal" role="dialog" aria-label="编辑关系">
          <div className="graph-modal-card">
            <h2>编辑 {edgeEdit.table}</h2>
            <div className="edge-edit-form">
              {edgeEdit.columns.filter((column) => !column.primaryKey && !column.readonly).map((column) => (
                <label key={column.name}>
                  <span>{column.name}</span>
                  {column.enum ? (
                    <select value={String(edgeEdit.values[column.name] ?? '')} onChange={(event) => setEdgeEdit({ ...edgeEdit, values: { ...edgeEdit.values, [column.name]: event.target.value } })}>
                      <option value="">（空）</option>
                      {column.enum.map((option) => <option key={option} value={option}>{option}</option>)}
                    </select>
                  ) : (
                    <input value={String(edgeEdit.values[column.name] ?? '')} onChange={(event) => setEdgeEdit({ ...edgeEdit, values: { ...edgeEdit.values, [column.name]: event.target.value } })} />
                  )}
                </label>
              ))}
            </div>
            <footer><button onClick={() => setEdgeEdit(null)}>取消</button><button className="primary" disabled={edgeSaving} onClick={() => void saveEdgeEdit()}>{edgeSaving ? '保存中…' : '保存'}</button></footer>
          </div>
        </div>
      )}
      {deleteDialog && (
        <div className="graph-modal" role="dialog" aria-label="删除确认">
          <div className="graph-modal-card">
            <h2>删除「{deleteDialog.node.label}」</h2>
            <p className="muted">级联删除 {deleteDialog.plan.counts?.cascade ?? 0} 行；软引用 {deleteDialog.plan.counts?.softRefs ?? 0} 行会按默认值重置。</p>
            {deleteDialog.plan.blockers?.map((blocker) => {
              const key = `${blocker.table}.${blocker.column}`
              const choice = deleteDialog.actions[key]
              return (
                <div className="delete-blocker" key={key}>
                  <code>{key}</code>
                  <span>{blocker.count} 行引用</span>
                  <select value={choice?.action ?? 'null'} onChange={(event) => setDeleteDialog((previous) => previous ? { ...previous, actions: { ...previous.actions, [key]: { ...previous.actions[key]!, action: event.target.value } } } : previous)}>
                    <option value="delete">一并删除</option>
                    {!blocker.notNull && <option value="null">置空</option>}
                    <option value="reassign">改挂到…</option>
                  </select>
                  {choice?.action === 'reassign' && <input value={choice.value} placeholder="目标主键 id" onChange={(event) => setDeleteDialog((previous) => previous ? { ...previous, actions: { ...previous.actions, [key]: { ...previous.actions[key]!, value: event.target.value } } } : previous)} />}
                </div>
              )
            })}
            <div className="graph-modal-actions">
              <button onClick={() => setDeleteDialog(null)}>取消</button>
              <button className="danger" onClick={() => void confirmDelete()}>确认删除</button>
            </div>
          </div>
        </div>
      )}
  </>
  return { dropNode, deleteNode, inspectEdge: setSelectedEdge, dialogs }
}
