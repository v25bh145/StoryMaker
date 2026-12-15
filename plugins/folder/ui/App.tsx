import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import { bridge, USER_INTERACTION_TIMEOUT_MS } from '@storymaker/plugin-sdk'
import { resolveTreeDropTarget } from '@storymaker/plugin-sdk'
import type { DragEntry } from '@storymaker/plugin-sdk'

const PAGE_SIZE = 500
const modifier = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'

type EntryKind = 'directory' | 'file' | 'broken' | 'other'

interface Entry {
  name: string
  path: string
  kind: EntryKind
  size?: number
  mtimeMs?: number
  text?: boolean
  storyDb?: boolean
}

interface PersistedState {
  stateVersion: number
  roots: string[]
  expanded: Record<string, boolean>
  selected: string | null
  showHidden: boolean
}

const EMPTY_STATE: PersistedState = {
  stateVersion: 1,
  roots: [],
  expanded: {},
  selected: null,
  showHidden: false,
}

const sdk = bridge()

const baseName = (target: string): string => target.split(/[\\/]/).filter(Boolean).pop() ?? target
const parentOf = (target: string): string => {
  const index = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  return index > 0 ? target.slice(0, index) : target
}

function normalizeState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== 'object') return EMPTY_STATE
  const value = raw as Partial<PersistedState>
  const roots = Array.isArray(value.roots)
    ? value.roots.filter((item): item is string => typeof item === 'string')
    : []
  const expanded: Record<string, boolean> = {}
  if (value.expanded && typeof value.expanded === 'object') {
    for (const [key, flag] of Object.entries(value.expanded)) expanded[key] = flag === true
  }
  return {
    stateVersion: 1,
    roots,
    expanded,
    selected: typeof value.selected === 'string' ? value.selected : null,
    showHidden: value.showHidden === true,
  }
}

export function App(): ReactElement {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const [ready, setReady] = useState(false)
  const [fatal, setFatal] = useState<string | null>(null)
  const [roots, setRoots] = useState<string[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [children, setChildren] = useState<Record<string, Entry[]>>({})
  const [hasMore, setHasMore] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  /** 指针当前压着的那个目标文件夹（只用于画高亮）。 */
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const stateRef = useRef({ roots, children, expanded, selected, showHidden })
  /** 拖过一次的行，松手时的那次 click 不该再把文件打开一遍。 */
  const suppressClickRef = useRef<string | null>(null)
  /** 外部拖入每隔一小会儿才举一次手，dragover 会一直重复触发。 */
  const externalAskedRef = useRef(0)
  stateRef.current = { roots, children, expanded, selected, showHidden }

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2600)
  }, [])

  // 一次只读一层；单层超过一页（PAGE_SIZE）时由「加载更多」继续取下一页。

  const probeStoryDb = useCallback(async (dir: string, entries: Entry[]) => {
    const chunks: Entry[][] = []
    for (let index = 0; index < entries.length; index += 20) chunks.push(entries.slice(index, index + 20))
    for (let index = 0; index < chunks.length; index += 4) {
      await Promise.all(chunks.slice(index, index + 4).map(async (chunk) => {
        try {
          const payload = await sdk.request<{ results: Array<{ path: string; kind?: string }> }>('plugin:story', 'story.probePaths', { paths: chunk.map((entry) => entry.path) }, { timeoutMs: 20_000 })
          const byPath = new Map((payload.results ?? []).map((item) => [item.path, item.kind]))
          setChildren((current) => {
            const rows = current[dir]
            if (!rows) return current
            return { ...current, [dir]: rows.map((entry) => byPath.has(entry.path) ? { ...entry, storyDb: byPath.get(entry.path) === 'story' } : entry) }
          })
        } catch {
          // story 插件不可用时保持普通二进制显示。
        }
      }))
    }
  }, [])

  const load = useCallback(async (dir: string, append = false, quiet = false) => {
    const offset = append ? stateRef.current.children[dir]?.length ?? 0 : 0
    setLoading((current) => ({ ...current, [dir]: true }))
    try {
      const result = await sdk.request<Entry[]>('plugin:folder', 'folder.readDir', {
        path: dir,
        showHidden: stateRef.current.showHidden,
        offset,
        limit: PAGE_SIZE,
      })
      setChildren((current) => ({
        ...current,
        [dir]: append ? [...(current[dir] ?? []), ...result] : result,
      }))
      setHasMore((current) => ({ ...current, [dir]: result.length === PAGE_SIZE }))
      const dbEntries = result.filter((entry) => entry.kind === 'file' && /\.db$/i.test(entry.name))
      if (dbEntries.length > 0) void probeStoryDb(dir, dbEntries)
    } catch (error) {
      if (!quiet) showToast(`读取失败：${errorMessage(error)}`)
    } finally {
      setLoading((current) => ({ ...current, [dir]: false }))
    }
  }, [showToast])

  const reloadLoaded = useCallback(() => {
    const dirs = new Set<string>(Object.keys(stateRef.current.children))
    // 展开着但还没拉过子项的目录也要拉一次：文件可能是被拖进来的。
    for (const [dir, open] of Object.entries(stateRef.current.expanded)) {
      if (open) dirs.add(dir)
    }
    for (const dir of dirs) void load(dir, false, true)
  }, [load])

  const watchRoot = useCallback((root: string) => {
    void sdk.request('plugin:folder', 'folder.watch', { root }).catch(() => undefined)
  }, [])

  const toggleDir = useCallback((entry: Entry) => {
    const nextExpanded = !stateRef.current.expanded[entry.path]
    setExpanded((current) => ({ ...current, [entry.path]: nextExpanded }))
    if (nextExpanded && !stateRef.current.children[entry.path]) void load(entry.path)
  }, [load])

  const openFile = useCallback(async (entry: Entry) => {
    if (entry.kind !== 'file') return
    if (entry.storyDb || (!entry.text && /\.db$/i.test(entry.name))) {
      try {
        await sdk.request('plugin:story', 'story.openGraph', { path: entry.path })
      } catch (error) {
        showToast(`打开故事库失败：${errorMessage(error)}`)
      }
      return
    }
    if (!entry.text) {
      showToast('这个文件不是文本格式，暂不支持编辑')
      return
    }
    try {
      const real = await sdk.request<string>('plugin:folder', 'folder.realpath', { path: entry.path })
      const markdown = isMarkdownFile(entry.path)
      await sdk.request('main', 'window.create', {
        typeId: markdown ? 'markdown' : 'editor',
        params: { filePath: entry.path },
        // 富文本与源码编辑器各开各的，靠 mtime 冲突检测防抢写。
        dedupeKey: markdown ? `md:${real}` : `file:${real}`,
      })
    } catch (error) {
      showToast(`打开失败：${errorMessage(error)}`)
    }
  }, [showToast])

  /** 把一批拖来的条目在这里打开：与双击打开走同一条路由（含去重键）。 */
  const openDropEntries = useCallback(async (
    entries: DragEntry[],
    options: { groupId?: string; geometry?: { x: number; y: number } } = {},
  ) => {
    for (const entry of entries) {
      if (entry.kind !== 'file') continue
      try {
        if (/\.db$/i.test(entry.path)) {
          await sdk.request('plugin:story', 'story.openGraph', { path: entry.path })
          continue
        }
        const real = await sdk.request<string>('plugin:folder', 'folder.realpath', { path: entry.path })
        const markdown = isMarkdownFile(entry.path)
        await sdk.request('main', 'window.create', {
          typeId: markdown ? 'markdown' : 'editor',
          params: { filePath: entry.path },
          dedupeKey: markdown ? `md:${real}` : `file:${real}`,
          ...(options.groupId ? { groupId: options.groupId } : {}),
          ...(options.geometry ? { near: options.geometry } : {}),
        })
      } catch (error) {
        showToast(`打开失败：${errorMessage(error)}`)
      }
    }
  }, [showToast])

  const addRoots = useCallback(async () => {
    try {
      // 原生选择器可能开着很久，别让 5 秒默认超时把它打断。
      await sdk.request('plugin:folder', 'folder.addRoot', {}, { timeoutMs: USER_INTERACTION_TIMEOUT_MS })
    } catch (error) {
      showToast(`添加失败：${errorMessage(error)}`)
    }
  }, [showToast])

  const selectedEntry = useCallback((): Entry | null => {
    const { selected: path, children: map } = stateRef.current
    if (!path) return null
    for (const entries of Object.values(map)) {
      const found = entries.find((entry) => entry.path === path)
      if (found) return found
    }
    return null
  }, [])

  const targetDir = useCallback((): string | null => {
    const { roots: list, selected: path } = stateRef.current
    if (!path) return list[0] ?? null
    const entry = selectedEntry()
    if (entry?.kind === 'directory') return entry.path
    return parentOf(path) || list[0] || null
  }, [selectedEntry])

  const refreshAfterChange = useCallback((dir: string | null) => {
    if (dir && stateRef.current.children[dir]) void load(dir)
    else reloadLoaded()
  }, [load, reloadLoaded])

  const createEntry = useCallback(async (kind: 'file' | 'directory') => {
    const parent = targetDir()
    if (!parent) {
      showToast('先添加一个文件夹')
      return
    }
    const name = kind === 'file' ? '未命名.txt' : '新建文件夹'
    try {
      const created = await sdk.request<{ path: string }>(
        'plugin:folder',
        kind === 'file' ? 'folder.createFile' : 'folder.createDir',
        { parent, name },
      )
      setExpanded((current) => ({ ...current, [parent]: true }))
      await load(parent)
      setSelected(created.path)
      setRenaming(created.path)
    } catch (error) {
      showToast(`创建失败：${errorMessage(error)}`)
    }
  }, [load, showToast, targetDir])

  const commitRename = useCallback(async (target: string, name: string) => {
    setRenaming(null)
    const trimmed = name.trim()
    if (!trimmed || trimmed === baseName(target)) return
    try {
      await sdk.request('plugin:folder', 'folder.rename', { path: target, name: trimmed })
      setSelected((current) => (current === target ? null : current))
      reloadLoaded()
    } catch (error) {
      showToast(`重命名失败：${errorMessage(error)}`)
    }
  }, [reloadLoaded, showToast])

  const deleteSelected = useCallback(async () => {
    const entry = selectedEntry()
    if (!entry) return
    if (stateRef.current.roots.includes(entry.path)) {
      showToast('根文件夹请用行尾的移除按钮')
      return
    }
    const choice = await sdk.confirm({
      title: '移到废纸篓',
      message: `确定把「${entry.name}」移到废纸篓？`,
      buttons: ['取消', '移到废纸篓'],
      cancelId: 0,
      defaultId: 1,
    })
    if (choice !== 1) return
    try {
      await sdk.request('plugin:folder', 'folder.delete', { paths: [entry.path] })
      setSelected(null)
      refreshAfterChange(parentOf(entry.path))
    } catch (error) {
      showToast(`删除失败：${errorMessage(error)}`)
    }
  }, [refreshAfterChange, selectedEntry, showToast])

  const revealSelected = useCallback(async () => {
    const entry = selectedEntry()
    if (!entry) return
    try {
      await sdk.request('plugin:folder', 'folder.reveal', { path: entry.path })
    } catch (error) {
      showToast(`无法显示：${errorMessage(error)}`)
    }
  }, [selectedEntry, showToast])

  const copySelectedPath = useCallback(async () => {
    const entry = selectedEntry()
    if (!entry) return
    try {
      await navigator.clipboard.writeText(entry.path)
      showToast('路径已复制')
    } catch {
      showToast(entry.path)
    }
  }, [selectedEntry, showToast])

  const runCommand = useCallback(async (commandId: string) => {
    switch (commandId) {
      case 'folder.refresh':
        reloadLoaded()
        return
      case 'folder.toggleHidden':
        setShowHidden((value) => !value)
        window.setTimeout(() => reloadLoaded(), 0)
        return
      case 'folder.newFile':
        await createEntry('file')
        return
      case 'folder.newFolder':
        await createEntry('directory')
        return
      case 'folder.rename': {
        const entry = selectedEntry()
        if (entry) setRenaming(entry.path)
        return
      }
      case 'folder.delete':
        await deleteSelected()
        return
      case 'folder.reveal':
        await revealSelected()
        return
      case 'folder.copyPath':
        await copySelectedPath()
        return
      case 'folder.addRoot':
        await addRoots()
        return
      default:
        showToast(`未实现的命令：${commandId}`)
    }
  }, [addRoots, copySelectedPath, createEntry, deleteSelected, reloadLoaded, revealSelected, selectedEntry, showToast])

  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const init = await sdk.whenReady
        if (disposed) return
        const persisted = normalizeState(init.state)
        setRoots(persisted.roots)
        setExpanded(persisted.expanded)
        setSelected(persisted.selected)
        setShowHidden(persisted.showHidden)
        setReady(true)
        for (const root of persisted.roots) watchRoot(root)
        // 恢复时「已展开」的目录要一次读回来：只读根目录的话，子目录会画成展开态却
        // 没有子项，用户得先折叠再展开才触发那一层的 load。失败静默（目录可能已被删）。
        const restoreDirs = new Set(persisted.roots)
        for (const [dir, open] of Object.entries(persisted.expanded)) {
          if (open) restoreDirs.add(dir)
        }
        for (const dir of restoreDirs) void load(dir, false, true)
      } catch (error) {
        if (!disposed) setFatal(errorMessage(error))
      }
    })()
    return () => {
      disposed = true
    }
  }, [load, watchRoot])

  useEffect(() => {
    if (!ready) return
    const off = sdk.onEvent('folder.roots.added', (payload) => {
      const paths = (payload as { paths?: string[] } | null)?.paths ?? []
      if (paths.length === 0) return
      setRoots((current) => [...current, ...paths.filter((item) => !current.includes(item))])
      setExpanded((current) => {
        const next = { ...current }
        for (const path of paths) next[path] = true
        return next
      })
      for (const path of paths) {
        watchRoot(path)
        void load(path)
      }
    })
    return off
  }, [load, ready, watchRoot])

  useEffect(() => {
    if (!ready) return
    let timer: number | undefined
    const off = sdk.onEvent('folder.changed', (payload) => {
      // 文件被移/复制进某个文件夹时，把那个文件夹展开——不然用户看不到结果，
      // 会以为拖拽把它弄丢了。
      const change = payload as { event?: string; path?: string } | null
      if ((change?.event === 'moved' || change?.event === 'copied') && typeof change.path === 'string') {
        const parent = parentOf(change.path)
        if (parent) {
          if (!stateRef.current.expanded[parent]) setExpanded((current) => ({ ...current, [parent]: true }))
          if (!stateRef.current.children[parent]) void load(parent, false, true)
        }
      }
      window.clearTimeout(timer)
      timer = window.setTimeout(() => reloadLoaded(), 180)
    })
    return () => {
      off()
      window.clearTimeout(timer)
    }
  }, [ready, reloadLoaded])

  useEffect(() => {
    if (!ready) return
    const off = sdk.onRequest('window.command', async (payload) => {
      const commandId = (payload as { commandId?: string } | null)?.commandId
      if (!commandId) return { handled: false }
      // 文件夹窗口没有自己的撤销栈：交给主进程去撤布局。
      if (commandId === 'app.undo' || commandId === 'app.redo') return { handled: false }
      await runCommand(commandId)
      return { handled: true }
    })
    return off
  }, [ready, runCommand])

  useEffect(() => {
    if (!ready) return
    const timer = window.setTimeout(() => {
      const state: PersistedState = {
        stateVersion: 1,
        roots,
        expanded,
        selected,
        showHidden,
      }
      sdk.saveState(state)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [ready, roots, expanded, selected, showHidden])

  /** 把指针下的那一行换算成「松手会放进哪个目录」。 */
  const dropTargetAt = useCallback((x: number, y: number): string | null => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>('.tree-row[data-path]')).map((row) => {
      const rect = row.getBoundingClientRect()
      return {
        path: row.dataset.path ?? '',
        kind: row.dataset.kind === 'dir' ? ('dir' as const) : ('file' as const),
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      }
    })
    // 空树 / 指针在最上面一行之上：等于落在第一个位置上。
    return resolveTreeDropTarget(rows, x, y, stateRef.current.roots[0] ?? null)
  }, [])

  const startRowDrag = (entry: Entry) => (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || renaming) return
    const kind: DragEntry['kind'] | null =
      entry.kind === 'directory' ? 'dir' : entry.kind === 'file' ? 'file' : null
    if (!kind) return
    const element = event.currentTarget
    const startX = event.clientX
    const startY = event.clientY
    const payload: DragEntry = { path: entry.path, name: entry.name, kind }
    let started = false
    // 捕获指针：拖到别的窗口上时这里仍然收得到 move/up，拖影才跟得住。
    try {
      element.setPointerCapture(event.pointerId)
    } catch {
      // 拿不到捕获也能在本窗口里拖，只是出了窗口会断。
    }
    const stopListening = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      try {
        element.releasePointerCapture(event.pointerId)
      } catch {
        // 已经释放了。
      }
    }
    const onMove = (moveEvent: PointerEvent): void => {
      if (!started) {
        if (Math.abs(moveEvent.clientX - startX) < 4 && Math.abs(moveEvent.clientY - startY) < 4) return
        started = true
        suppressClickRef.current = entry.path
        sdk.beginDrag([payload], { x: startX, y: startY })
      }
      sdk.moveDrag({ x: moveEvent.clientX, y: moveEvent.clientY })
    }
    const onUp = (upEvent: PointerEvent): void => {
      stopListening()
      if (!started) return
      sdk.endDrag({ x: upEvent.clientX, y: upEvent.clientY })
    }
    // 指针出了 iframe 就会被浏览器收回捕获并抛 pointercancel——这不是取消，
    // 而是 shell 那一层该接手了：它一直挂着自己的 move/up 监听。
    const onCancel = (): void => {
      stopListening()
    }
    const onKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== 'Escape') return
      stopListening()
      if (started) sdk.cancelDrag()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
  }

  useEffect(() => {
    if (!ready) return
    const offHit = sdk.onDropHit((query) => {
      const target = dropTargetAt(query.x, query.y)
      if (!target) {
        setDropTarget(null)
        return null
      }
      const inside = query.entries.find(
        (entry) => entry.kind === 'dir' && (target === entry.path || target.startsWith(`${entry.path}/`)),
      )
      if (inside) {
        setDropTarget(null)
        return { zone: 'entries', targetPath: target, accept: false, hint: '不能移动到它自己里面' }
      }
      setDropTarget(target)
      return { zone: 'entries', targetPath: target, accept: true }
    })
    const offLeave = sdk.onDropLeave(() => setDropTarget(null))
    const offOpen = sdk.onDropOpen((payload) => {
      setDropTarget(null)
      void openDropEntries(payload.entries, payload)
    })
    return () => {
      offHit()
      offLeave()
      offOpen()
    }
  }, [dropTargetAt, openDropEntries, ready])

  // Finder 里拖东西进来时 shell 收不到事件（指针在 iframe 上），所以这里先举手，
  // 让 shell 盖一层遮罩把后面的拖动接过去。
  useEffect(() => {
    const onDragOver = (event: DragEvent): void => {
      const types = event.dataTransfer?.types
      if (!types || !Array.from(types).includes('Files')) return
      const now = Date.now()
      if (now - externalAskedRef.current < 400) return
      externalAskedRef.current = now
      sdk.beginExternalDrag()
    }
    window.addEventListener('dragover', onDragOver, true)
    return () => window.removeEventListener('dragover', onDragOver, true)
  }, [])

  const onTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (renaming) return
    if (event.key === 'F2') {
      event.preventDefault()
      void runCommand('folder.rename')
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      void runCommand('folder.delete')
    } else if (event.key === 'Enter') {
      const entry = selectedEntry()
      if (entry?.kind === 'directory') toggleDir(entry)
      else if (entry) void openFile(entry)
    }
  }

  const removeRoot = (root: string): void => {
    setRoots((current) => current.filter((item) => item !== root))
    void sdk.request('plugin:folder', 'folder.unwatch', { root }).catch(() => undefined)
  }

  const renderEntries = (dir: string, depth: number): ReactElement[] => {
    const entries = children[dir]
    if (!entries) {
      return loading[dir]
        ? [<div key={`${dir}:loading`} className="tree-hint" style={{ paddingLeft: depth * 14 + 26 }}>{t('读取中…', 'Loading…')}</div>]
        : []
    }
    if (entries.length === 0) {
      return [<div key={`${dir}:empty`} className="tree-hint" style={{ paddingLeft: depth * 14 + 26 }}>{t('空文件夹', 'Empty folder')}</div>]
    }
    return entries.flatMap((entry) => {
      const isDir = entry.kind === 'directory'
      const isOpen = isDir && expanded[entry.path] === true
      const row = (
        <div
          key={entry.path}
          className={[
            'tree-row',
            selected === entry.path ? 'selected' : '',
            entry.kind === 'broken' ? 'broken' : '',
            dropTarget !== null && dropTarget === entry.path ? 'drop-target' : '',
          ].filter(Boolean).join(' ')}
          style={{ paddingLeft: depth * 14 + 6 }}
          data-path={entry.path}
          data-kind={isDir ? 'dir' : 'file'}
          onPointerDown={startRowDrag(entry)}
          onClick={() => {
            if (suppressClickRef.current === entry.path) {
              suppressClickRef.current = null
              return
            }
            setSelected(entry.path)
            if (isDir) toggleDir(entry)
            else void openFile(entry)
          }}
          onDoubleClick={() => {
            if (isDir) toggleDir(entry)
          }}
          onContextMenu={() => setSelected(entry.path)}
          title={entry.path}
        >
          <span
            className={`chevron ${isDir ? (isOpen ? 'open' : '') : 'leaf'}`}
            aria-hidden="true"
          />
          <span className="entry-icon">{isDir ? '📁' : '📄'}</span>
          {renaming === entry.path ? (
            <input
              className="rename-input"
              autoFocus
              defaultValue={entry.name}
              onClick={(event) => event.stopPropagation()}
              onBlur={(event) => void commitRename(entry.path, event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitRename(entry.path, event.currentTarget.value)
                if (event.key === 'Escape') setRenaming(null)
              }}
            />
          ) : (
            <span className="entry-name">{entry.name}</span>
          )}
          {entry.storyDb ? <span className="entry-tag story">{t('故事库', 'Story library')}</span> : entry.kind === 'file' && entry.text === false ? <span className="entry-tag">{t('二进制', 'Binary')}</span> : null}
        </div>
      )
      return isOpen ? [row, ...renderEntries(entry.path, depth + 1)] : [row]
    }).concat(
      hasMore[dir]
        ? [
            <button
              key={`${dir}:more`}
              type="button"
              className="tree-hint tree-more"
              style={{ paddingLeft: depth * 14 + 26 }}
              onClick={() => void load(dir, true)}
            >
              {t('加载更多…', 'Load More…')}
            </button>,
          ]
        : [],
    )
  }

  if (fatal) {
    return <div className="fatal">文件夹窗口启动失败：{fatal}</div>
  }

  return (
    <div className="folder-app">
      <header className="toolbar">
        <button type="button" className="tool-button primary" onClick={() => void addRoots()}
          title={t('添加文件夹', 'Add Folder') + ' · ' + modifier + '+O'}>
          {t('＋ 添加', '+ Add')}
        </button>
        <button type="button" className="tool-button" onClick={() => reloadLoaded()} title={t('刷新', 'Refresh')}>
          ⟳
        </button>
        <button
          type="button"
          className={`tool-button ${showHidden ? 'active' : ''}`}
          onClick={() => {
            setShowHidden((value) => !value)
            window.setTimeout(() => reloadLoaded(), 0)
          }}
          title={(showHidden ? t('隐藏隐藏文件', 'Hide Hidden Files') : t('显示隐藏文件', 'Show Hidden Files')) + ' · ' + modifier + '+Shift+H'}
        >
          👁
        </button>
        <span className="toolbar-spacer" />
        <span className="toolbar-count">{t(`${roots.length} 个位置`, `${roots.length} locations`)}</span>
      </header>

      <div
        className="tree"
        data-context-scope="folder.tree"
        tabIndex={0}
        onKeyDown={onTreeKeyDown}
      >
        {roots.length === 0 ? (
          <div className="empty">
            <div className="empty-mark">📂</div>
            <div className="empty-title">{t('还没有添加文件夹', 'No folders added')}</div>
            <div className="empty-hint">{t('添加一个文件夹，从树中浏览并打开文本文件。', 'Add a folder to browse and open your files.')}</div>
            <button type="button" className="tool-button primary" onClick={() => void addRoots()}>
              {t('添加文件夹…', 'Add Folder…')}
            </button>
          </div>
        ) : (
          roots.map((root) => {
            const isOpen = expanded[root] !== false
            return (
              <Fragment key={root}>
                <div
                  className={`tree-row root ${selected === root ? 'selected' : ''} ${dropTarget === root ? 'drop-target' : ''}`}
                  style={{ paddingLeft: 6 }}
                  data-path={root}
                  data-kind="dir"
                  onClick={() => {
                    setSelected(root)
                    setExpanded((current) => ({ ...current, [root]: !isOpen }))
                    if (!children[root]) void load(root)
                  }}
                  onContextMenu={() => setSelected(root)}
                  onPointerDown={(event) =>
                    startRowDrag({ path: root, name: baseName(root), kind: 'directory' })(event)
                  }
                  title={root}
                >
                  <span className={`chevron ${isOpen ? 'open' : ''}`} aria-hidden="true" />
                  <span className="entry-icon">🗂</span>
                  <span className="entry-name">{baseName(root)}</span>
                  <button
                    type="button"
                    className="row-close"
                    title={t('移除这个位置', 'Remove This Location')}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      removeRoot(root)
                    }}
                  >
                    ×
                  </button>
                </div>
                {isOpen ? renderEntries(root, 1) : null}
              </Fragment>
            )
          })
        )}
      </div>

      <footer className="statusbar">
        <span className="status-path" title={selected ?? ''}>
          {selected ? selected.replace(/^.*?\/(?=[^/]+\/[^/]+$)/, '…/') : t('未选择', 'Nothing selected')}
        </span>
        <span className="status-hint">{t('右键查看更多操作', 'Right-click for more actions')}</span>
      </footer>

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  )
}

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mkd']

/** .md 用富文本的 markdown 窗口，其余文本仍用源码编辑器。 */
function isMarkdownFile(target: string): boolean {
  const lower = target.toLowerCase()
  return MARKDOWN_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}
