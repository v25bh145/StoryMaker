import { useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import type { ResizeHandle } from '@storymaker/framework'
import type { Rect } from '@storymaker/manifest'
import { shellRuntime, TITLEBAR_HEIGHT, type WindowView } from './shell'

const HANDLES: ResizeHandle[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

function resizeRect(origin: Rect, handle: ResizeHandle, dx: number, dy: number): Rect {
  const next = { ...origin }
  if (handle.includes('e')) next.width = origin.width + dx
  if (handle.includes('s')) next.height = origin.height + dy
  if (handle.includes('w')) {
    next.x = origin.x + dx
    next.width = origin.width - dx
  }
  if (handle.includes('n')) {
    next.y = origin.y + dy
    next.height = origin.height - dy
  }
  return next
}

export function WindowFrame({ view }: { view: WindowView }): ReactElement {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const maximized = view.displayState === 'maximized'
  const dirty = view.context['focus.dirty'] === true

  useEffect(() => {
    const frame = frameRef.current
    if (frame) shellRuntime.attachFrame(view.id, frame)
    return () => {
      if (frame) shellRuntime.detachFrame(view.id, frame)
    }
  }, [view.id])

  const startInteraction = (mode: 'move' | 'resize', handle: ResizeHandle | null) => (
    event: ReactPointerEvent,
  ): void => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    shellRuntime.focusWindow(view.id)
    const origin =
      mode === 'move'
        ? shellRuntime.beginMove(view.id, event.clientX, event.clientY) ?? view.geometry
        : view.geometry
    shellRuntime.setDrag({ windowId: view.id, mode, handle })
    const startX = event.clientX
    const startY = event.clientY
    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (mode === 'move') {
        const result = shellRuntime.snapMoveRect(view.id, {
          ...origin,
          x: origin.x + dx,
          y: origin.y + dy,
        })
        shellRuntime.applyRect(view.id, result.rect, result.guides)
      } else if (handle) {
        const result = shellRuntime.snapResizeRect(
          view.id,
          resizeRect(origin, handle, dx, dy),
          handle,
        )
        shellRuntime.applyRect(view.id, result.rect, result.guides)
      }
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      shellRuntime.commitInteraction(view.id)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const onTitlebarContextMenu = (event: ReactMouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    shellRuntime.openContextMenu(view, 'window', event.clientX, event.clientY)
  }

  return (
    <section
      className={[
        'window',
        view.focused ? 'window-focused' : '',
        maximized ? 'window-maximized' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        left: view.geometry.x,
        top: view.geometry.y,
        width: view.geometry.width,
        height: view.geometry.height,
        zIndex: view.z + 1,
      }}
      data-window-id={view.id}
      onPointerDown={() => {
        if (!view.focused) shellRuntime.focusWindow(view.id)
      }}
    >
      <header
        className="window-titlebar"
        style={{ height: TITLEBAR_HEIGHT }}
        onPointerDown={startInteraction('move', null)}
        onDoubleClick={() => shellRuntime.toggleMaximize(view.id)}
        onContextMenu={onTitlebarContextMenu}
      >
        <div className="window-title">
          <span className={dirty ? 'window-title-text dirty' : 'window-title-text'}>
            {view.title}
            {dirty ? ' •' : ''}
          </span>
          <span className="window-kind">{view.typeId}</span>
        </div>
        <div className="window-controls">
          <button
            type="button"
            className="window-control"
            title={maximized ? '还原' : '最大化'}
            aria-label={maximized ? '还原' : '最大化'}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              shellRuntime.toggleMaximize(view.id)
            }}
          >
            {maximized ? '❐' : '□'}
          </button>
          <button
            type="button"
            className="window-control window-close"
            title="关闭"
            aria-label="关闭"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              void shellRuntime.closeWindow(view.id)
            }}
          >
            ✕
          </button>
        </div>
      </header>
      <div className="window-body">
        <iframe
          ref={frameRef}
          title={view.title}
          src={view.url}
          sandbox="allow-scripts allow-same-origin allow-forms"
          onLoad={() => shellRuntime.frameLoaded(view.id)}
        />
      </div>
      {view.resizable && !maximized
        ? HANDLES.map((handle) => (
            <div
              key={handle}
              className={`resize-handle resize-${handle}`}
              onPointerDown={startInteraction('resize', handle)}
            />
          ))
        : null}
    </section>
  )
}
