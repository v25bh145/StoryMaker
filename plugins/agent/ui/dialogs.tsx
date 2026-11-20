import { useEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'

export function Modal(props: {
  title: string
  children: ReactNode
  footer?: ReactNode
  onClose?: () => void
  wide?: boolean
}): ReactElement {
  const { title, children, footer, onClose, wide } = props
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="modal-mask" onPointerDown={(event) => {
      if (event.target === event.currentTarget) onClose?.()
    }}>
      <div className={`modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-label={title}>
        <header className="modal-head">
          <h2>{title}</h2>
          {onClose ? (
            <button type="button" className="icon-button" title="关闭" onClick={onClose}>
              ×
            </button>
          ) : null}
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>
  )
}

export function PromptDialog(props: {
  title: string
  label: string
  value: string
  placeholder?: string
  onSubmit: (value: string) => void
  onCancel: () => void
}): ReactElement {
  const [value, setValue] = useState(props.value)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const submit = (): void => {
    props.onSubmit(value.trim())
  }

  return (
    <Modal
      title={props.title}
      onClose={props.onCancel}
      footer={
        <>
          <button type="button" className="button" onClick={props.onCancel}>
            取消
          </button>
          <button type="button" className="button button-primary" onClick={submit} disabled={!value.trim()}>
            确定
          </button>
        </>
      }
    >
      <label className="field">
        <span>{props.label}</span>
        <input
          ref={inputRef}
          value={value}
          placeholder={props.placeholder}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      </label>
    </Modal>
  )
}
