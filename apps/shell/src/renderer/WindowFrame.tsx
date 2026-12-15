import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import { sharesEdge, touchingEdges, type ResizeHandle } from '@storymaker/framework'
import type { Rect } from '@storymaker/manifest'
import { menuLabel, shortcutLabel, windowKeys } from './menu'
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
function TabFrame({ tab, active, selected = active }: { tab: TabView; active: boolean; selected?: boolean }): ReactElement {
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
      data-active-tab={selected ? 'true' : undefined}
      hidden={!active}
      style={shellRuntime.isSettingsPage(tab.typeId) ? { height: tab.contentHeight ?? 160 } : undefined}
      title={tab.title}
      src={tab.url}
      sandbox="allow-scripts allow-same-origin allow-forms"
      onLoad={() => shellRuntime.frameLoaded(tab.id)}
    />
  )
}

export function WindowFrame({ group, tabs }: { group: GroupView; tabs: TabView[] }): ReactElement {
  const focused = useStore(shellStore, (state) => state.focusedId === group.id)
  const locale = useStore(shellStore, (state) => state.locale)
  const settingsSection = useStore(shellStore, (state) => state.settingsSection)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const desktop = useStore(shellStore, (state) => state.desktop)
  const allGroups = useStore(shellStore, (state) => state.groups)
  const mergeTarget = useStore(shellStore, (state) => state.drag?.merge ?? null)
  const draggingTabId = useStore(shellStore, (state) => state.drag?.tabId ?? null)
  const dropGroupId = useStore(shellStore, (state) =>
    state.drag?.mode === 'entries' && state.drag.drop?.kind === 'group'
      ? state.drag.drop.groupId
      : null,
  )
  const isDropTarget = mergeTarget?.groupId === group.id || dropGroupId === group.id
  // 只有「拖标签到这里」才有插入位；拖文件过来时 mergeTarget 是空的。
  const mergeIndex = mergeTarget && mergeTarget.groupId === group.id ? mergeTarget.index : null
  const settingsPanels = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  // 双击自己判：标题栏一按下就会盖一层 drag-overlay，第二次点击常常落在遮罩上，
  // 浏览器派发的 dblclick 到不了 React 的 onDoubleClick。
  const pressRef = useRef<{ time: number; x: number; y: number } | null>(null)
  const [insertLeft, setInsertLeft] = useState<number | null>(null)
  const active = tabs.find((tab) => tab.id === group.activeTabId) ?? tabs[0]
  if (!active) {
    // 组里一个标签都没有时不该渲染；留个占位避免崩溃。
    return <section className="window" data-window-id={group.id} hidden />
  }
  // 投放目标即使只有一个标签也要把标签条亮出来，插入线才有地方画。
  const settingsRoot = tabs.find((tab) => tab.typeId === 'settings')
  const settingsActive = Boolean(settingsRoot && shellRuntime.isSettingsPage(active.typeId))
  const stripTabs = tabs.filter((tab) => tab === settingsRoot || !shellRuntime.isSettingsPage(tab.typeId))
  const showStrip = Boolean(settingsRoot) || stripTabs.length > 1 || isDropTarget
  const panels = tabs.filter((tab) => shellRuntime.isSettingsPage(tab.typeId))
    .sort((a, b) => Number(b === settingsRoot) - Number(a === settingsRoot) ||
      shellRuntime.settingsPanel(a.typeId).order - shellRuntime.settingsPanel(b.typeId).order)
  const displayTitle = (tab: TabView) => {
    const type = shellRuntime.registry.windowTypes.find((entry) => entry.id === tab.typeId)
    return tab.title === type?.title ? menuLabel(tab.title, locale) : tab.title
  }
  const maximized = group.displayState === 'maximized'
  const dirty = active.context['focus.dirty'] === true
  // 插件报过「引用的文件不在了」：标题加后缀并划掉，但窗口不动——文件可能只是
  // 被拖走了，用户还可能从废纸篓里拿回来。
  const missing = active.context['file.missing'] === true

  /** 同一处 350ms 内再按一次算双击。 */
  const isDoublePress = (event: React.PointerEvent<Element>): boolean => {
    const last = pressRef.current
    const double =
      last !== null &&
      event.timeStamp - last.time < 350 &&
      Math.abs(event.clientX - last.x) < 6 &&
      Math.abs(event.clientY - last.y) < 6
    pressRef.current = double ? null : { time: event.timeStamp, x: event.clientX, y: event.clientY }
    return double
  }

  /**
   * 按住标签拖动：往别组标题栏放就迁进去，往桌面空白放就拆成独立窗口。
   * 落在别的窗口身上又不算标题栏时直接放弃，避免凭空多出一层重叠窗口。
   */
  const startTabDrag = (tabId: string) => (event: React.PointerEvent<HTMLElement>) => {
    // 只认左键：右键要留给标签菜单，起拖会把整屏遮住、菜单事件也落不到标签上。
    if (event.button !== 0) return
    event.stopPropagation()
    // 按下即激活：拖动时整屏会盖一层 drag-overlay，click 事件落不到标签上，
    // 所以不能指望 onClick 来完成切换。
    shellRuntime.activateTab(tabId)
    const onMove = (moveEvent: PointerEvent): void => {
      shellRuntime.setDragPoint(moveEvent.clientX, moveEvent.clientY)
      shellRuntime.setMergeTarget(
        shellRuntime.mergeTargetAt(moveEvent.clientX, moveEvent.clientY, group.id, { allowSource: true }),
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
    shellRuntime.setDrag({
      windowId: group.id,
      mode: 'tab',
      handle: null,
      tabId,
      merge: null,
      point: { x: event.clientX, y: event.clientY },
    })
  }

  useLayoutEffect(() => {
    if (settingsPanels.current) settingsPanels.current.scrollTop = 0
  }, [settingsSection])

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
    if (mode === 'move' && isDoublePress(event)) {
      shellRuntime.zoomWindow(group.id, event.clientX, event.clientY)
      return
    }
    // 最大化窗口铺满桌面，不接受拖动：拖它只会把状态弄成「半还原」。
    if (mode === 'move' && maximized) return
    // 记一份布局，松手时真的换了位置/尺寸才进撤销栈。
    shellRuntime.beginInteraction(mode === 'move' ? '移动窗口' : '调整窗口大小')
    const origin =
      mode === 'move'
        ? shellRuntime.beginMove(group.id, event.clientX, event.clientY) ?? group.geometry
        : group.geometry
    shellRuntime.setDrag({ windowId: group.id, mode, handle })
    // 这个窗口带着文件（manifest 声明过）时，拖它同时也是一次「拖文件」。
    const carriesFiles = mode === 'move' && shellRuntime.attachWindowFiles(group.id)
    const startX = event.clientX
    const startY = event.clientY
    // 指针要真的动起来才算拖动：双击最大化时手指的抖动不该改几何。
    let moved = false
    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
      moved = true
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
        if (carriesFiles) shellRuntime.moveWindowFilesTo(moveEvent.clientX, moveEvent.clientY)
      } else if (handle) {
        const result = shellRuntime.snapResizeRect(
          group.id,
          resizeRect(origin, handle, dx, dy),
          handle,
        )
        // 整条贴合边线一起走：线上所有邻居都跟着变形，否则拉开一条缝。
        const applied = shellRuntime.resizeGroup(group.id, result.rect, handle)
        shellRuntime.applyRect(group.id, applied.rect, result.guides)
        for (const partner of applied.partners) {
          shellRuntime.applyGeometry(partner.id, partner.geometry)
        }
      }
    }
    const onUp = async (upEvent: PointerEvent): Promise<void> => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      // 带文件的窗口落在别人的内容区上：这一下是「投文件」，窗口要回原位。
      // 没动过就不是在投文件（点击/双击的第一次按下也会走到这儿）。
      if (mode === 'move' && carriesFiles && moved) {
        const dropped = await shellRuntime.finishWindowFileDrop(upEvent.clientX, upEvent.clientY)
        if (dropped) {
          shellRuntime.applyRect(group.id, origin)
          shellRuntime.commitInteraction(group.id)
          return
        }
      }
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

  const otherRects = Object.values(allGroups)
    .filter((item) => item.id !== group.id)
    .map((item) => item.geometry)
  const edges = touchingEdges(group.geometry, otherRects, desktop)
  // 只有「贴着别的窗口」才画分隔线；贴着桌面边缘不画，那里本来就有窗口边界。
  const seamEdges = (['n', 'e', 's', 'w'] as const).filter((edge) =>
    otherRects.some((rect) => sharesEdge(group.geometry, rect, edge)),
  )
  // 贴住的那条边不画阴影：把阴影层的裁剪框收到窗口边界上，那一侧就什么都不剩。
  const clipPath = `inset(${edges.top ? 0 : -80}px ${edges.right ? 0 : -80}px ${
    edges.bottom ? 0 : -80
  }px ${edges.left ? 0 : -80}px)`

  return (
    <div
      className={['window-layer', focused ? 'window-layer-focused' : ''].filter(Boolean).join(' ')}
      style={{
        left: group.geometry.x,
        top: group.geometry.y,
        width: group.geometry.width,
        height: group.geometry.height,
        zIndex: group.z + 1,
      }}
      data-window-id={group.id}
    >
      <div className="window-shadow" style={{ clipPath }} aria-hidden="true" />
      <section
      className={[
        'window',
        focused ? 'window-focused' : '',
        maximized ? 'window-maximized' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-group-id={group.id}
      onPointerDown={() => {
        if (!focused) shellRuntime.focusWindow(group.id)
      }}
    >
      <header
        className={isDropTarget ? 'window-titlebar window-titlebar-drop' : 'window-titlebar'}
        style={{ height: TITLEBAR_HEIGHT }}
        onPointerDown={startInteraction('move', null)}
        
        onContextMenu={onTitlebarContextMenu}
      >
        <div className="window-title">
          <span
            className={[
              'window-title-text',
              dirty ? 'dirty' : '',
              missing ? 'window-title-missing' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            title={missing ? `${active.title}（文件已不在原处）` : undefined}
          >
            {settingsActive ? t('设置', 'Settings') : displayTitle(active)}
            {missing ? t(' (已删除)', ' (Deleted)') : ''}
            {dirty ? ' •' : ''}
          </span>
        </div>
        <div className="window-controls">
          <button
            type="button"
            className="window-control"
            title={(maximized ? t('还原', 'Restore') : t('最大化', 'Maximize')) + ' · ' + shortcutLabel(windowKeys.maximize)}
            aria-label={maximized ? t('还原', 'Restore') : t('最大化', 'Maximize')}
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
            title={t('关闭', 'Close') + ' · ' + shortcutLabel(windowKeys.close)}
            aria-label={t('关闭', 'Close')}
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
        <div
          className="window-tabs"
          role="tablist"
          aria-label={t('窗口标签', 'Window tabs')}
          ref={stripRef}
          onPointerDown={(event) => {
            // 标签条空白处也是「栏」：双击按三档规则铺开，双击标签本身不算。
            if ((event.target as HTMLElement).closest('.window-tab')) return
            if (isDoublePress(event)) shellRuntime.zoomWindow(group.id, event.clientX, event.clientY)
          }}
        >
          {stripTabs.map((tab) => {
            const isActive = tab.id === active.id || (tab === settingsRoot && settingsActive)
            const tabDirty = tab.context['focus.dirty'] === true
            const tabMissing = tab.context['file.missing'] === true
            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                className={[
                  'window-tab',
                  isActive ? 'window-tab-active' : '',
                  draggingTabId === tab.id ? 'window-tab-dragging' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-tab-id={tab.id}
                title={displayTitle(tab)}
                onPointerDown={tab === settingsRoot ? undefined : startTabDrag(tab.id)}
                onClick={() => shellRuntime.activateTab(tab.id)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
                  event.preventDefault()
                  shellRuntime.activateTab(tab.id)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  shellRuntime.openTabMenu(tab.id, event.clientX, event.clientY)
                }}
              >
                <span
                  className={tabMissing ? 'window-tab-title window-tab-missing' : 'window-tab-title'}
                >
                  {tab === settingsRoot ? t('设置', 'Settings') : displayTitle(tab)}
                  {tabMissing ? t(' (已删除)', ' (Deleted)') : ''}
                </span>
                {tabDirty ? <span className="window-tab-dirty">•</span> : null}
                {stripTabs.length > 1 || tab === settingsRoot ? (
                  <button
                    type="button"
                    className="window-tab-close"
                    title={t('关闭标签', 'Close Tab')}
                    aria-label={t(`关闭 ${tab.title}`, `Close ${displayTitle(tab)}`)}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      void shellRuntime.closeWindow(tab.id)
                    }}
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            )
          })}
          {insertLeft !== null ? (
            <span className="window-tab-insert" style={{ left: insertLeft }} aria-hidden="true" />
          ) : null}
        </div>
      ) : null}
      <div className="window-body">
        {tabs.filter((tab) => !settingsRoot || !shellRuntime.isSettingsPage(tab.typeId)).map((tab) => (
          <TabFrame key={tab.id} tab={tab} active={tab.id === active.id} />
        ))}
        {settingsRoot && <div className="settings-layout" hidden={!settingsActive}>
          <nav className="settings-sidebar" aria-label={t('设置分类', 'Settings sections')}>
            <button aria-current={settingsSection === 'system' ? 'page' : undefined}
              onClick={() => shellRuntime.selectSettingsSection('system', settingsRoot.id)}>{t('系统', 'System')}</button>
            <button aria-current={settingsSection === 'appearance' ? 'page' : undefined}
              onClick={() => shellRuntime.selectSettingsSection('appearance', settingsRoot.id)}>{t('外观', 'Appearance')}</button>
            <button aria-current={settingsSection === 'shortcuts' ? 'page' : undefined}
              onClick={() => shellRuntime.selectSettingsSection('shortcuts', settingsRoot.id)}>{t('快捷键', 'Shortcuts')}</button>
          </nav>
          <div className="settings-panels" ref={settingsPanels}>
            {panels.map((tab) => (
              <TabFrame key={tab.id} tab={tab} selected={tab.id === active.id} active={tab === settingsRoot || shellRuntime.settingsPanel(tab.typeId).section === settingsSection} />
            ))}
          </div>
        </div>}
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
      {seamEdges.map((edge) => (
        <div key={edge} className={`window-seam window-seam-${edge}`} aria-hidden="true" />
      ))}
    </div>
  )
}
