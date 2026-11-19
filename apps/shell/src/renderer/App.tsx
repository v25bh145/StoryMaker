import { useCallback } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import { useStore } from 'zustand'
import { ContextMenu } from './ContextMenu'
import { PromptDialog } from './PromptDialog'
import { WindowFrame } from './WindowFrame'
import { shellRuntime, shellStore } from './shell'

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
