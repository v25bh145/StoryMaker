import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import { bridge, USER_INTERACTION_TIMEOUT_MS } from '@storymaker/plugin-sdk'

const PAGE_SIZE = 500

type EntryKind = 'directory' | 'file' | 'broken' | 'other'

interface Entry {
  name: string
  path: string
  kind: EntryKind
  size?: number
  mtimeMs?: number
  text?: boolean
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

  const stateRef = useRef({ roots, children, expanded, selected, showHidden })
  stateRef.current = { roots, children, expanded, selected, showHidden }

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2600)
  }, [])

  // 一次只读一层；单层超过一页（PAGE_SIZE）时由「加载更多」继续取下一页。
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
    } catch (error) {
      if (!quiet) showToast(`读取失败：${errorMessage(error)}`)
    } finally {
      setLoading((current) => ({ ...current, [dir]: false }))
    }
  }, [showToast])

  const reloadLoaded = useCallback(() => {
    const dirs = new Set<string>(Object.keys(stateRef.current.children))
    for (const dir of dirs) void load(dir)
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
    const off = sdk.onEvent('folder.changed', () => {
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
        ? [<div key={`${dir}:loading`} className="tree-hint" style={{ paddingLeft: depth * 14 + 26 }}>读取中…</div>]
        : []
    }
    if (entries.length === 0) {
      return [<div key={`${dir}:empty`} className="tree-hint" style={{ paddingLeft: depth * 14 + 26 }}>空文件夹</div>]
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
          ].filter(Boolean).join(' ')}
          style={{ paddingLeft: depth * 14 + 6 }}
          onClick={() => {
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
          {entry.kind === 'file' && entry.text === false ? <span className="entry-tag">二进制</span> : null}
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
              加载更多…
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
        <button type="button" className="tool-button primary" onClick={() => void addRoots()} title="添加文件夹">
          ＋ 添加
        </button>
        <button type="button" className="tool-button" onClick={() => reloadLoaded()} title="刷新">
          ⟳
        </button>
        <button
          type="button"
          className={`tool-button ${showHidden ? 'active' : ''}`}
          onClick={() => {
            setShowHidden((value) => !value)
            window.setTimeout(() => reloadLoaded(), 0)
          }}
          title={showHidden ? '隐藏隐藏文件' : '显示隐藏文件'}
        >
          👁
        </button>
        <span className="toolbar-spacer" />
        <span className="toolbar-count">{roots.length} 个位置</span>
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
            <div className="empty-title">还没有添加文件夹</div>
            <div className="empty-hint">添加一个文件夹，从树中浏览并打开文本文件。</div>
            <button type="button" className="tool-button primary" onClick={() => void addRoots()}>
              添加文件夹…
            </button>
          </div>
        ) : (
          roots.map((root) => {
            const isOpen = expanded[root] !== false
            return (
              <Fragment key={root}>
                <div
                  className={`tree-row root ${selected === root ? 'selected' : ''}`}
                  style={{ paddingLeft: 6 }}
                  onClick={() => {
                    setSelected(root)
                    setExpanded((current) => ({ ...current, [root]: !isOpen }))
                    if (!children[root]) void load(root)
                  }}
                  onContextMenu={() => setSelected(root)}
                  title={root}
                >
                  <span className={`chevron ${isOpen ? 'open' : ''}`} aria-hidden="true" />
                  <span className="entry-icon">🗂</span>
                  <span className="entry-name">{baseName(root)}</span>
                  <button
                    type="button"
                    className="row-close"
                    title="移除这个位置"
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
          {selected ? selected.replace(/^.*?\/(?=[^/]+\/[^/]+$)/, '…/') : '未选择'}
        </span>
        <span className="status-hint">右键查看更多操作</span>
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
