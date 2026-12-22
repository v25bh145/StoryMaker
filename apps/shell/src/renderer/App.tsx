import { useCallback } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import { useStore } from 'zustand'
import { ContextMenu } from './ContextMenu'
import { PromptDialog } from './PromptDialog'
import { WindowFrame } from './WindowFrame'
import { shellRuntime, shellStore } from './shell'

/**
 * 拖动时跟着指针的小影子。
 *
 * 拖标签时它是那个标签的名字，拖文件时是文件名或「N 项」，下面一行写这次松手
 * 会发生什么（「移动到「文件夹A」」「在这里打开」）。它不参与命中，也从不吃
 * 指针事件。
 */
function DragGhost(): ReactElement | null {
  const drag = useStore(shellStore, (state) => state.drag)
  const tabs = useStore(shellStore, (state) => state.tabs)
  if (!drag || !drag.point) return null
  // 带文件的窗口被拖动时也有拖影：平时显示窗口标题，指针进了接收区才换成文件名。
  const carries = drag.mode === 'move' && (drag.files?.length ?? 0) > 0
  if (drag.mode !== 'tab' && drag.mode !== 'entries' && !carries) return null
  const entries = drag.mode === 'entries' || (carries && Boolean(drag.drop))
  const title = tabs[drag.sourceTabId ?? drag.tabId ?? '']?.title ?? ''
  const label = entries ? shellRuntime.entryGhostLabel() : title
  const hint = entries ? shellRuntime.entryDropHint() : null
  return (
    <div
      className={entries ? 'drag-ghost drag-ghost-entries' : 'drag-ghost'}
      style={{ left: drag.point.x + 12, top: drag.point.y + 12 }}
      aria-hidden="true"
    >
      <span className="drag-ghost-label">{label}</span>
      {hint ? <span className="drag-ghost-hint">{hint}</span> : null}
    </div>
  )
}

export function App(): ReactElement {
  const phase = useStore(shellStore, (state) => state.phase)
  const error = useStore(shellStore, (state) => state.error)
  const groups = useStore(shellStore, (state) => state.groups)
  const tabs = useStore(shellStore, (state) => state.tabs)
  const guides = useStore(shellStore, (state) => state.guides)
  const drag = useStore(shellStore, (state) => state.drag)
  const toast = useStore(shellStore, (state) => state.toast)
  const warnings = useStore(shellStore, (state) => state.warnings)

  const onDesktopPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) shellRuntime.clearFocus()
  }, [])

  const onDesktopContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    shellRuntime.openContextMenu(null, 'desktop', event.clientX, event.clientY)
  }, [])

  if (phase === 'loading') {
    return (
      <div className="splash">
        <div className="splash-mark">▦</div>
        <div className="splash-title">StoryMaker</div>
        <div className="splash-hint">正在装载插件…</div>
      </div>
    )
  }

  if (phase === 'error') {
    return (
      <div className="splash">
        <div className="splash-title">启动失败</div>
        <pre className="fatal-detail">{error}</pre>
      </div>
    )
  }

  // 顺序必须稳定：按 z 重排会让 React 移动 DOM 节点，而 iframe 一旦被移动
  // （哪怕只是同一父节点内 insertBefore）就会重新加载文档，插件界面整屏闪一下。
  // 叠放顺序由 zIndex 决定，不依赖 DOM 顺序。
  const ordered = Object.values(groups)

  return (
    <div
      className="desktop"
      onPointerDown={onDesktopPointerDown}
      onContextMenu={onDesktopContextMenu}
    >
      {ordered.map((group) => (
        <WindowFrame
          key={group.id}
          group={group}
          tabs={group.tabIds.map((id) => tabs[id]).filter((tab) => Boolean(tab))}
        />
      ))}

      {guides.map((guide, index) =>
        guide.axis === 'x' ? (
          <div
            key={`x-${index}-${guide.position}`}
            className="snap-guide snap-guide-x"
            style={{ left: guide.position }}
          />
        ) : (
          <div
            key={`y-${index}-${guide.position}`}
            className="snap-guide snap-guide-y"
            style={{ top: guide.position }}
          />
        ),
      )}

      {drag ? <div className="drag-overlay" /> : null}

      <DragGhost />

      {warnings.length > 0 ? (
        <div className="warning-strip" title={warnings.join('\n')}>
          {warnings.length} 条插件警告
        </div>
      ) : null}

      <ContextMenu />

      <PromptDialog />

      {toast ? (
        <button
          type="button"
          className={toast.kind === 'error' ? 'toast toast-error' : 'toast'}
          onClick={() => shellRuntime.dismissToast()}
        >
          {toast.message}
        </button>
      ) : null}
    </div>
  )
}
