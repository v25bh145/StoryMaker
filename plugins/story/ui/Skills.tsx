import { useEffect, useState } from 'react'
import { messageOf, sdk } from './api'

interface Skill { name: string; path: string }

export function SkillPicker({ value, onChange, disabled }: { value: string[]; onChange: (paths: string[]) => void; disabled?: boolean }) {
  const [skills, setSkills] = useState<Skill[]>([])
  const [extra, setExtra] = useState<Skill[]>([])
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!expanded) return
    let current = true
    void sdk.request<{ skills: Skill[] }>('plugin:agent', 'agent.skills.list', {}, { timeoutMs: 2500 })
      .then((result) => { if (current) setSkills(result.skills ?? []) }).catch(() => undefined)
    return () => { current = false }
  }, [expanded])
  const add = async () => {
    try {
      const picked = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: '选择技能文件', filters: [{ name: 'Markdown', extensions: ['md'] }],
      }, { timeoutMs: 300_000 })
      if (!picked?.length) return
      setExtra((current) => [...current, ...picked.filter((path) => !current.some((item) => item.path === path))
        .map((path) => ({ name: path.split(/[\\/]/).slice(-2).join(' / '), path }))])
      onChange([...new Set([...value, ...picked])].slice(0, 8))
    } catch (cause) { setError(messageOf(cause)) }
  }
  const choices = new Map([...skills, ...extra].map((item) => [item.path, item.name]))
  return <details className="skill-picker" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>提示技能 {value.length > 0 ? `· ${value.length} 项` : ''}</summary>
    <div className="skill-items">
      {[...choices].map(([path, name]) => <label key={path}><input type="checkbox" checked={value.includes(path)}
        disabled={disabled || (value.length >= 8 && !value.includes(path))}
        onChange={(event) => onChange(event.target.checked ? [...value, path] : value.filter((item) => item !== path))} />{name}</label>)}
    </div>
    <button type="button" disabled={disabled || value.length >= 8} onClick={() => void add()}>选择技能文件…</button>
    {error && <p className="error-text">{error}</p>}
  </details>
}
