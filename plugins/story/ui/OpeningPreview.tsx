import { useState } from 'react'
import { FIELD_LABELS } from './copy'
import { ChangePreview, type Change, type PreviewEdits } from './detail/ChangePreview'
import type { TableMeta } from './detail/Related'
import { useStoryLocale } from './locale'
import { StoryReply } from './ResultMarkdown'

interface OpeningHeading { title: string; scene?: string; summary?: string }
type LegacyOpening = Required<OpeningHeading> & {
  characters: Array<{ name: string; description: string }>
  beats: Array<{ title: string; description?: string; goal?: string; obstacle?: string; outcome?: string }>
}
type GeneratedOpening = OpeningHeading & { changes: Change[]; reply?: string; partialGraph?: boolean }
export type Opening = LegacyOpening | GeneratedOpening
export type OpeningDraft = LegacyOpening | (OpeningHeading & { edits?: PreviewEdits })
export interface OpeningSchema {
  tables: TableMeta[]
  nodeTypes: Record<string, { table: string }>
}

const beatFields = { title: '拍标题', description: '拍摘要', goal: '目标', obstacle: '阻碍', outcome: '局面变化' }

function toDraft(opening: Opening): OpeningDraft {
  if ('characters' in opening) return opening
  return { title: opening.title }
}

function validDraft(opening: OpeningDraft) {
  if (!opening.title.trim()) return false
  if (!('characters' in opening)) return true
  const names = opening.characters.map(({ name }) => name.trim())
  return opening.characters.every(({ name, description }) => name.trim() && description.trim())
    && new Set(names).size === names.length
    && opening.beats.every((beat) => beat.title.trim() && (beat.description?.trim() ||
      [beat.goal, beat.obstacle, beat.outcome].every((field) => field?.trim())))
}

function LegacyFields({ opening, disabled, update }: {
  opening: LegacyOpening; disabled: boolean; update: (next: OpeningDraft) => void
}) {
  return <>
    {opening.characters.map((person, index) => <fieldset key={index} disabled={disabled}>
      <legend>角色 {index + 1}</legend>
      {(['name', 'description'] as const).map((field) => <label key={field} className="field">
        <span>{field === 'name' ? '姓名' : '设定'}</span><input value={person[field]} maxLength={2000} onChange={(event) => update({
          ...opening, characters: opening.characters.map((entry, at) => at === index ? { ...entry, [field]: event.target.value } : entry),
        })} />
      </label>)}
      <button type="button" onClick={() => update({ ...opening, characters: opening.characters.filter((_, at) => at !== index) })}>删除此角色</button>
    </fieldset>)}
    {opening.beats.map((beat, index) => <fieldset key={index} disabled={disabled}>
      <legend>第 {index + 1} 拍</legend>
      {(Object.keys(beatFields) as Array<keyof typeof beatFields>).map((field) => <label key={field} className="field">
        <span>{beatFields[field]}</span><input value={beat[field] ?? ''} maxLength={2000} onChange={(event) => update({
          ...opening, beats: opening.beats.map((entry, at) => at === index ? { ...entry, [field]: event.target.value || (field === 'title' ? '' : undefined) } : entry),
        })} />
      </label>)}
    </fieldset>)}
  </>
}

function OpeningGraph({ graph, opening, schema, disabled, update }: {
  graph: GeneratedOpening; opening: OpeningHeading & { edits?: PreviewEdits }; schema: OpeningSchema
  disabled: boolean; update: (next: OpeningDraft) => void
}) {
  const t = useStoryLocale()
  const [expanded, setExpanded] = useState(false)
  const nodes = [
    { id: 'timeline:1', type: 'timeline', label: t('主线', 'Main timeline') },
    { id: 'manuscript:1', type: 'manuscript', label: opening.title },
    { id: 'episode:1', type: 'episode', label: graph.scene || opening.title },
    { id: 'scene:1', type: 'scene', label: graph.scene || t('首场', 'First scene') },
  ]
  return <details onToggle={(event) => {
    if (event.target === event.currentTarget) setExpanded(event.currentTarget.open)
  }}>
    <summary>{t(`查看或编辑 ${graph.changes.length} 项节点和关联`, `Review or edit ${graph.changes.length} records and links`)}</summary>
    {expanded && <ChangePreview changes={graph.changes} edits={opening.edits ?? {}} onEdits={(edit) => {
      update({ ...opening, edits: edit(opening.edits ?? {}) })
    }} nodes={nodes} tables={schema.tables} nodeTypes={schema.nodeTypes} labels={FIELD_LABELS} disabled={disabled} deferClosed />}
  </details>
}

export function OpeningPreview({ openings, schema, disabled, canConfirm, onConfirm, initialEdit, onEdit }: {
  openings: Opening[]
  schema?: OpeningSchema
  disabled: boolean
  canConfirm: boolean
  onConfirm: (index: number, opening: OpeningDraft) => void
  initialEdit?: { index: number; opening: OpeningDraft }
  onEdit: (edit: { index: number; opening: OpeningDraft }) => void
}) {
  const t = useStoryLocale()
  const [selection, setSelection] = useState(initialEdit && openings[initialEdit.index] ? initialEdit.index : 0)
  const [edits, setEdits] = useState<Record<number, OpeningDraft>>(initialEdit ? { [initialEdit.index]: initialEdit.opening } : {})
  const source = openings[selection]!
  const opening = edits[selection] ?? toDraft(source)
  const reply = ('reply' in source ? source.reply : undefined) ?? source.summary
  const update = (next: OpeningDraft) => {
    setEdits((current) => ({ ...current, [selection]: next }))
    onEdit({ index: selection, opening: next })
  }
  return <section className="opening-preview" aria-labelledby="opening-heading">
    <h2 id="opening-heading">{t('选择并编辑开场', 'Choose and Edit an Opening')}</h2>
    <div className="project-modes">
      {openings.map((item, index) => <button key={index} aria-pressed={selection === index} disabled={disabled}
        onClick={() => { setSelection(index); onEdit({ index, opening: edits[index] ?? toDraft(item) }) }}>{item.title}</button>)}
    </div>
    <label className="field"><span>{t('故事标题', 'Story title')}</span><input value={opening.title} maxLength={2000} disabled={disabled}
      onChange={(event) => update({ ...opening, title: event.target.value })} /></label>
    {reply && <StoryReply text={reply} label={t('助手回答', 'Assistant reply')} />}
    {'changes' in source && source.partialGraph && <p role="status">
      {t('部分补充节点或关联未通过校验。此方案可保存已通过校验的开场图谱。',
        'Some supplemental records or links failed validation. You can save the validated opening graph.')}
    </p>}
    {'characters' in opening && <LegacyFields opening={opening} disabled={disabled} update={update} />}
    {'changes' in source && !('characters' in opening) && schema && <OpeningGraph key={selection}
      graph={source} opening={opening} schema={schema} disabled={disabled} update={update} />}
    {!canConfirm && <p className="muted">{t('选择保存位置后可创建故事库。', 'Choose a save location to create the library.')}</p>}
    <button type="button" className="primary" disabled={disabled || !canConfirm || !validDraft(opening)}
      onClick={() => onConfirm(selection, 'beats' in opening ? {
        ...opening,
        beats: opening.beats.map(({ title, description, goal, obstacle, outcome }) => ({
          title,
          description: description?.trim() || undefined,
          goal: goal?.trim() || undefined,
          obstacle: obstacle?.trim() || undefined,
          outcome: outcome?.trim() || undefined,
        })),
      } : opening)}>{t('确认开场并创建故事库', 'Confirm Opening and Create Library')}</button>
  </section>
}
