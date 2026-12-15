import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react'
import { useStore } from 'zustand'
import { menuLabel, shortcutLabel } from './menu'
import { shellRuntime, shellStore, type MenuItemView } from './shell'

function menuIcon(command: string) {
  const icons: [RegExp, string][] = [
    [/close-right/i, '⇥'],
    [/close-left/i, '⇤'],
    [/close|delete|remove/i, '×'],
    [/copy/i, '⧉'],
    [/paste/i, '▣'],
    [/rename|edit/i, '✎'],
    [/open|show|reveal/i, '↗'],
    [/new|add|create/i, '＋'],
    [/refresh|reload/i, '↻'],
    [/save/i, '⇩'],
    [/undo/i, '↶'],
    [/redo/i, '↷'],
  ]
  return icons.find(([pattern]) => pattern.test(command))?.[1]
}

export function ContextMenu(): ReactElement | null {
  const locale = useStore(shellStore, (state) => state.locale)
  const menu = useStore(shellStore, (state) => state.contextMenu)
  const ref = useRef<HTMLDivElement>(null)
  const [placement, setPlacement] = useState<{ x: number; y: number } | null>(null)
  const [active, setActive] = useState(-1)

  // 重置必须也走 layout effect：否则它会在这个测量 effect 之后才跑，把刚算好的位置清空，
  // 菜单就停在未夹取的原始坐标上（贴边右键时会被视口裁掉）。
  useLayoutEffect(() => {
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
  }, [menu, locale])

  useEffect(() => {
    if (!menu) return
    const items = menu.entries.filter((entry): entry is MenuItemView => entry.kind === 'item' && entry.enabled)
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
  const enabledItems = menu.entries.filter((entry): entry is MenuItemView => entry.kind === 'item' && entry.enabled)
  let itemIndex = -1

  /** 菜单外的任何一次按下：吃掉这次点击，只收起菜单。 */
  const dismiss = (event: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    shellRuntime.closeContextMenu()
  }

  return (
    <>
      {/* 遮罩盖住窗口、插件 iframe 与桌面：点到哪儿都收起菜单，也不会穿透去触发被盖住的控件。
          iframe 里的点击不会冒泡到外层文档，只有这层遮罩能接住它们。 */}
      <div className="context-shield" onPointerDown={dismiss} onContextMenu={dismiss} />
      <div
        ref={ref}
        className="context-menu"
        style={{ left: placement?.x ?? menu.x, top: placement?.y ?? menu.y }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {menu.entries.map((entry) => {
          if (entry.kind === 'separator') return <div key={entry.id} className="context-separator" />
          if (entry.enabled) itemIndex += 1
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
              onMouseEnter={() => setActive(entry.enabled ? index : -1)}
              onClick={() => {
                void shellRuntime.dispatchCommand(entry.command, menu.args)
              }}
            >
              <span aria-hidden="true" className="context-icon" data-symbol={menuIcon(entry.command)} />
              <span>{menuLabel(entry.label, locale)}</span>
              {entry.accelerator ? (
                <span className="context-accelerator">{shortcutLabel(entry.accelerator)}</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </>
  )
}
