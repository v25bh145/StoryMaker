import { Backlinks, References } from '../writing/Backlinks'
import { useContext, useMemo, useState, type MouseEvent } from 'react'
import { GRAPH_FIELDS, nodeLabel } from '../copy'
import { AnnotationToggle, NodeAnnotations, useAnnotations } from '../Annotations'
import type { GraphNode } from './model'

export interface NodeTarget { writing?: boolean; type: string; id: number }
export interface ListMenu extends NodeTarget { x: number; y: number }

export function menuAt(event: MouseEvent, target: NodeTarget): ListMenu {
  event.preventDefault()
  return { type: target.type, id: target.id, x: Math.min(event.clientX, window.innerWidth - 170), y: Math.min(event.clientY, window.innerHeight - 252) }
}

export function RecordMenu({ menu, onClose, onOpen, onLocate, onCreate, onDelete }: {
  menu: ListMenu
  onClose: () => void
  onOpen: (target: NodeTarget) => void
  onLocate: (target: NodeTarget) => void
  onCreate?: () => void
  onDelete: (target: NodeTarget) => void
}) {
  const annotations = useAnnotations()
  const {openBody} = useContext(References)
  return <div className="list-menu" style={{ left: menu.x, top: menu.y }} onClick={onClose}>
    <button onClick={() => onOpen(menu)}><span aria-hidden="true" data-symbol="▤" />打开详情</button>
    {['beat','scene','shot'].includes(menu.type) && <button onClick={()=>openBody(menu)}><span aria-hidden="true" data-symbol="↗" />跳转到正文</button>}
    <button onClick={() => onLocate(menu)}><span aria-hidden="true" data-symbol="◎" />在全图中查看</button>
    {annotations && <button onClick={() => annotations.add(menu)}><span aria-hidden="true" data-symbol="✎" />新增批注</button>}
    {onCreate && <button onClick={onCreate}><span aria-hidden="true" data-symbol="＋" />新增下级</button>}
    <button onClick={() => void navigator.clipboard.writeText(String(menu.id)).catch(() => undefined)}><span aria-hidden="true" data-symbol="⧉" />复制 ID</button>
    <button className="danger" onClick={() => onDelete(menu)}><span aria-hidden="true" data-symbol="×" />删除节点…</button>
  </div>
}

export function RecordsPage({ type, nodes, onOpen, onLocate, onCreate, onDelete }: {
  type: string
  nodes: GraphNode[]
  onOpen: (target: NodeTarget) => void
  onLocate: (target: NodeTarget) => void
  onCreate: () => void
  onDelete: (target: NodeTarget) => void
}) {
  const [notesShown, setNotesShown] = useState(false)
  const [query, setQuery] = useState('')
  const [menu, setMenu] = useState<ListMenu | null>(null)
  const [page, setPage] = useState(0)
  const all = useMemo(() => nodes.filter((node) => node.type === type), [nodes, type])
  const rows = all.filter((node) => node.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const columns = [...new Set(all.flatMap((node) => Object.keys(node.attrs ?? {})))].filter((key) => key in GRAPH_FIELDS)
  const size = 100
  const currentPage = Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1))
  const pageRows = rows.slice(currentPage * size, (currentPage + 1) * size)
  return <div className="list-page" onClick={() => { if (menu) setMenu(null) }} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
    <header className="page-head">
      <h2>{nodeLabel(type)} <small>{rows.length}</small></h2>
      <div className="list-tools">
        <input aria-label="搜索标题" placeholder="搜索标题" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0) }} />
        <AnnotationToggle targets={pageRows.map((node) => ({ type, id: Number(node.id.split(':')[1]) }))} shown={notesShown} onChange={setNotesShown} />
        <button onClick={onCreate}>新增{nodeLabel(type)}</button>
      </div>
    </header>
    <div className="table-wrap"><table className="story-table">
      <thead><tr><th>标题</th><th>ID</th>{columns.map((key) => <th key={key}>{GRAPH_FIELDS[key]}</th>)}</tr></thead>
      <tbody>{pageRows.map((node) => {
        const target = { type, id: Number(node.id.split(':')[1]) }
        return <tr key={node.id} onContextMenu={(event) => setMenu(menuAt(event, target))} onClick={() => onOpen(target)}>
          <td><button className="record-title">{node.label}</button><Backlinks target={node.id}/>{notesShown && <NodeAnnotations target={target} />}</td>
          <td className="num">{target.id}</td>
          {columns.map((key) => <td key={key}>{String(node.attrs?.[key] ?? '—')}</td>)}
        </tr>
      })}</tbody>
    </table></div>
    {!rows.length && <p className="page-loading">{all.length ? '没有匹配的记录' : '暂无记录'}</p>}
    {rows.length > size && <div className="list-tools record-pagination">
      <button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
      <span>{currentPage + 1} / {Math.ceil(rows.length / size)}</span>
      <button disabled={(currentPage + 1) * size >= rows.length} onClick={() => setPage(currentPage + 1)}>下一页</button>
    </div>}
    {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} onDelete={onDelete} />}
  </div>
}
