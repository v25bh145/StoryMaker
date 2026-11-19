import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { useStore } from 'zustand'
import { shellRuntime, shellStore } from './shell'

/**
 * 单行输入的模态框。
 *
 * 原生 dialog 没有文本输入（prompt 在 Electron 里也不可用），所以重命名这类
 * 需要打字的地方用这层自己画：Enter 提交、Esc 取消、点遮罩取消。
 */
export function PromptDialog(): ReactElement | null {
  const prompt = useStore(shellStore, (state) => state.prompt)
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!prompt) return
    setValue(prompt.value)
    const timer = window.setTimeout(() => inputRef.current?.select(), 0)
    return () => window.clearTimeout(timer)
  }, [prompt])

  if (!prompt) return null

  const submit = (): void => {
    if (!value.trim()) return
    shellRuntime.resolvePrompt(value)
  }

  return (
    <div
      className="prompt-shield"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) shellRuntime.resolvePrompt(null)
      }}
    >
      <form
        className="prompt-dialog"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') shellRuntime.resolvePrompt(null)
        }}
      >
        <h2 className="prompt-title">{prompt.title}</h2>
        <label className="prompt-label">
          {prompt.label}
          <input
            ref={inputRef}
            className="prompt-input"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoFocus
          />
        </label>
        <div className="prompt-actions">
          <button type="button" className="prompt-button" onClick={() => shellRuntime.resolvePrompt(null)}>
            取消
          </button>
          <button type="submit" className="prompt-button prompt-button-primary" disabled={!value.trim()}>
            确定
          </button>
        </div>
      </form>
    </div>
  )
}
