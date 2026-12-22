import { useLayoutEffect, useRef, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useStoryLocale } from './locale'

export type MenuPoint = { x: number; y: number }
type MenuAction = { label: string; run: () => void; danger?: boolean; icon?: string }

export function annotationMenuPoint(event: MouseEvent): MenuPoint {
  event.preventDefault()
  event.stopPropagation()
  // Keyboard context menus can arrive without a pointer position.
  if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY }
  const bounds = event.currentTarget.getBoundingClientRect()
  return { x: bounds.left, y: bounds.bottom }
}

export function AnnotationMenu({ point, actions, onClose }: { point: MenuPoint; actions: MenuAction[]; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null)
  const t = useStoryLocale()
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const element = menu.current!
    const previous = document.activeElement
    element.style.left = `${Math.max(6, Math.min(point.x, window.innerWidth - element.offsetWidth - 6))}px`
    element.style.top = `${Math.max(6, Math.min(point.y, window.innerHeight - element.offsetHeight - 6))}px`
    element.querySelector('button')?.focus({ preventScroll: true })
    const dismiss = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) close.current()
    }
    const resize = () => close.current()
    document.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('resize', resize)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('resize', resize)
      if (element.contains(document.activeElement) && previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    }
  }, [point])

  return createPortal(<div ref={menu} className="annotation-menu" role="menu" aria-label={t('批注操作', 'Annotation actions')}
    onContextMenu={(event) => event.preventDefault()} onClick={(event) => event.stopPropagation()}
    onKeyDown={(event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.stopPropagation()
        if (event.key === 'Escape') event.preventDefault()
        onClose()
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        const items = [...event.currentTarget.querySelectorAll('button')]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length
        items[next]?.focus()
      }
    }}>
    {actions.map(({ label, run, danger, icon }) => <button key={label} role="menuitem" type="button" className={danger ? 'danger' : undefined}
      onClick={() => { onClose(); run() }}>
      <span aria-hidden="true" data-symbol={icon ?? (danger ? '×' : '✎')} />{label}
    </button>)}
  </div>, document.body)
}
