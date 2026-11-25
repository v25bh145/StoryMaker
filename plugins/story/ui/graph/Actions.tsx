import { useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import type { GraphEdge, GraphNode, GraphPayload } from './model'

interface DeleteBlocker { table: string; column: string; count: number; notNull?: boolean; sample?: Array<Record<string, unknown>> }
interface DeletePlan { counts?: { cascade?: number; blockers?: number; softRefs?: number }; blockers?: DeleteBlocker[]; softRefs?: Array<{ table: string; column: string; default: unknown; count: number }> }

interface EdgeColumn { name: string; primaryKey?: boolean; readonly?: boolean; enum?: string[]; type?: string }
interface EdgeEditState { table: string; pk: Record<string, unknown>; columns: EdgeColumn[]; original: Record<string, unknown>; values: Record<string, unknown> }
interface ConnectDialog { source: GraphNode; target: GraphNode; kind: 'relation' | 'alias' | 'beat_edge' | 'beat_entity' | 'knowledge'; subtype: string; directed: boolean; alias?: string; entityId?: string; state?: string }


export function useGraphActions(dbPath: string, data: GraphPayload | null, onChange: () => void, setError: (message: string) => void) {
  const [selectedEdge, setSelectedEdge] = useState<GraphEdge | null>(null)
  const [connectMode, setConnectMode] = useState(false)
  const [connectFrom, setConnectFrom] = useState<GraphNode | null>(null)
  const [edgeEdit, setEdgeEdit] = useState<EdgeEditState | null>(null)
  const [edgeSaving, setEdgeSaving] = useState(false)
  const [connectDialog, setConnectDialog] = useState<ConnectDialog | null>(null)
  const [deleteDialog, setDeleteDialog] = useState<{ node: GraphNode; plan: DeletePlan; actions: Record<string, { action: string; value: string }> } | null>(null)

  const toggleConnect = () => {
    setConnectFrom(null)
    setConnectMode(!connectMode)
  }

  const chooseNode = (node: GraphNode) => {
    if (!connectMode) return
    if (!connectFrom) setConnectFrom(node)
    else if (connectFrom.id !== node.id) createConnection(connectFrom, node)
  }

  const createConnection = (source: GraphNode, target: GraphNode) => {
    if (source.type === 'entity' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'relation', subtype: 'related', directed: true })
    } else if (source.type === 'fact' && target.type === 'beat') {
      const entity = (data?.nodes ?? []).find((node) => node.type === 'entity')
      setConnectDialog({ source, target, kind: 'knowledge', subtype: 'knows', directed: true, entityId: entity?.id.split(':')[1], state: 'knows' })
    } else if (source.type === 'beat' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_edge', subtype: 'causes', directed: true })
    } else if (source.type === 'entity' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else if (source.type === 'beat' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else {
      setError('这两类节点之间暂没有可用的直接连线。')
    }
  }

  const confirmConnection = async () => {
    if (!connectDialog || !dbPath) return
    const { source, target, kind, subtype, directed } = connectDialog
    const sid = Number(source.id.split(':')[1])
    const tid = Number(target.id.split(':')[1])
    try {
      if (kind === 'relation') {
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
      setConnectFrom(null)
      setConnectMode(false)
      onChange()
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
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
              {connectDialog.source.type === 'entity' && connectDialog.target.type === 'entity' && <label><span>连接类型</span><select value={connectDialog.kind} onChange={(event) => setConnectDialog({ ...connectDialog, kind: event.target.value as ConnectDialog['kind'], subtype: event.target.value === 'alias' ? 'nickname' : 'related' })}><option value="relation">关系</option><option value="alias">称谓</option></select></label>}
              <label><span>{connectDialog.kind === 'relation' ? '关系 kind' : connectDialog.kind === 'alias' ? '称谓类型' : connectDialog.kind === 'knowledge' ? '知晓状态' : '关系类型'}</span>
                {connectDialog.kind === 'relation' && <input value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })} placeholder="kind，如 related" />}
                {connectDialog.kind === 'alias' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['formal','intimate','mocking','official','kinship','hostile','nickname','title','screen_name','pen_name','code_name','misname','other'].map((type) => <option key={type} value={type}>{type}</option>)}</select>}
                {connectDialog.kind === 'knowledge' && <select value={connectDialog.state} onChange={(event) => setConnectDialog({ ...connectDialog, state: event.target.value })}>{['knows','suspects','unaware','misled'].map((state) => <option key={state} value={state}>{state}</option>)}</select>}
                {connectDialog.kind === 'beat_edge' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['causes','enables','blocks','prevents','echoes'].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>}
                {connectDialog.kind === 'beat_entity' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['actor','witness','mentioned','location'].map((role) => <option key={role} value={role}>{role}</option>)}</select>}
              </label>
              {connectDialog.kind === 'alias' && <label><span>称谓</span><input value={connectDialog.alias ?? ''} placeholder={connectDialog.source.label} onChange={(event) => setConnectDialog({ ...connectDialog, alias: event.target.value })} /></label>}
              {connectDialog.kind === 'knowledge' && <label><span>知晓实体</span><select value={connectDialog.entityId ?? ''} onChange={(event) => setConnectDialog({ ...connectDialog, entityId: event.target.value })}>{(data?.nodes ?? []).filter((node) => node.type === 'entity').map((node) => <option key={node.id} value={node.id.split(':')[1]}>{node.label}</option>)}</select></label>}
              {connectDialog.kind !== 'beat_entity' && connectDialog.kind !== 'alias' && connectDialog.kind !== 'knowledge' && <label><span>方向</span><select value={connectDialog.directed ? 'forward' : 'reverse'} onChange={(event) => setConnectDialog({ ...connectDialog, directed: event.target.value === 'forward' })}><option value="forward">正向</option><option value="reverse">反向</option></select></label>}
            </div>
            <footer><button onClick={() => setConnectDialog(null)}>取消</button><button className="primary" onClick={() => void confirmConnection()}>创建</button></footer>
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
  return { connectMode, connectFrom, toggleConnect, chooseNode, deleteNode, inspectEdge: setSelectedEdge, dialogs }
}
