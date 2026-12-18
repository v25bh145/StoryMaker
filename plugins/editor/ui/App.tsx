import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { Annotation, EditorState } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { bridge } from '@storymaker/plugin-sdk'

interface EditorSessionState {
  stateVersion?: number
  filePath?: string
  cursor?: number
  scroll?: number
}

const sdk = bridge()
sdk.enableHistoryShortcuts('.cm-content')
const historyReplay = Annotation.define<boolean>()
const historyScope = (path: string) => JSON.stringify(['text', path])
const SAVE_STATE_DEBOUNCE_MS = 350

const baseName = (target: string): string => target.split(/[\\/]/).filter(Boolean).pop() ?? target

function languageFor(target: string) {
  const ext = (target.split('.').pop() ?? '').toLowerCase()
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'jsx':
      return javascript({ jsx: ext === 'jsx' })
    case 'ts':
    case 'tsx':
      return javascript({ typescript: true, jsx: ext === 'tsx' })
    case 'json':
    case 'jsonc':
      return json()
    case 'html':
    case 'htm':
    case 'vue':
    case 'svelte':
      return html()
    case 'css':
    case 'scss':
    case 'less':
      return css()
    case 'md':
    case 'markdown':
      return markdown()
    case 'py':
      return python()
    default:
      return []
  }
}

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--sm-editor-size, 13px)' },
  '.cm-scroller': {
    fontFamily:
      "var(--sm-editor-font, 'SF Mono'), 'JetBrains Mono', Menlo, Consolas, 'PingFang SC', monospace",
    lineHeight: '1.65',
  },
  '.cm-content': { padding: '10px 0' },
  '.cm-gutters': {
    background: 'light-dark(#fafbfd, #202835)',
    color: 'light-dark(#68758b, #9aaaC0)',
    border: 'none',
    paddingRight: '4px',
  },
  '.cm-activeLineGutter': { background: 'light-dark(#eef2f9, #2d3b51)', color: 'light-dark(#5b6b85, #b8cae7)' },
  '.cm-activeLine': { background: 'rgba(58, 109, 240, 0.045)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    background: 'rgba(58, 109, 240, 0.18)',
  },
})

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) return String((error as { code: unknown }).code)
  return ''
}

function parentOf(target: string): string {
  const index = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  return index > 0 ? target.slice(0, index) : ''
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

export function App(): ReactElement {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [filePath, setFilePath] = useState('')
  const [dirty, setDirty] = useState(false)
  const [externalChanged, setExternalChanged] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [stats, setStats] = useState({ line: 1, col: 1, bytes: 0 })

  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const mtimeRef = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const filePathRef = useRef('')
  const savedText = useRef('')
  /** 引用的文件已经不在了：保存时问新位置，不往旧路径重建。 */
  const missingRef = useRef(false)
  const savedStateTimer = useRef<number | undefined>(undefined)
  const noticeTimer = useRef<number | undefined>(undefined)

  const flash = useCallback((message: string) => {
    setNotice(message)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2200)
  }, [])

  const setDirtyFlag = useCallback((next: boolean) => {
    dirtyRef.current = next
    setDirty(next)
    sdk.setContext({ 'focus.dirty': next })
    const name = baseName(filePathRef.current)
    sdk.setTitle(next ? `${name} •` : name)
  }, [])

  const setMissingState = useCallback((next: boolean) => {
    if (missingRef.current === next) return
    missingRef.current = next
    sdk.setMissing(next)
  }, [])

  const saveStateSoon = useCallback(() => {
    window.clearTimeout(savedStateTimer.current)
    savedStateTimer.current = window.setTimeout(() => {
      const view = viewRef.current
      if (!view) return
      sdk.saveState({
        stateVersion: 1,
        filePath: filePathRef.current,
        cursor: view.state.selection.main.head,
        scroll: view.scrollDOM.scrollTop,
      } satisfies EditorSessionState)
    }, SAVE_STATE_DEBOUNCE_MS)
  }, [])

  /** 另存为：写到用户挑的新路径，然后把窗口改指过去。 */
  const saveAs = useCallback(async (): Promise<boolean> => {
    const view = viewRef.current
    if (!view) return false
    const current = filePathRef.current
    const picked = await sdk.saveFile({
      title: '另存为',
      ...(parentOf(current) ? { defaultPath: parentOf(current) } : {}),
      ...(baseName(current) ? { defaultName: baseName(current) } : {}),
    })
    if (!picked) return false
    try {
      const result = await sdk.request<{ mtimeMs: number; size: number }>(
        'plugin:editor',
        'editor.writeFile',
        { path: picked, content: view.state.doc.toString(), expectedMtimeMs: null },
      )
      sdk.clearHistoryDraft(historyScope(current))
      savedText.current = view.state.doc.toString()
      filePathRef.current = picked
      setFilePath(picked)
      mtimeRef.current = result.mtimeMs
      setDirtyFlag(false)
      setExternalChanged(false)
      setMissingState(false)
      setStats((currentStats) => ({ ...currentStats, bytes: result.size }))
      sdk.retarget(`file:${picked}`)
      sdk.setTitle(baseName(picked))
      void sdk.request('plugin:editor', 'editor.watch', { path: picked }).catch(() => undefined)
      flash('已另存')
      saveStateSoon()
      return true
    } catch (error) {
      flash(`另存失败：${errorMessage(error)}`)
      return false
    }
  }, [flash, saveStateSoon, setDirtyFlag, setMissingState])

  const save = useCallback(async (): Promise<boolean> => {
    const view = viewRef.current
    if (!view) return false
    if (missingRef.current) return saveAs()
    const content = view.state.doc.toString()
    try {
      const result = await sdk.request<{ mtimeMs: number; size: number }>(
        'plugin:editor',
        'editor.writeFile',
        {
          path: filePathRef.current,
          content,
          expectedMtimeMs: mtimeRef.current,
        },
      )
      mtimeRef.current = result.mtimeMs
      savedText.current = content
      sdk.clearHistoryDraft(historyScope(filePathRef.current))
      setDirtyFlag(view.state.doc.toString() !== content)
      setExternalChanged(false)
      setStats((current) => ({ ...current, bytes: result.size }))
      flash('已保存')
      saveStateSoon()
      return true
    } catch (error) {
      const message = errorMessage(error)
      if (errorCode(error) === 'E_NOT_FOUND') {
        setMissingState(true)
        return saveAs()
      }
      if (message.includes('外部修改')) setExternalChanged(true)
      flash(`保存失败：${message}`)
      return false
    }
  }, [flash, saveAs, saveStateSoon, setDirtyFlag, setMissingState])

  const reloadFromDisk = useCallback(async () => {
    const view = viewRef.current
    if (!view) return
    try {
      const file = await sdk.request<{ content: string; mtimeMs: number; size: number }>(
        'plugin:editor',
        'editor.readFile',
        { path: filePathRef.current },
      )
      const cursor = Math.min(view.state.selection.main.head, file.content.length)
      const before = view.state.doc.toString()
      savedText.current = file.content
      if (before !== file.content) sdk.clearHistoryDraft(historyScope(filePathRef.current), true)
      view.dispatch({
        annotations: historyReplay.of(true),
        changes: { from: 0, to: view.state.doc.length, insert: file.content },
        selection: { anchor: cursor },
      })
      mtimeRef.current = file.mtimeMs
      setDirtyFlag(false)
      setExternalChanged(false)
      setMissingState(false)
      setStats((current) => ({ ...current, bytes: file.size }))
      flash('已从磁盘重新加载')
    } catch (error) {
      flash(`重新加载失败：${errorMessage(error)}`)
    }
  }, [flash, setDirtyFlag, setMissingState])

  const mountEditor = useCallback((content: string, cursor = 0, scroll = 0) => {
    const host = hostRef.current
    if (!host) return
    viewRef.current?.destroy()
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: content,
        selection: { anchor: Math.min(cursor, content.length) },
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          dropCursor(),
          indentOnInput(),
          bracketMatching(),
          foldGutter(),
          highlightSelectionMatches(),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          keymap.of([
            ...defaultKeymap,
            ...searchKeymap,
            ...foldKeymap,
            indentWithTab,
          ]),
          languageFor(filePathRef.current),
          EditorView.lineWrapping,
          editorTheme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const before = update.startState.doc.toString()
              const after = update.state.doc.toString()
              if (!update.transactions.some((transaction) => transaction.annotation(historyReplay))) {
                sdk.recordHistory('编辑文本', historyScope(filePathRef.current), before, after, 'text')
              }
              setDirtyFlag(after !== savedText.current)
            }
            if (update.docChanged || update.selectionSet || update.geometryChanged) {
              const head = update.state.selection.main.head
              const line = update.state.doc.lineAt(head)
              setStats({
                line: line.number,
                col: head - line.from + 1,
                bytes: new TextEncoder().encode(update.state.doc.toString()).length,
              })
              saveStateSoon()
            }
          }),
        ],
      }),
    })
    viewRef.current = view
    requestAnimationFrame(() => {
      view.scrollDOM.scrollTop = scroll
      view.focus()
    })
  }, [saveStateSoon, setDirtyFlag])

  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const init = await sdk.whenReady
        const state = (init.state ?? {}) as EditorSessionState
        if (!state.filePath) throw new Error('窗口没有文件路径')
        if (disposed) return
        filePathRef.current = state.filePath
        setFilePath(state.filePath)
        const file = await sdk.request<{ content: string; mtimeMs: number; size: number }>(
          'plugin:editor',
          'editor.readFile',
          { path: state.filePath },
        )
        if (disposed) return
        mtimeRef.current = file.mtimeMs
        setStats((current) => ({ ...current, bytes: file.size }))
        sdk.setTitle(baseName(state.filePath))
        savedText.current = file.content
        const recovered = await sdk.readHistory<string>(historyScope(state.filePath))
        if (disposed) return
        mountEditor(recovered ?? file.content, state.cursor ?? 0, state.scroll ?? 0)
        setDirtyFlag(recovered != null && recovered !== file.content)
        void sdk.request('plugin:editor', 'editor.watch', { path: state.filePath }).catch(() => undefined)
        setPhase('ready')
      } catch (error) {
        if (disposed) return
        if (errorCode(error) === 'E_NOT_FOUND') {
          // 窗口引用的文件被移走/删掉了：照样打开一个空白文档，标题划掉，
          // 保存时让用户挑新位置。
          sdk.setTitle(baseName(filePathRef.current))
          setMissingState(true)
          mountEditor('')
          setPhase('ready')
          flash('文件已不在原处；保存时会问存到哪儿')
          return
        }
        setError(errorMessage(error))
        setPhase('error')
      }
    })()
    return () => {
      disposed = true
      viewRef.current?.destroy()
      viewRef.current = null
    }
  }, [mountEditor, setDirtyFlag])

  useEffect(() => sdk.onHistoryApply<string>(historyScope(filePath), (content, previous) => {
    const view = viewRef.current
    if (!view || view.state.doc.toString() !== previous) throw new Error('当前文本已变化，无法应用这次编辑')
    const anchor = Math.min(view.state.selection.main.head, content.length)
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: content },
      annotations: historyReplay.of(true),
      selection: { anchor },
    })
  }), [filePath])

  useEffect(() => {
    if (phase !== 'ready') return
    const offCommand = sdk.onRequest('window.command', async (payload) => {
      const commandId = (payload as { commandId?: string } | null)?.commandId
      if (commandId === 'editor.save') {
        await save()
        return { handled: true }
      }
      return { handled: false }
    })
    // 组关闭时的「保存全部并关闭」走这里；dryRun 是能力探针，不落盘。
    const offSave = sdk.onRequest('window.save', async (payload) => {
      if ((payload as { dryRun?: boolean } | null)?.dryRun === true) return { supported: true }
      const ok = await save()
      if (!ok) throw new Error('保存失败')
      return { saved: true }
    })
    return () => {
      offCommand()
      offSave()
    }
  }, [phase, save])

  useEffect(() => {
    if (phase !== 'ready') return
    const off = sdk.onEvent('editor.changed', (payload) => {
      const event = payload as { path?: string; missing?: boolean } | null
      if (!event || event.path !== filePathRef.current) return
      if (event.missing) {
        setMissingState(true)
        flash('文件已不在原处；保存时会问存到哪儿')
        return
      }
      if (!dirtyRef.current) {
        void reloadFromDisk()
      } else {
        setExternalChanged(true)
      }
    })
    return off
  }, [flash, phase, reloadFromDisk, setMissingState])

  useEffect(() => {
    if (phase !== 'ready') return
    const off = sdk.onBeforeClose(async () => {
      if (!dirtyRef.current) return true
      const choice = await sdk.confirm({
        title: '未保存的修改',
        message: `${baseName(filePathRef.current)} 有未保存的修改。`,
        detail: '关闭前是否保存？',
        buttons: ['取消', '不保存关闭', '保存并关闭'],
        cancelId: 0,
        defaultId: 2,
      })
      if (choice === 0) return false
      if (choice === 2) return save()
      return true
    })
    return off
  }, [phase, save])

  const fileName = filePath ? baseName(filePath) : '编辑器'

  return (
    <div className="editor-app">
      <header className="editor-toolbar">
        <div className="file-block">
          <span className="file-name">
            {fileName}
            {dirty ? <span className="dirty-dot" title={t('有未保存的修改', 'Unsaved changes')} /> : null}
          </span>
          <span className="file-path" title={filePath}>
            {filePath}
          </span>
        </div>
        <button
          type="button"
          className={`save-button ${dirty ? 'active' : ''}`}
          disabled={phase !== 'ready' || !dirty}
          onClick={() => void save()}
          title={t('保存（⌘S / Ctrl+S）', 'Save (⌘S / Ctrl+S)')}
        >
          {t('保存', 'Save')}
        </button>
      </header>

      {externalChanged ? (
        <div className="external-banner">
          <span>{t('文件已在外部被修改。', 'This file was modified outside StoryMaker.')}</span>
          <button type="button" onClick={() => void reloadFromDisk()}>
            {t('重新加载', 'Reload')}
          </button>
        </div>
      ) : null}

      <div className="editor-host-wrap" data-context-scope="editor">
        {phase === 'error' ? (
          <div className="editor-error">
            <div>{t('无法打开文件', 'Could not open the file')}</div>
            <pre>{error}</pre>
          </div>
        ) : phase === 'loading' ? (
          <div className="editor-loading">{t('正在读取…', 'Loading…')}</div>
        ) : null}
        <div ref={hostRef} className="editor-host" />
      </div>

      <footer className="editor-status">
        <span>
          行 {stats.line}，列 {stats.col}
        </span>
        <span>{formatBytes(stats.bytes)}</span>
        <span className="status-spacer" />
        <span>{dirty ? '未保存' : '已同步'}</span>
      </footer>

      {notice ? <div className="editor-toast">{notice}</div> : null}
    </div>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
