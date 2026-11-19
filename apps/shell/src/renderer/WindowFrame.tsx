import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import type { ResizeHandle } from '@storymaker/framework'
import type { Rect } from '@storymaker/manifest'
import { shellRuntime, shellStore, TITLEBAR_HEIGHT, type GroupView, type TabView } from './shell'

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

/**
 * 一个标签的 iframe。非活跃标签用 hidden 关掉而不是卸载：
 * 卸载会让插件重新加载、丢掉界面状态，切回来还得重新握手。
 */
function TabFrame({ tab, active }: { tab: TabView; active: boolean }): ReactElement {
  const frameRef = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    const frame = frameRef.current
    if (frame) shellRuntime.attachFrame(tab.id, frame)
    return () => {
      if (frame) shellRuntime.detachFrame(tab.id, frame)
    }
  }, [tab.id])

  return (
    <iframe
      ref={frameRef}
      className="window-frame"
      data-tab-id={tab.id}
      hidden={!active}
      title={tab.title}
      src={tab.url}
      sandbox="allow-scripts allow-same-origin allow-forms"
      onLoad={() => shellRuntime.frameLoaded(tab.id)}
    />
  )
}

export function WindowFrame({ group, tabs }: { group: GroupView; tabs: TabView[] }): ReactElement {
  const focused = useStore(shellStore, (state) => state.focusedId === group.id)
  const mergeTarget = useStore(shellStore, (state) => state.drag?.merge ?? null)
  const draggingTabId = useStore(shellStore, (state) => state.drag?.tabId ?? null)
  const isDropTarget = mergeTarget?.groupId === group.id
  const mergeIndex = isDropTarget ? mergeTarget!.index : null
  const stripRef = useRef<HTMLDivElement>(null)
  const [insertLeft, setInsertLeft] = useState<number | null>(null)
  const active = tabs.find((tab) => tab.id === group.activeTabId) ?? tabs[0]
  if (!active) {
    // 组里一个标签都没有时不该渲染；留个占位避免崩溃。
    return <section className="window" data-window-id={group.id} hidden />
  }
  // 投放目标即使只有一个标签也要把标签条亮出来，插入线才有地方画。
  const showStrip = tabs.length > 1 || isDropTarget
  const maximized = group.displayState === 'maximized'
  const dirty = active.context['focus.dirty'] === true

  /**
   * 按住标签拖动：往别组标题栏放就迁进去，往桌面空白放就拆成独立窗口。
   * 落在别的窗口身上又不算标题栏时直接放弃，避免凭空多出一层重叠窗口。
   */
  const startTabDrag = (tabId: string) => (event: React.PointerEvent<HTMLButtonElement>) => {
    // 只认左键：右键要留给标签菜单，起拖会把整屏遮住、菜单事件也落不到标签上。
    if (event.button !== 0) return
    event.stopPropagation()
    // 按下即激活：拖动时整屏会盖一层 drag-overlay，click 事件落不到标签上，
    // 所以不能指望 onClick 来完成切换。
    shellRuntime.activateTab(tabId)
    const onMove = (moveEvent: PointerEvent): void => {
      shellRuntime.setMergeTarget(
        shellRuntime.mergeTargetAt(moveEvent.clientX, moveEvent.clientY, group.id),
      )
    }
    const onUp = (upEvent: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const target = shellRuntime.store.getState().drag?.merge ?? null
      if (target) {
        shellRuntime.moveTab(tabId, target.groupId, target.index)
        return
      }
      if (!shellRuntime.groupAt(upEvent.clientX, upEvent.clientY)) {
        shellRuntime.splitTab(tabId, upEvent.clientX, upEvent.clientY)
        return
      }
      shellRuntime.cancelDrag()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    shellRuntime.setDrag({ windowId: group.id, mode: 'tab', handle: null, tabId, merge: null })
  }

  useLayoutEffect(() => {
    const strip = stripRef.current
    if (!strip || mergeIndex === null) {
      setInsertLeft(null)
      return
    }
    const elements = Array.from(strip.querySelectorAll<HTMLElement>('.window-tab'))
    if (elements.length === 0) {
      setInsertLeft(4)
      return
    }
    const base = strip.getBoundingClientRect().left
    const reference = elements[Math.min(mergeIndex, elements.length - 1)]!
    const rect = reference.getBoundingClientRect()
    setInsertLeft((mergeIndex >= elements.length ? rect.right : rect.left) - base - 1)
  }, [mergeIndex, tabs.length])

  const startInteraction = (mode: 'move' | 'resize', handle: ResizeHandle | null) => (
    event: ReactPointerEvent,
  ): void => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    shellRuntime.focusWindow(group.id)
    const origin =
      mode === 'move'
        ? shellRuntime.beginMove(group.id, event.clientX, event.clientY) ?? group.geometry
        : group.geometry
    shellRuntime.setDrag({ windowId: group.id, mode, handle })
    const startX = event.clientX
    const startY = event.clientY
    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (mode === 'move') {
        const result = shellRuntime.snapMoveRect(group.id, {
          ...origin,
          x: origin.x + dx,
          y: origin.y + dy,
        })
        shellRuntime.applyRect(group.id, result.rect, result.guides)
        shellRuntime.setMergeTarget(
          shellRuntime.mergeTargetAt(moveEvent.clientX, moveEvent.clientY, group.id),
        )
      } else if (handle) {
        const result = shellRuntime.snapResizeRect(
          group.id,
          resizeRect(origin, handle, dx, dy),
          handle,
        )
        shellRuntime.applyRect(group.id, result.rect, result.guides)
      }
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const pending = shellRuntime.store.getState().drag?.merge ?? null
      if (mode === 'move' && pending && pending.groupId !== group.id) {
        shellRuntime.mergeGroup(group.id, pending.groupId, pending.index)
        return
      }
      shellRuntime.commitInteraction(group.id)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const onTitlebarContextMenu = (event: ReactMouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    shellRuntime.openContextMenu(active, 'window', event.clientX, event.clientY)
  }

  return (
    <section
      className={[
        'window',
        focused ? 'window-focused' : '',
        maximized ? 'window-maximized' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        left: group.geometry.x,
        top: group.geometry.y,
        width: group.geometry.width,
        height: group.geometry.height,
        zIndex: group.z + 1,
      }}
      data-window-id={group.id}
      data-group-id={group.id}
      onPointerDown={() => {
        if (!focused) shellRuntime.focusWindow(group.id)
      }}
    >
      <header
        className={isDropTarget ? 'window-titlebar window-titlebar-drop' : 'window-titlebar'}
        style={{ height: TITLEBAR_HEIGHT }}
        onPointerDown={startInteraction('move', null)}
        onDoubleClick={() => shellRuntime.toggleMaximize(group.id)}
        onContextMenu={onTitlebarContextMenu}
      >
        <div className="window-title">
          <span className={dirty ? 'window-title-text dirty' : 'window-title-text'}>
            {active.title}
            {dirty ? ' •' : ''}
          </span>
          <span className="window-kind">{active.typeId}</span>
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
              shellRuntime.toggleMaximize(group.id)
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
              void shellRuntime.closeWindow(group.id)
            }}
          >
            ✕
          </button>
        </div>
      </header>
      {showStrip ? (
        <div className="window-tabs" role="tablist" aria-label="窗口标签" ref={stripRef}>
          {tabs.map((tab) => {
            const isActive = tab.id === active.id
            const tabDirty = tab.context['focus.dirty'] === true
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={[
                  'window-tab',
                  isActive ? 'window-tab-active' : '',
                  draggingTabId === tab.id ? 'window-tab-dragging' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-tab-id={tab.id}
                title={tab.title}
                onPointerDown={startTabDrag(tab.id)}
                onClick={() => shellRuntime.activateTab(tab.id)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  shellRuntime.openTabMenu(tab.id, event.clientX, event.clientY)
                }}
              >
                <span className="window-tab-title">{tab.title}</span>
                <span className="window-kind">{tab.typeId}</span>
                {tabDirty ? <span className="window-tab-dirty">•</span> : null}
              </button>
            )
          })}
          {insertLeft !== null ? (
            <span className="window-tab-insert" style={{ left: insertLeft }} aria-hidden="true" />
          ) : null}
        </div>
      ) : null}
      <div className="window-body">
        {tabs.map((tab) => (
          <TabFrame key={tab.id} tab={tab} active={tab.id === active.id} />
        ))}
      </div>
      {active.resizable && !maximized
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
