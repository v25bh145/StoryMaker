import { useState, type ReactNode } from 'react'

export type Fields = Record<string, unknown>
export interface Column {
  name: string
  type: string
  notNull?: boolean
  default?: unknown
  primaryKey?: boolean
  readonly?: boolean
  enum?: Array<string | number>
  foreignKey?: { table: string; column: string; onDelete?: string }
}

export interface TableMeta {
  name: string
  primaryKey: string[]
  readonly: boolean
  columns: Column[]
}

export interface RelatedItem { key: string; base?: Fields; fields: Fields; removed?: boolean }
export type RelatedDrafts = Record<string, RelatedItem[]>

export const RELATION_LABELS: Record<string, string> = {
  T1_3_alias: '称谓', T1_7_relation: '实体关系', T1_4_character_profile: '人物档案',
  T1_5_location_profile: '地点档案', T1_6_faction_profile: '势力档案',
  T2_1_beat: '时间线上的拍', T2_2_beat_entity: '出场与参与', T2_3_beat_edge: '拍之间的联系',
  T2_5_fact: '相关事实', T2_6_knowledge: '角色知晓', T2_7_state_change: '状态变化',
  T2_8_foreshadow_beat: '伏笔事件', T2_9_relation_beat: '关系事件', T2_10_alias_beat: '称谓事件',
  T2_11_beat_plotline: '情节线分配', T3_3_scene_beat: '场景中的拍', T3_4_shot: '镜头',
  T3_2_scene: '场景', T3_1_episode: '章节',
}

export function relatedDrafts(related: Record<string, Fields[]>): RelatedDrafts {
  return Object.fromEntries(Object.entries(related).map(([table, rows]) => [
    table, rows.map((row, index) => ({ key: String(index), base: row, fields: row })),
  ]))
}

export function relatedChanges(drafts: RelatedDrafts, tables: TableMeta[], latest?: Record<string, Fields[]>) {
  return Object.entries(drafts).flatMap(([table, rows]) => {
    const meta = tables.find((item) => item.name === table)
    if (!meta) return []
    return rows.flatMap<{ table: string; op: string; row?: Fields; pk?: Fields; base?: Fields }>((item) => {
      if (!item.base) return item.removed ? [] : [{ table, op: 'insert', row: item.fields }]
      const pk = Object.fromEntries(meta.primaryKey.map((name) => [name, item.base![name]]))
      const matching = latest?.[table]?.find((row) => meta.primaryKey.every((name) => row[name] === pk[name]))
      if (item.removed) return [{ table, op: 'delete', pk, base: matching ?? item.base }]
      const row = Object.fromEntries(Object.entries(item.fields).filter(([key, value]) => value !== item.base![key]))
      return Object.keys(row).length ? [{ table, op: 'update', pk, row, base: matching ?? item.base }] : []
    })
  })
}

export function RelatedPanel({ drafts, tables, parent, parentId, disabled, lookup, field, change, references }: {
  drafts: RelatedDrafts
  tables: TableMeta[]
  parent: string
  parentId: number
  disabled: boolean
  references?: { count?: number; content: ReactNode }
  lookup: (column: Column, value: unknown) => string | undefined
  field: (column: Column, value: unknown, setValue: (value: unknown) => void, fieldKey: string) => ReactNode
  change: (table: string, rows: RelatedItem[], field?: { column: Column; key: string }) => void
}) {
  const [selected, setSelected] = useState('')
  const [editing, setEditing] = useState('')
  const [limit, setLimit] = useState(30)
  const groups = Object.keys(drafts).filter((name) => RELATION_LABELS[name] && tables.some((item) => item.name === name))
  const group = groups.includes(selected) ? selected : groups.find((name) => drafts[name]?.length) ?? groups[0]
  const referencesActive = Boolean(references) && (selected === 'references' || !group)
  const meta = tables.find((item) => item.name === group)
  if (!referencesActive && (!group || !meta)) return <div className="related-empty">这类节点没有直接管理的关联记录。</div>
  const rows = group ? drafts[group] ?? [] : []
  const anchors = meta ? meta.columns.filter((column) => column.foreignKey?.table === parent) : []
  const update = (key: string, transform: (item: RelatedItem) => RelatedItem, column?: Column) => {
    if (!group) return
    change(group, rows.map((row) => row.key === key ? transform(row) : row), column ? { key, column } : undefined)
  }
  const add = () => {
    if (!group) return
    const key = `new-${crypto.randomUUID()}`
    const fields = anchors.length > 0 ? { [anchors[0]!.name]: parentId } : {}
    change(group, [{ key, fields }, ...rows])
    setEditing(key)
  }

  return <section className="related-browser">
    <aside aria-label="关联类别">
      {groups.map((name) => <button key={name} aria-current={!referencesActive && group === name ? 'page' : undefined}
        onClick={() => { setSelected(name); setEditing(''); setLimit(30) }}>
        {RELATION_LABELS[name]} <small>{drafts[name]!.filter((item) => !item.removed).length}</small>
      </button>)}
      {references && <button aria-current={referencesActive ? 'page' : undefined}
        onClick={() => { setSelected('references'); setEditing(''); setLimit(30) }}>正文引用 <small>{references.count ?? "…"}</small></button>}
    </aside>
    <div className="related-content">
      {referencesActive ? references?.content : meta && group && <>
        <header><h2>{RELATION_LABELS[group]}</h2><button disabled={disabled} onClick={add}>新增{RELATION_LABELS[group]}</button></header>
        {rows.length === 0 && <p className="muted">暂无关联记录</p>}
        {rows.slice(0, limit).map((item, index) => {
          const title = ['name', 'title', 'label', 'alias', 'statement', 'subject', 'slugline'].map((name) => item.fields[name]).find(Boolean)
          const refs = meta.columns.filter((column) => column.foreignKey && item.fields[column.name] != null)
            .map((column) => lookup(column, item.fields[column.name])).filter(Boolean)
          const summary = refs.filter((value, i) => refs.indexOf(value) === i).join(' ')
          const expanded = editing === item.key && !item.removed
          return <article className={item.removed ? 'relation-item removed' : 'relation-item'} key={item.key}>
            <header>
              <div><strong>{String(title || summary || `${RELATION_LABELS[group]} ${index + 1}`)}</strong>
                {Boolean(title && summary) && <small>{summary}</small>}</div>
              {item.removed ? <button disabled={disabled} onClick={() => update(item.key, (row) => ({ ...row, removed: false }))}>撤销删除</button> : <>
                <button aria-expanded={expanded} onClick={() => setEditing(expanded ? '' : item.key)}>{expanded ? '收起' : '查看与编辑'}</button>
                <button className="danger" disabled={disabled} onClick={() => item.base
                  ? update(item.key, (row) => ({ ...row, removed: true }))
                  : change(group, rows.filter((row) => row.key !== item.key))}>删除</button>
              </>}
            </header>
            {expanded && <fieldset className="field-grid relation-fields" disabled={disabled}>
              {meta.columns.filter((column) => !column.readonly && !(anchors.length === 1 && column.name === anchors[0]!.name)).map((column) =>
                field(column, item.fields[column.name], (value) => update(item.key, (row) => ({ ...row, fields: { ...row.fields, [column.name]: value } }), column), `${item.key}-${column.name}`))}
            </fieldset>}
          </article>
        })}
        {rows.length > limit && <button onClick={() => setLimit((value) => value + 30)}>显示更多</button>}
      </>}
    </div>
  </section>
}
