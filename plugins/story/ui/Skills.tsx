import { useEffect, useId, useState } from 'react'
import { messageOf, sdk } from './api'

const textFile = (path: string) => /\.(md|txt)$/i.test(path)

export function useSkillDrop() {
  useEffect(() => {
    const find = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('[data-skill-drop]')
    const offHit = sdk.onDropHit(({ x, y, entries }) => {
      const target = find(x, y)
      if (!target) return null
      const accept = !target.disabled && entries.every((entry) => entry.kind === 'file' && textFile(entry.path))
      return { zone: 'plugin', targetId: target.id, accept, hint: accept ? '添加技能文件' : '请选择可添加的 Markdown 或纯文本文件' }
    })
    const offAccept = sdk.onDropAccept(({ targetId, entries }) => {
      const target = targetId && document.getElementById(targetId) as HTMLButtonElement | null
      if (!target || target.disabled) return { ok: false, reason: '技能文件选择器暂不可用' }
      target.dispatchEvent(new CustomEvent('skill-files', { detail: entries.map((entry) => entry.path) }))
      return { ok: true }
    })
    const dragOver = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files') || !find(event.clientX, event.clientY)) return
      event.preventDefault()
      sdk.beginExternalDrag()
    }
    window.addEventListener('dragover', dragOver)
    return () => { offHit(); offAccept(); window.removeEventListener('dragover', dragOver) }
  }, [])
}

export function SkillPicker({ value, onChange, disabled }: { value: string[]; onChange: (paths: string[]) => void; disabled?: boolean }) {
  const [error, setError] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [selectedHistory, setSelectedHistory] = useState<string[]>([])
  const id = useId()
  const addPaths = (paths: string[]) => {
    const supported = paths.filter(textFile)
    const next = [...new Set([...value, ...supported])]
    setError(next.length > 8 ? '最多选择 8 项技能' : supported.length < paths.length ? '支持 Markdown 或纯文本文件' : '')
    const accepted = next.slice(0, 8)
    onChange(accepted)
    void sdk.request<string[]>('main', 'story.skills.remember', { paths: supported.filter((path) => accepted.includes(path)) })
      .then(setHistory).catch((cause) => setError(messageOf(cause)))
  }
  useEffect(() => {
    const button = document.getElementById(id)
    const onFiles = (event: Event) => addPaths((event as CustomEvent<string[]>).detail)
    button?.addEventListener('skill-files', onFiles)
    return () => button?.removeEventListener('skill-files', onFiles)
  }, [id, value, onChange])
  const add = async () => {
    try {
      const picked = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: '选择技能文件', filters: [{ name: '文本', extensions: ['md', 'txt'] }],
      }, { timeoutMs: 300_000 })
      if (picked?.length) addPaths(picked)
    } catch (cause) { setError(messageOf(cause)) }
  }
  return <details className="skill-picker" open={value.length > 0 || undefined} onToggle={(event) => {
    if (event.currentTarget.open) void sdk.request<string[]>('main', 'story.skills.history').then(setHistory).catch((cause) => setError(messageOf(cause)))
  }}>
    <summary>提示技能 {value.length > 0 ? `· ${value.length} 项` : ''}</summary>
    <div className="skill-items">{value.map((path) => <div key={path} title={path}>
      <span>{path.split(/[\\/]/).slice(-2).join(' / ')}</span>
      <button type="button" disabled={disabled} aria-label={`移除技能 ${path.split(/[\\/]/).at(-1)}`}
        onClick={() => onChange(value.filter((item) => item !== path))}>移除</button>
    </div>)}</div>
    <button type="button" id={id} data-skill-drop disabled={disabled || value.length >= 8} onClick={() => void add()}>选择技能文件…</button>
    <span className="muted skill-drop-hint">也可拖入 .md 或 .txt 文件</span>
    {history.some((path) => !value.includes(path)) && <details className="skill-history" onToggle={(event) => {
      if (event.currentTarget.open) void sdk.request<string[]>('main', 'story.skills.history').then(setHistory).catch((cause) => setError(messageOf(cause)))
    }}>
      <summary>历史技能</summary>
      <div className="skill-history-list">
        {history.filter((path) => !value.includes(path)).map((path) => <label key={path} title={path}>
          <input type="checkbox" disabled={disabled || value.length >= 8} checked={selectedHistory.includes(path)}
            onChange={(event) => setSelectedHistory((current) => event.target.checked ? [...current, path] : current.filter((item) => item !== path))} />
          {path.split(/[\\/]/).slice(-2).join(' / ')}
        </label>)}
      </div>
      <button type="button" disabled={disabled || !selectedHistory.length || value.length >= 8} onClick={() => {
        addPaths(selectedHistory.filter((path) => history.includes(path)))
        setSelectedHistory([])
      }}>添加所选历史技能</button>
    </details>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </details>
}
