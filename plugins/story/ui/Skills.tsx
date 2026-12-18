import { useStoryLocale } from './locale'
import { useCallback, useEffect, useId, useState } from 'react'
import { messageOf, sdk } from './api'

const textFile = (path: string) => /\.(md|txt)$/i.test(path)
const fileName = (path: string) => path.split(/[\\/]/).at(-1)
const fileLabel = (path: string) => path.split(/[\\/]/).slice(-2).join(' / ')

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
  const t = useStoryLocale()
  const [error, setError] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [selectedHistory, setSelectedHistory] = useState<string[]>([])
  const id = useId()
  const applyHistory = useCallback((paths: string[]) => {
    setHistory(paths)
    setSelectedHistory((selected) => selected.filter((path) => paths.includes(path)))
  }, [])
  useEffect(() => sdk.onEvent('story.skills.changed', (payload) => {
    if (Array.isArray(payload)) applyHistory(payload)
  }), [applyHistory])
  const historyToAdd = selectedHistory.filter((path) => history.includes(path) && !value.includes(path))
  const refreshHistory = () => {
    void sdk.request<string[]>('main', 'story.skills.history').then(applyHistory).catch((cause) => setError(messageOf(cause)))
  }
  const forget = async (path: string) => {
    setError('')
    try {
      applyHistory(await sdk.request<string[]>('main', 'story.skills.forget', { path }))
    } catch (cause) { setError(messageOf(cause)) }
  }
  const addPaths = (paths: string[]) => {
    const supported = paths.filter(textFile)
    const next = [...new Set([...value, ...supported])]
    setError(next.length > 8 ? '最多选择 8 项技能' : supported.length < paths.length ? '支持 Markdown 或纯文本文件' : '')
    const accepted = next.slice(0, 8)
    onChange(accepted)
    void sdk.request<string[]>('main', 'story.skills.remember', { paths: supported.filter((path) => accepted.includes(path)) })
      .then(applyHistory).catch((cause) => setError(messageOf(cause)))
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
        title: t('选择技能文件', 'Choose Skill Files'), filters: [{ name: t('文本', 'Text'), extensions: ['md', 'txt'] }],
      }, { timeoutMs: 300_000 })
      if (picked?.length) addPaths(picked)
    } catch (cause) { setError(messageOf(cause)) }
  }
  return <details className="skill-picker" open={value.length > 0 || undefined} onToggle={(event) => {
    if (event.currentTarget.open) refreshHistory()
  }}>
    <summary>{t('提示技能', 'Prompt Skills')} {value.length > 0 ? String(value.length) : ''}</summary>
    <div className="skill-items">{value.map((path) => <div key={path} title={path}>
      <span>{fileLabel(path)}</span>
      <button type="button" disabled={disabled} aria-label={t(`移除技能 ${fileName(path)}`, `Remove skill ${fileName(path)}`)}
        onClick={() => onChange(value.filter((item) => item !== path))}>{t('移除', 'Remove')}</button>
    </div>)}</div>
    <button type="button" id={id} data-skill-drop disabled={disabled || value.length >= 8} onClick={() => void add()}>{t('选择技能文件…', 'Choose Skill Files…')}</button>
    <span className="muted skill-drop-hint">{t('也可拖入 .md 或 .txt 文件', 'You can also drop .md or .txt files here')}</span>
    {history.length > 0 && <details className="skill-history" onToggle={(event) => {
      if (event.currentTarget.open) refreshHistory()
    }}>
      <summary>{t('历史技能', 'Recent Skills')}</summary>
      <div className="skill-history-list">
        {history.map((path) => {
          const active = value.includes(path)
          return <div key={path} title={path}>
            <label>
              <input type="checkbox" disabled={disabled || active || value.length >= 8} checked={active || selectedHistory.includes(path)}
                onChange={(event) => setSelectedHistory((current) => event.target.checked ? [...current, path] : current.filter((item) => item !== path))} />
              {fileLabel(path)}
            </label>
            <button type="button" disabled={disabled} aria-label={t(`删除历史技能 ${fileName(path)}`, `Delete recent skill ${fileName(path)}`)} onClick={() => void forget(path)}>{t('删除', 'Delete')}</button>
          </div>
        })}
      </div>
      <button type="button" disabled={disabled || !historyToAdd.length || value.length >= 8} onClick={() => {
        addPaths(historyToAdd)
        setSelectedHistory([])
      }}>{t('添加所选历史技能', 'Add Selected Skills')}</button>
    </details>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </details>
}
