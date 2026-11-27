import { useState } from 'react'

export interface Opening {
  title: string
  scene: string
  summary: string
  characters: Array<{ name: string; description: string }>
  beats: Array<{ title: string; description?: string; goal?: string; obstacle?: string; outcome?: string }>
}

const beatFields = { title: '拍标题', description: '拍摘要', goal: '目标', obstacle: '阻碍', outcome: '局面变化' }

export function OpeningPreview({ openings, disabled, canConfirm, onConfirm, initialEdit, onEdit }: {
  openings: Opening[]
  disabled: boolean
  canConfirm: boolean
  onConfirm: (index: number, opening: Opening) => void
  initialEdit?: { index: number; opening: Opening }
  onEdit: (edit: { index: number; opening: Opening }) => void
}) {
  const [selection, setSelection] = useState(initialEdit?.index ?? 0)
  const [edits, setEdits] = useState<Record<number, Opening>>(initialEdit ? { [initialEdit.index]: initialEdit.opening } : {})
  const opening = edits[selection] ?? openings[selection]!
  const update = (next: Opening) => {
    setEdits((current) => ({ ...current, [selection]: next }))
    onEdit({ index: selection, opening: next })
  }
  const valid = [opening.title, opening.scene, opening.summary, ...opening.characters.flatMap(Object.values)].every((entry) => entry.trim())
    && opening.beats.every((beat) => beat.title.trim() && (beat.description?.trim() ||
      [beat.goal, beat.obstacle, beat.outcome].every((field) => field?.trim())))
  const names = opening.characters.map(({ name }) => name.trim())
  return <section className="opening-preview" aria-labelledby="opening-heading">
    <h2 id="opening-heading">选择并编辑开场</h2>
    <div className="project-modes">
      {openings.map((item, index) => <button key={index} aria-pressed={selection === index} disabled={disabled}
        onClick={() => { setSelection(index); onEdit({ index, opening: edits[index] ?? item }) }}>{item.title}</button>)}
    </div>
    <label className="field"><span>故事标题</span><input value={opening.title} maxLength={2000} disabled={disabled}
      onChange={(event) => update({ ...opening, title: event.target.value })} /></label>
    <label className="field"><span>首场标题</span><input value={opening.scene} maxLength={2000} disabled={disabled}
      onChange={(event) => update({ ...opening, scene: event.target.value })} /></label>
    <label className="field"><span>首场摘要</span><textarea rows={3} value={opening.summary} maxLength={2000} disabled={disabled}
      onChange={(event) => update({ ...opening, summary: event.target.value })} /></label>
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
    {!canConfirm && <p className="muted">选择保存位置后可创建故事库。</p>}
    <button type="button" className="primary" disabled={disabled || !canConfirm || !valid || new Set(names).size !== names.length}
      onClick={() => onConfirm(selection, {
        ...opening,
        beats: opening.beats.map(({ title, description, goal, obstacle, outcome }) => ({
          title,
          description: description?.trim() || undefined,
          goal: goal?.trim() || undefined,
          obstacle: obstacle?.trim() || undefined,
          outcome: outcome?.trim() || undefined,
        })),
      })}>确认开场并创建故事库</button>
  </section>
}
