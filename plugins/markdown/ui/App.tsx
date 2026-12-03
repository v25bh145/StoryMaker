import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from '@tiptap/markdown'
import Placeholder from '@tiptap/extension-placeholder'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { mergeAttributes, type JSONContent } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { TableKit } from '@tiptap/extension-table'
import { Mathematics } from '@tiptap/extension-mathematics'
import 'katex/dist/katex.min.css'
import { bridge } from '@storymaker/plugin-sdk'
import { setImagePicker, setLatexPrompt, SlashCommands } from './slash-menu'

const sdk = bridge()
sdk.enableHistoryShortcuts()
const historyScope = (path: string) => JSON.stringify(['markdown', path])

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mkd']

interface BubbleButton {
  command: 'bold' | 'italic' | 'strike' | 'code'
  label: string
  title: string
  run: (editor: ReturnType<typeof useEditor>) => void
}

const BUBBLE_BUTTONS: BubbleButton[] = [
  { command: 'bold', label: 'B', title: '加粗 ⌘B', run: (editor) => editor?.chain().focus().toggleBold().run() },
  { command: 'italic', label: 'I', title: '斜体 ⌘I', run: (editor) => editor?.chain().focus().toggleItalic().run() },
  { command: 'strike', label: 'S', title: '删除线', run: (editor) => editor?.chain().focus().toggleStrike().run() },
  { command: 'code', label: '</>', title: '行内代码', run: (editor) => editor?.chain().focus().toggleCode().run() },
]

const baseName = (target: string): string => target.split('/').pop() ?? target

interface SavedImage {
  path: string
  url: string
}

/**
 * 文档里存绝对路径（跨工具可读），渲染时转成 asset:// 交给主进程读盘。
 * 序列化走的是节点属性 src，所以写回文件仍然是路径。
 */
const assetSrc = (src: string): string =>
  src && !src.startsWith('asset://') && !src.startsWith('data:')
    ? `asset://image?path=${encodeURIComponent(src)}`
    : src

const MarkdownImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const src = typeof HTMLAttributes.src === 'string' ? assetSrc(HTMLAttributes.src) : HTMLAttributes.src
    return ['img', mergeAttributes(this.options.HTMLAttributes, { ...HTMLAttributes, src })]
  },
})

const readBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? '').split(',')[1] ?? '')
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })

const isMarkdownPath = (target: string): boolean => {
  const lower = target.toLowerCase()
  return MARKDOWN_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

const errorCode = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error) return String((error as { code: unknown }).code)
  return ''
}

const parentOf = (target: string): string => {
  const index = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  return index > 0 ? target.slice(0, index) : ''
}

const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

interface ReadResult {
  path: string
  content: string
  size: number
  mtimeMs: number
}

interface WriteResult {
  path: string
  size: number
  mtimeMs: number
}

export function App(): ReactElement {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [failure, setFailure] = useState('')
  const [filePath, setFilePath] = useState('')
  const [dirty, setDirty] = useState(false)
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)
  const [external, setExternal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [prompt, setPrompt] = useState<{ title: string; label: string; value: string } | null>(null)
  const [promptValue, setPromptValue] = useState('')
  const promptResolve = useRef<((value: string | null) => void) | null>(null)

  const dirtyRef = useRef(false)
  const mtimeRef = useRef<number | null>(null)
  const pathRef = useRef('')
  /** 引用的文件已经不在了：保存时问新位置。 */
  const missingRef = useRef(false)
  const applyingRef = useRef(true)
  const savedDocument = useRef('')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flash = useCallback((kind: 'info' | 'error', text: string) => {
    setToast({ kind, text })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2200)
  }, [])

  const askPrompt = useCallback(
    (options: { title: string; label: string; value: string }): Promise<string | null> =>
      new Promise<string | null>((resolve) => {
        // 上一次没结算的弹窗按取消处理，避免 Promise 悬着。
        promptResolve.current?.(null)
        promptResolve.current = resolve
        setPromptValue(options.value)
        setPrompt(options)
      }),
    [],
  )

  const settlePrompt = useCallback((value: string | null) => {
    promptResolve.current?.(value)
    promptResolve.current = null
    setPrompt(null)
  }, [])

  const setMissingState = useCallback((next: boolean) => {
    if (missingRef.current === next) return
    missingRef.current = next
    sdk.setMissing(next)
  }, [])

  const setDirtyFlag = useCallback((next: boolean) => {
    dirtyRef.current = next
    setDirty(next)
    sdk.setContext({ 'focus.dirty': next })
    const name = baseName(pathRef.current)
    sdk.setTitle(next ? `${name} •` : name)
  }, [])

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false, link: { openOnClick: false, autolink: true } }),
      Markdown.configure({ indentation: { style: 'space', size: 2 } }),
      Placeholder.configure({ placeholder: '开始写 Markdown…（输入 “/” 插入块）' }),
      TaskList,
      TaskItem.configure({ nested: true }),
      MarkdownImage.configure({ inline: false, allowBase64: false }),
      TableKit.configure({ table: { resizable: false } }),
      Mathematics.configure({ katexOptions: { throwOnError: false } }),
      SlashCommands,
    ],
    content: '',
    editorProps: { attributes: { class: 'md-prose', spellcheck: 'false' } },
    onUpdate: ({ editor, transaction }) => {
      if (applyingRef.current) return
      const before = transaction.before.toJSON() as JSONContent
      const after = editor.getJSON()
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        sdk.recordHistory('编辑 Markdown', historyScope(pathRef.current), before, after, 'markdown')
      }
      setDirtyFlag(JSON.stringify(after) !== savedDocument.current)
    },
  })

  // 调试/自动化接缝：iframe 是独立文档，外部拿不到编辑器实例。
  useEffect(() => {
    ;(window as unknown as { __md?: unknown }).__md = { editor, askPrompt }
  }, [editor, askPrompt])

  const applyContent = useCallback(
    (content: string) => {
      if (!editor) return
      applyingRef.current = true
      try {
        editor.commands.setContent(content, { contentType: 'markdown', emitUpdate: false })
        savedDocument.current = JSON.stringify(editor.getJSON())
      } finally {
        applyingRef.current = false
      }
    },
    [editor],
  )

  const insertImage = useCallback(
    async (input: { data?: string; sourcePath?: string; extension?: string; alt?: string }) => {
      if (!editor) return
      try {
        const saved = await sdk.request<SavedImage>('main', 'fs.saveImage', input)
        editor.chain().focus().setImage({ src: saved.path, alt: input.alt ?? '' }).run()
      } catch (error) {
        flash('error', `插入图片失败：${(error as Error).message}`)
      }
    },
    [editor, flash],
  )

  const onPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      const file = Array.from(event.clipboardData.files).find((item) => item.type.startsWith('image/'))
      if (!file) return
      event.preventDefault()
      void readBase64(file)
        .then((data) => insertImage({ data, extension: file.type.split('/')[1] ?? 'png', alt: file.name }))
        .catch((error: Error) => flash('error', `粘贴图片失败：${error.message}`))
    },
    [flash, insertImage],
  )

  const saveAs = useCallback(async (): Promise<boolean> => {
    if (!editor) return false
    const current = pathRef.current
    const picked = await sdk.saveFile({
      title: '另存为',
      ...(parentOf(current) ? { defaultPath: parentOf(current) } : {}),
      ...(baseName(current) ? { defaultName: baseName(current) } : {}),
    })
    if (!picked) return false
    setBusy(true)
    try {
      const document = JSON.stringify(editor.getJSON())
      const markdown = editor.getMarkdown()
      const content = markdown.endsWith('\n') ? markdown : `${markdown}\n`
      const result = await sdk.request<WriteResult>('plugin:markdown', 'markdown.writeFile', {
        path: picked,
        content,
        expectedMtimeMs: null,
      })
      sdk.clearHistoryDraft(historyScope(current))
      savedDocument.current = document
      pathRef.current = picked
      setFilePath(picked)
      mtimeRef.current = result.mtimeMs
      setDirtyFlag(false)
      setExternal(null)
      setMissingState(false)
      sdk.retarget(`md:${picked}`)
      sdk.setTitle(baseName(picked))
      void sdk.request('plugin:markdown', 'markdown.watch', { path: picked }).catch(() => undefined)
      flash('info', '已另存')
      return true
    } catch (error) {
      flash('error', `另存失败：${errorMessage(error)}`)
      return false
    } finally {
      setBusy(false)
    }
  }, [editor, flash, setDirtyFlag, setMissingState])

  const save = useCallback(async (): Promise<boolean> => {
    const target = pathRef.current
    if (!target || !editor) return false
    if (missingRef.current) return saveAs()
    setBusy(true)
    try {
      const document = JSON.stringify(editor.getJSON())
      const markdown = editor.getMarkdown()
      const content = markdown.endsWith('\n') ? markdown : `${markdown}\n`
      const result = await sdk.request<WriteResult>('plugin:markdown', 'markdown.writeFile', {
        path: target,
        content,
        expectedMtimeMs: mtimeRef.current ?? undefined,
      })
      mtimeRef.current = result.mtimeMs
      savedDocument.current = document
      sdk.clearHistoryDraft(historyScope(target))
      setDirtyFlag(JSON.stringify(editor.getJSON()) !== document)
      setExternal(null)
      flash('info', '已保存')
      return true
    } catch (error) {
      const message = errorMessage(error)
      if (errorCode(error) === 'E_NOT_FOUND') {
        setMissingState(true)
        return saveAs()
      }
      setExternal(message)
      flash('error', `保存失败：${message}`)
      return false
    } finally {
      setBusy(false)
    }
  }, [editor, flash, saveAs, setDirtyFlag, setMissingState])

  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const init = await sdk.whenReady
        const state = (init.state ?? {}) as { filePath?: string }
        const target = typeof state.filePath === 'string' ? state.filePath : ''
        if (!target) throw new Error('窗口没有文件路径')
        if (!isMarkdownPath(target)) throw new Error('不是 Markdown 文件（.md / .markdown / .mkd）')
        pathRef.current = target

        const file = await sdk.request<ReadResult>('plugin:markdown', 'markdown.readFile', {
          path: target,
        })
        if (disposed) return

        mtimeRef.current = file.mtimeMs
        setFilePath(target)
        setPhase('ready')
        sdk.setTitle(baseName(target))
        void sdk.request('plugin:markdown', 'markdown.watch', { path: target }).catch(() => undefined)
        applyContent(file.content)
        const recovered = await sdk.readHistory<JSONContent>(historyScope(target))
        if (!disposed && recovered && !dirtyRef.current) {
          editor.commands.setContent(recovered, { emitUpdate: false })
          setDirtyFlag(JSON.stringify(recovered) !== savedDocument.current)
        }
      } catch (error) {
        if (disposed) return
        if (errorCode(error) === 'E_NOT_FOUND') {
          setMissingState(true)
          setFilePath(pathRef.current)
          setPhase('ready')
          sdk.setTitle(baseName(pathRef.current))
          applyContent('')
          flash('info', '文件已不在原处；保存时会问存到哪儿')
          return
        }
        setFailure(errorMessage(error))
        setPhase('error')
      }
    })()
    return () => {
      disposed = true
      const target = pathRef.current
      if (target) void sdk.request('plugin:markdown', 'markdown.unwatch', { path: target }).catch(() => undefined)
    }
  }, [applyContent])

  useEffect(() => {
    void sdk.onEvent('markdown.changed', (payload) => {
      const change = payload as { path?: string; mtimeMs?: number; missing?: boolean }
      if (change.path !== pathRef.current) return
      if (change.missing) {
        setMissingState(true)
        setExternal('文件已不在原处；保存时会问存到哪儿')
        return
      }
      if (dirtyRef.current) {
        setExternal('文件已被外部修改，保存会覆盖对方的内容')
        return
      }
      if (typeof change.mtimeMs !== 'number') return
      void sdk
        .request<ReadResult>('plugin:markdown', 'markdown.readFile', { path: pathRef.current })
        .then((file) => {
          mtimeRef.current = file.mtimeMs
          setMissingState(false)
          applyContent(file.content)
          flash('info', '文件已在外部更新，已重新载入')
        })
        .catch(() => setExternal('文件已被删除或移动'))
    })
  }, [applyContent, flash, setMissingState])

  useEffect(() => {
    setLatexPrompt((mode) =>
      askPrompt({
        title: mode === 'inline' ? '行内公式' : '块级公式',
        label: 'LaTeX',
        value: mode === 'inline' ? 'x^2 + y^2 = z^2' : '\\frac{a}{b} = c',
      }),
    )
    return () => setLatexPrompt(null)
  }, [askPrompt])

  useEffect(() => {
    setImagePicker(async () => {
      const picked = await sdk.request<string | null>('main', 'dialog.openImage')
      if (!picked) return null
      const saved = await sdk.request<SavedImage>('main', 'fs.saveImage', { sourcePath: picked })
      return saved.path
    })
    return () => setImagePicker(null)
  }, [])

  useEffect(() => sdk.onHistoryApply<JSONContent>(historyScope(filePath), (document) => {
    editor?.commands.setContent(document, { emitUpdate: false })
    setDirtyFlag(JSON.stringify(document) !== savedDocument.current)
  }), [editor, filePath, setDirtyFlag])

  useEffect(() => {
    const offCommand = sdk.onRequest('window.command', async (payload) => {
      const commandId = (payload as { commandId?: string } | null)?.commandId
      if (commandId === 'markdown.save') {
        await save()
        return { handled: true }
      }
      return { handled: false }
    })
    const offSave = sdk.onRequest('window.save', async (payload) => {
      if ((payload as { dryRun?: boolean } | null)?.dryRun) return { supported: true }
      const saved = await save()
      if (!saved) throw new Error('保存失败')
      return { saved: true }
    })
    const offClose = sdk.onBeforeClose(async () => {
      if (!dirtyRef.current) return true
      const choice = await sdk.confirm({
        title: '关闭窗口',
        message: `「${baseName(pathRef.current)}」还有未保存的修改`,
        detail: '关掉之后这些修改就没了。',
        buttons: ['取消', '不保存关闭', '保存并关闭'],
        cancelId: 0,
        defaultId: 2,
      })
      if (choice === 2) return save()
      return choice === 1
    })
    return () => { offCommand(); offSave(); offClose() }
  }, [save])

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void save()
      }
    },
    [save],
  )

  const wordCount = useMemo(() => {
    if (!editor) return 0
    const text = editor.getText().trim()
    return text ? text.replace(/\s+/g, '').length : 0
  }, [editor, editor?.state.doc])

  if (phase === 'error') {
    return (
      <div className="md-app md-error">
        <div className="md-error-title">{t('Markdown 窗口打开失败', 'Could not open the Markdown file')}</div>
        <div className="md-error-path">{filePath || t('（未知路径）', '(Unknown path)')}</div>
        <pre className="md-error-detail">{failure}</pre>
      </div>
    )
  }

  return (
    <div className="md-app" onKeyDown={onKeyDown}>
      <header className="md-header" data-context-scope="markdown">
        <div className="md-heading">
          <span className="md-title">{filePath ? baseName(filePath) : 'Markdown'}</span>
          <span className="md-kind">markdown</span>
        </div>
        <div className="md-path" title={filePath}>
          {filePath}
        </div>
        <button
          className="md-save"
          type="button"
          disabled={busy || phase === 'loading'}
          title={t('保存这个文件的 Markdown 源码', 'Save this Markdown file')}
          onClick={() => void save()}
        >
          {busy ? t('保存中…', 'Saving…') : dirty ? t('保存', 'Save') : t('已保存', 'Saved')}
        </button>
      </header>

      {external ? (
        <div className="md-banner" role="status">
          {external}
        </div>
      ) : null}

      {phase === 'loading' ? (
        <div className="md-loading">{t('正在读取…', 'Loading…')}</div>
      ) : (
        <div className="md-body" onPaste={onPaste}>
          <EditorContent editor={editor} />
          {editor ? (
            <BubbleMenu
              editor={editor}
              data-bubble-menu="true"
              options={{ placement: 'top', offset: 8 }}
              shouldShow={({ from, to }) => from !== to}
            >
              <div className="md-bubble">
                {BUBBLE_BUTTONS.map((button) => (
                  <button
                    key={button.command}
                    type="button"
                    data-command={button.command}
                    title={button.title}
                    className={editor.isActive(button.command) ? 'md-bubble-active' : ''}
                    // 保留选区：mousedown 不抢焦点，click 时执行命令。
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => button.run(editor)}
                  >
                    {button.label}
                  </button>
                ))}
              </div>
            </BubbleMenu>
          ) : null}
        </div>
      )}

      <footer className="md-status">
        <span>
          {t(`${wordCount} 字`, `${wordCount} characters`)}{dirty ? t(' • 未保存', ' • Unsaved') : t(' • 已同步', ' • Saved')}
        </span>
        <span className="md-hint">{t('⌘S 保存', '⌘S Save')}</span>
      </footer>

      {prompt ? (
        <div
          className="md-prompt-shield"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) settlePrompt(null)
          }}
        >
          <div className="md-prompt" role="dialog" aria-label={prompt.title}>
            <div className="md-prompt-title">{prompt.title}</div>
            <label className="md-prompt-label">
              {prompt.label}
              <input
                className="md-prompt-input"
                autoFocus
                value={promptValue}
                onChange={(event) => setPromptValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    settlePrompt(promptValue.trim() || null)
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    settlePrompt(null)
                  }
                }}
              />
            </label>
            <div className="md-prompt-actions">
              <button type="button" className="md-prompt-button" onMouseDown={() => settlePrompt(null)}>
                {t('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="md-prompt-button md-prompt-primary"
                onMouseDown={() => settlePrompt(promptValue.trim() || null)}
              >
                {t('插入', 'Insert')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div className={`md-toast ${toast.kind === 'error' ? 'md-toast-error' : ''}`}>{toast.text}</div>
      ) : null}
    </div>
  )
}
