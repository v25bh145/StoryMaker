import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { useStore } from 'zustand'
import { shellRuntime, shellStore, type MenuItemView } from './shell'

export function ContextMenu(): ReactElement | null {
  const menu = useStore(shellStore, (state) => state.contextMenu)
  const ref = useRef<HTMLDivElement>(null)
  const [placement, setPlacement] = useState<{ x: number; y: number } | null>(null)
  const [active, setActive] = useState(-1)

  useEffect(() => {
    setPlacement(null)
    setActive(-1)
  }, [menu])

  useLayoutEffect(() => {
    if (!menu || !ref.current) return
    const rect = ref.current.getBoundingClientRect()
    setPlacement({
      x: Math.max(4, Math.min(menu.x, window.innerWidth - rect.width - 4)),
      y: Math.max(4, Math.min(menu.y, window.innerHeight - rect.height - 4)),
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const items = menu.entries.filter(
      (entry): entry is MenuItemView => entry.kind === 'item' && entry.enabled,
    )
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        shellRuntime.closeContextMenu()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (items.length === 0) return
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setActive((current) => {
          const next = current + direction
          if (next < 0) return items.length - 1
          if (next >= items.length) return 0
          return next
        })
        return
      }
      if (event.key === 'Enter' && active >= 0 && items[active]) {
        event.preventDefault()
        void shellRuntime.dispatchCommand(items[active].command, menu.args)
      }
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) {
        shellRuntime.closeContextMenu()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [menu, active])

  if (!menu) return null
  const enabledItems = menu.entries.filter(
    (entry): entry is MenuItemView => entry.kind === 'item' && entry.enabled,
  )
  let itemIndex = -1

  return (
    <div
      ref={ref}
      className="context-menu"
      style={{ left: placement?.x ?? menu.x, top: placement?.y ?? menu.y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.entries.map((entry) => {
        if (entry.kind === 'separator') return <div key={entry.id} className="context-separator" />
        itemIndex += 1
        const index = itemIndex
        const isActive = enabledItems[index] === entry && active === index
        return (
          <button
            key={entry.command}
            type="button"
            className={['context-item', isActive ? 'active' : '', entry.enabled ? '' : 'disabled']
              .filter(Boolean)
              .join(' ')}
            disabled={!entry.enabled}
            onMouseEnter={() => setActive(index)}
            onClick={() => {
              void shellRuntime.dispatchCommand(entry.command, menu.args)
            }}
          >
            <span>{entry.label}</span>
            {entry.accelerator ? <span className="context-accelerator">{entry.accelerator}</span> : null}
          </button>
        )
      })}
    </div>
  )
}
