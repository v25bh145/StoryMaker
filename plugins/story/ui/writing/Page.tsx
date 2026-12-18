import { Compare } from './Compare'
import { lineChanges, patchBlocks } from './changes'
import { Find } from './Find'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { markdownEngine } from '../../../markdown/ui/engine'
import { useAnnotations } from '../Annotations'
import { messageOf, sdk, call } from '../api'
import type { GraphNode } from '../graph/model'
import type { NodeTarget } from '../graph/Records'
import { nodeLabel } from '../copy'
import { Backlinks } from './Backlinks'
import {
  uid,
  edited,
  chapterName,
  documentFor,
  paragraphKey,
  type Anchor,
  type Chapter,
  type Library,
  type Work,
  type Workspace,
} from './model'
import { Assistant, Review } from './Tools'
import { defaults, combo, shortcutText, type Keys } from '../../../settings/ui/commands'

type Props = {
  lib: Library
  dbPath: string
  workspace: Workspace
  work: Work
  id: number
  nodes: GraphNode[]
  bar: ReactNode
  keys: Keys
  change: (value: Chapter, label?: string, group?: string) => void
  jump: (dest: { id: number; anchor?: Anchor; block?: string }) => void
  open: (target: NodeTarget) => void
  target?: { id: number; anchor?: Anchor; block?: string; editNote?: boolean }
  saving: boolean
  locked: boolean
  toggleLock: () => void
  scroll: (top: number) => void
  committed: (value: Chapter) => Promise<void>
  stale: boolean
  reset: () => void
  persist: () => Promise<boolean>
}
type Tool = 'compare' | 'note' | 'link' | 'assistant' | 'review'
const key = new PluginKey('writing')
const symbols = {
  compare: 'M4 3h16v18H4z M12 3v18 M6 9h4 M14 15h4m-2-2v4',
  lock: 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0',
  assistant: 'M10 3c1 6 2 8 8 9-6 1-7 3-8 9-1-6-2-8-8-9 6-1 7-3 8-9ZM19 2v6m-3-3h6',
  review: 'M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0M4 6v12c0 3 7 3 8 3M20 6v6M4 12q2 3 9 3m2 3 2 2 5-6',
}
function Icon({ name }: { name: keyof typeof symbols }) {
  if (name === 'assistant')
    return (
      <svg width="23" height="23" viewBox="0 0 80 88" fill="none" strokeWidth="4" strokeLinejoin="round">
        <defs>
          <linearGradient id="fox-outline" x2="1" y2="1">
            <stop stopColor="#ffb32b" />
            <stop offset=".48" stopColor="#fa5b45" />
            <stop offset="1" stopColor="#9355ef" />
          </linearGradient>
        </defs>
        <g stroke="url(#fox-outline)">
          <path d="M14 39Q7 20 18 4Q26 8 37 24L44 24Q60 11 72 8Q72 27 64 42Q67 48 74 50L60 56Q63 62 54 65C44 69 35 55 24 56Q36 77 60 83Q33 81 23 70L23 77Q13 69 16 59L6 65Q7 52 15 47L4 49Z" />
          <path d="M26 39Q37 36 42 46Q31 45 26 39ZM55 46Q54 40 61 38L56 48M50 58L56 58L53 61Z" />
        </g>
      </svg>
    )
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={symbols[name]} />
    </svg>
  )
}
export function Page(props: Props) {
  const { lib, work, id, change, locked, dbPath, workspace, nodes, keys } = props
  const value = work.value
  const { blocks, notes, links } = value
  const latest = useRef(value)
  const [tool, setTool] = useState<Tool>()
  const [menu, setMenu] = useState<{ x: number; y: number }>()
  const [anchor, setAnchor] = useState<Anchor>()
  const [noteBody, setNoteBody] = useState('')
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [positions, setPositions] = useState<Record<string, number>>({})
  const [cursor, setCursor] = useState(0)
  const scroller = useRef<HTMLDivElement>(null)
  const annotations = useAnnotations()
  const [find, setFind] = useState<{ replace: boolean }>()
  const [composition, setComposition] = useState(0)
  const rows = useMemo(() => lineChanges(work.original, blocks), [work.original, blocks])
  const frozen = tool === 'compare' || locked || tool === 'review' || tool === 'note' || tool === 'link'
  const editor = useEditor({
    extensions: markdownEngine('在这里开始写作…'),
    editable: !frozen,
    editorProps: {
      // ProseMirror join() normalizes embedded newlines in the right paragraph.
      // Only remove the boundary so soft breaks and inline marks survive.
      handleKeyDown(view, event) {
        if (!view.editable || (event.key !== 'Backspace' && event.key !== 'Delete')) return false
        if (event.isComposing || view.composing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
        const { selection, doc, tr } = view.state
        const { $from } = selection
        if (!selection.empty || $from.depth !== 1) return false
        const boundary = event.key === 'Backspace' && !$from.parentOffset ? $from.before()
          : event.key === 'Delete' && $from.parentOffset === $from.parent.content.size ? $from.after() : null
        if (boundary === null) return false
        const { nodeBefore, nodeAfter } = doc.resolve(boundary)
        if (nodeBefore?.type.name !== 'paragraph' || nodeAfter?.type.name !== 'paragraph') return false
        if (!nodeBefore.content.size) tr.delete(boundary - nodeBefore.nodeSize, boundary)
        else tr.delete(boundary - 1, boundary + 1)
        view.dispatch(tr.scrollIntoView())
        return true
      },
      handleDOMEvents: {
        compositionend: () => {
          requestAnimationFrame(() => setComposition((c) => c + 1))
          return false
        },
      },
      attributes: { class: 'writing-editor', 'aria-label': '章节正文', spellcheck: 'false' },
    },
    onUpdate: ({ editor, transaction }) => {
      if (!transaction.docChanged) return
      const next = edited(editor, transaction, latest.current)
      latest.current = next
      const action = transaction.getMeta('writingHistory')
      if (action) change(next, action)
      else change(next, '编辑正文', 'writing-' + id)
    },
    onSelectionUpdate: ({ editor }) => setCursor(editor.state.selection.$from.index(0)),
  })
  const focus = (a: Anchor) => {
    if (
      !editor ||
      a.start < 0 ||
      a.stop > editor.state.doc.content.size ||
      editor.state.doc.textBetween(a.start, a.stop, '\n') !== a.quote
    ) {
      setCollapsed(false)
      requestAnimationFrame(() => document.getElementById('card-' + a.id)?.scrollIntoView({ block: 'nearest' }))
      return
    }
    editor.chain().focus().setTextSelection({ from: a.start, to: a.stop }).scrollIntoView().run()
  }
  const locate = (i: number) => {
    if (!editor || i < 0 || i >= blocks.length) return
    const from = editor.state.doc.resolve(0).posAtIndex(i, 0)
    editor
      .chain()
      .focus()
      .setTextSelection({ from: from + 1, to: from + editor.state.doc.child(i).nodeSize - 1 })
      .scrollIntoView()
      .run()
  }
  const markers = useRef<Decoration[]>([])
  const measure = () => {
    if (!editor || !scroller.current || editor.isDestroyed) return
    const root = editor.view.dom.getBoundingClientRect().top
    const next: Record<string, number> = {}
    for (const a of [...latest.current.notes, ...latest.current.links]) {
      if (a.start >= 0 && a.start <= editor.state.doc.content.size)
        next[a.id] = editor.view.coordsAtPos(a.start).top - root
    }
    setPositions(next)
  }
  useLayoutEffect(() => {
    if (!editor) return
    editor.registerPlugin(
      new Plugin({ key, props: { decorations: (state) => DecorationSet.create(state.doc, markers.current.slice()) } })
    )
    const observer = new ResizeObserver(measure)
    observer.observe(editor.view.dom)
    return () => {
      observer.disconnect()
      if (!editor.isDestroyed) editor.unregisterPlugin(key)
    }
  }, [editor])
  const loaded = useRef(false)
  useLayoutEffect(() => {
    if (!editor) return
    if (editor.view.composing) return
    markers.current = []
    if (!loaded.current || latest.current.blocks !== blocks) {
      const pos = editor.state.selection.from
      editor.commands.setContent(documentFor(editor, blocks), { emitUpdate: false })
      if (loaded.current) editor.commands.setTextSelection(Math.min(pos, editor.state.doc.content.size - 1))
      if (!loaded.current && scroller.current) scroller.current.scrollTop = workspace.scroll[id] ?? 0
      loaded.current = true
    }
    latest.current = value
    const doc = editor.state.doc
    const decorations: Decoration[] = []
    const lines = new Map<number, string>()
    const deleted = new Set<number>()
    for (const row of rows) {
      if (row.kind === 'remove') deleted.add(row.index)
      else if (row.kind) lines.set(row.index, row.kind)
    }
    doc.forEach((node, pos, i) => {
      const removal =
        (deleted.has(i) ? ' deleted-above' : '') +
        (i === blocks.length - 1 && deleted.has(i + 1) ? ' deleted-below' : '')
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: 'writing-line ' + (lines.get(i) ?? '') + removal,
          'data-line': String(i + 1),
        })
      )
    })
    for (const a of [...notes, ...links]) {
      if (
        a.start < 0 ||
        a.stop > doc.content.size ||
        a.stop <= a.start ||
        doc.textBetween(a.start, a.stop, '\n') !== a.quote
      )
        continue
      decorations.push(
        Decoration.inline(a.start, a.stop, { class: 'body' in a ? 'note-mark' : 'link-mark', 'data-anchor': a.id })
      )
    }
    markers.current = decorations
    editor.view.dispatch(editor.state.tr.setMeta(key, true))
    measure()
  }, [editor, value, lib, composition, rows])
  useEffect(() => {
    editor?.setEditable(!frozen, false)
  }, [editor, frozen])
  useEffect(() => {
    const dest = props.target
    if (!editor || dest?.id !== id) return
    if (dest.editNote && dest.anchor && 'body' in dest.anchor && typeof dest.anchor.body === 'string' && !locked) {
      setAnchor(dest.anchor)
      setNoteBody(dest.anchor.body)
      setTool('note')
    } else if (dest.anchor) focus(dest.anchor)
    else if (dest.block) locate(blocks.findIndex((b) => b.id === dest.block))
  }, [editor, props.target])
  function start(next: Tool) {
    if (!editor || (frozen && next !== 'assistant')) return
    const { from: start, to: stop } = editor.state.selection
    const quote = editor.state.doc.textBetween(start, stop, '\n')
    if ((next === 'note' || next === 'link') && !quote.trim()) {
      setError('请先在本章选中文字')
      return
    }
    setError('')
    setNoteBody('')
    setSearch('')
    setAnchor({ start, stop, quote, id: uid() })
    setMenu(undefined)
    setFind(undefined)
    setTool(next)
  }
  function command(cmd: string) {
    if (!editor) return
    if (cmd === 'find' || cmd === 'replace') {
      if (tool === 'compare' || tool === 'review' || tool === 'note' || tool === 'link') return
      document.querySelector<HTMLTextAreaElement>('.chapter-find textarea')?.select()
      setFind({ replace: cmd === 'replace' })
      return
    }
    if (cmd === 'compare') {
      setFind(undefined)
      setTool('compare')
      return
    }
    if (cmd === 'lock') {
      props.toggleLock()
      setTool(undefined)
      return
    }
    if (cmd === 'undo' || cmd === 'redo') {
      if (!locked && tool !== 'note' && tool !== 'link' && tool !== 'review')
        void sdk.request('main', 'command.execute', { commandId: 'app.' + cmd }).catch(() => undefined)
      return
    }
    if (frozen && !['copy', 'selectAll', 'assistant'].includes(cmd)) return
    if (['note', 'link', 'assistant', 'review'].includes(cmd)) return start(cmd as Tool)
    if (cmd === 'save') return void props.persist()
    if (cmd === 'bold') editor.chain().focus().toggleBold().run()
    if (cmd === 'italic') editor.chain().focus().toggleItalic().run()
    if (cmd === 'selectAll') editor.chain().focus().selectAll().run()
    if (cmd === 'copy' || cmd === 'cut') {
      editor.commands.focus()
      document.execCommand(cmd)
    }
    if (cmd === 'paste')
      void navigator.clipboard
        .readText()
        .then((text) => editor.chain().focus().insertContent(text, { contentType: 'markdown' }).run())
        .catch((e) => setError(messageOf(e)))
  }
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (editor?.isDestroyed) return
      if (e.isComposing || editor?.view.composing) return
      if (
        (combo(e) === keys.find || combo(e) === keys.replace) &&
        combo(e) &&
        !(e.target as Element)?.closest('.writing-panel')
      ) {
        e.preventDefault()
        e.stopImmediatePropagation()
        command(combo(e) === keys.find ? 'find' : 'replace')
        return
      }
      if (e.key === 'Escape') {
        if (find) {
          if (!(e.target as Element)?.closest('.chapter-find')) setFind(undefined)
          return
        }
        setMenu(undefined)
        setTool(undefined)
        return
      }
      const field = e.target instanceof Element && e.target.closest('input, textarea, select')
      if (field) return
      const chord = combo(e)
      const action = chord === 'Mod+Y' && e.ctrlKey && !e.metaKey ? 'redo'
        : Object.keys(keys).find((k) => k !== 'sidebar' && keys[k] === chord && chord)
      if (chord === keys.sidebar || (action !== 'undo' && action !== 'redo'
        && e.target instanceof Element && e.target.closest('.writing-panel'))) return
      if (action || Object.values(defaults).includes(chord)) {
        if (action && ['cut', 'copy', 'paste', 'selectAll'].includes(action) && defaults[action] === chord && !frozen)
          return
        e.preventDefault()
        e.stopImmediatePropagation()
        if (action) command(action)
      }
    }
    window.addEventListener('keydown', listener, true)
    return () => window.removeEventListener('keydown', listener, true)
  })
  if (!editor) return null
  const hints: Record<string, string> = {
    compare: '逐段对照本机草稿与库中正文，可单独恢复一处改动。',
    review: '检查草稿和批注，选择直接写入或先分析节点变化。',
    assistant: '针对选区或光标所在位置提出修改要求。',
    link: '把选中文字关联到节点、批注或段落。',
    note: '在页边为选中的文字写批注。',
  }
  const button = (cmd: string, label: string, content: ReactNode = label) => (
    <button
      key={cmd}
      title={label + (keys[cmd] ? ' ' + shortcutText(keys[cmd]) : '') + (hints[cmd] ? '\n' + hints[cmd] : '')}
      aria-description={hints[cmd]}
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()}
      disabled={frozen && !['compare', 'lock', 'assistant', 'copy'].includes(cmd)}
      onClick={() => {
        setMenu(undefined)
        command(cmd)
      }}
    >
      {content}
    </button>
  )
  const items =
    tool === 'link' || links.length
      ? [
          ...nodes.map((n) => ({
            target: n.id,
            label: nodeLabel(n.type) + ' ' + n.label,
            go: () => props.open({ type: n.type, id: Number(n.id.split(':')[1]) }),
          })),
          ...(annotations?.notes ?? []).map((n) => ({
            target: 'annotation:' + n.id,
            label: '批注 ' + n.body,
            go: () => annotations?.edit(n),
          })),
          ...lib.episodes.flatMap((ep) => {
            const chapter = workspace.work[ep.id]?.value
            if (!chapter) return []
            const title = chapterName(lib, ep)
            return [
              ...chapter.notes.map((n) => ({
                target: 'note:' + n.id,
                label: '批注 ' + title + ' ' + n.body,
                go: () => props.jump({ id: ep.id, anchor: n }),
              })),
              ...chapter.blocks.map((b, i) => ({
                target: paragraphKey(ep.id, b),
                label: title + ' 段 ' + (i + 1) + ' ' + b.md.slice(0, 90),
                go: () => props.jump({ id: ep.id, block: b.id }),
              })),
            ]
          }),
        ]
      : []
  const excluded = new Set<string>()
  if (anchor)
    editor.state.doc.forEach((n, pos, i) => {
      if (anchor.start < pos + n.nodeSize && anchor.stop > pos && blocks[i]) excluded.add(paragraphKey(id, blocks[i]))
    })
  const cards = [...notes, ...links].sort((a, b) => a.start - b.start)
  const close = () => {
    setTool(undefined)
    requestAnimationFrame(() => {
      if (!editor.isDestroyed) editor.commands.focus()
    })
  }
  const saveNote = () => {
    if (!anchor || !noteBody.trim()) return
    change(
      { ...value, notes: [...notes.filter((n) => n.id !== anchor.id), { ...anchor, body: noteBody.trim() }] },
      '编辑正文批注'
    )
    close()
  }
  return (
    <>
      <header className="writing-bar">
        {props.bar}
        <small title="保存到工作空间不会修改故事库，引用只保存在本机">
          {props.saving ? '保存中…' : work.dirty ? '' : '已入库'}
        </small>
        {button('compare', '查看对比改动', <Icon name="compare" />)}
        {button('lock', locked ? '解除锁定' : '锁定编辑', <Icon name={locked ? 'lock' : 'unlock'} />)}
        {button('assistant', '创作助手', <Icon name="assistant" />)}
        {button('review', '整理入库', <Icon name="review" />)}
        {!!cards.length && (
          <button title="显示或隐藏批注" onClick={() => setCollapsed(!collapsed)}>
            批注与关联 {cards.length}
          </button>
        )}
      </header>
      {find && <Find editor={editor} replace={find.replace} locked={frozen} close={() => setFind(undefined)} />}
      {props.stale && (
        <div className="banner error">
          库内正文已变化，已保留工作空间版本。请先备份本地文字再核对。
          <button
            onClick={async () => {
              if (
                (await sdk.confirm({
                  title: '重新载入正文',
                  message: '放弃未入库修改并读取库内版本？',
                  buttons: ['取消', '放弃并读取'],
                  cancelId: 0,
                  defaultId: 0,
                })) === 1
              )
                props.reset()
            }}
          >
            重新读取
          </button>
        </div>
      )}
      {error && (
        <p className="banner error" role="alert">
          {error}
          <button onClick={() => setError('')}>×</button>
        </p>
      )}
      <div
        className="writing-scroll"
        ref={scroller}
        onScroll={(e) => props.scroll(e.currentTarget.scrollTop)}
        onContextMenu={(e) => {
          if ((e.target as Element).closest('aside')) return
          e.preventDefault()
          setMenu({ x: Math.min(e.clientX, innerWidth - 260), y: Math.min(e.clientY, innerHeight - 110) })
        }}
        onMouseDown={() => setMenu(undefined)}
      >
        <div className="writing-sheet">
          <div
            className="writing-text"
            onClick={(e) => {
              const token = (e.target as Element).closest<HTMLElement>('[data-anchor]')?.dataset.anchor
              if (token) {
                setCollapsed(false)
                requestAnimationFrame(() =>
                  document.getElementById('card-' + token)?.scrollIntoView({ block: 'nearest' })
                )
              }
            }}
          >
            <EditorContent data-history-edit editor={editor} />
            {blocks[cursor] && <Backlinks target={paragraphKey(id, blocks[cursor])} />}
          </div>
          {!collapsed && cards.length > 0 && (
            <aside className="writing-margin">
              {cards.map((a, i) => {
                const note = 'body' in a
                const item = note ? null : items.find((t) => t.target === a.target)
                return (
                  <article
                    key={a.id}
                    id={'card-' + a.id}
                    style={{
                      marginTop: Math.max(
                        6,
                        (positions[a.id] ?? 0) - (i ? (positions[cards[i - 1].id] ?? 0) + 100 : 0)
                      ),
                    }}
                  >
                    <div className="writing-card-heading">
                      <small>{note ? '批注' : '关联'}</small>
                      {a.start < 0 && <small>原文已变动</small>}
                    </div>
                    <blockquote className="writing-card-quote">
                      {a.start < 0 ? a.quote : <button title="查看引用原文" onClick={() => focus(a)}>{a.quote}</button>}
                    </blockquote>
                    {note ? (
                      <>
                        <p className="writing-card-description">{a.body}</p>
                        <Backlinks target={'note:' + a.id} />
                      </>
                    ) : (
                      item
                        ? <button className="writing-card-target" onClick={item.go}>{item.label} ↗</button>
                        : <p className="writing-card-description muted">目标已删除 {a.label}</p>
                    )}
                    {!frozen && (
                      <footer>
                        {note && (
                          <button
                            onClick={() => {
                              setAnchor(a)
                              setNoteBody(a.body)
                              setTool('note')
                            }}
                          >
                            编辑
                          </button>
                        )}
                        <button
                          onClick={() =>
                            change(
                              {
                                ...value,
                                notes: notes.filter((n) => n.id !== a.id),
                                links: links.filter((n) => n.id !== a.id),
                              }
                            )
                          }
                        >
                          {note ? '删除' : '解除关联'}
                        </button>
                      </footer>
                    )}
                  </article>
                )
              })}
            </aside>
          )}
        </div>
      </div>
      {!tool && (
        <BubbleMenu editor={editor} className="writing-bubble">
          {button('bold', '加粗', <b>B</b>)}
          {button('italic', '斜体', <i>I</i>)}
          {button('copy', '复制')}
          {button('paste', '粘贴')}
          {button('link', '关联')}
          {button('note', '批注')}
          {button('assistant', '创作助手', <Icon name="assistant" />)}
        </BubbleMenu>
      )}
      {menu && (
        <div className="list-menu" style={{ left: menu.x, top: menu.y }}>
          {button(
            'assistant',
            '创作助手',
            <>
              <Icon name="assistant" /> 创作助手 <kbd>{keys.assistant}</kbd>
            </>
          )}
          {button(
            'review',
            '整理入库',
            <>
              <Icon name="review" /> 整理入库 <kbd>{keys.review}</kbd>
            </>
          )}
        </div>
      )}
      {(tool === 'note' || tool === 'link') && anchor && (
        <div className="writing-panel" role="dialog">
          <button className="writing-close" aria-label="关闭" title="关闭 Esc" onClick={close}>
            ×
          </button>
          <h3>{tool === 'note' ? '正文批注' : '关联到'}</h3>
          <blockquote>{anchor.quote.slice(0, 180)}</blockquote>
          {tool === 'note' ? (
            <>
              <textarea
                autoFocus
                value={noteBody}
                onChange={(e) => setNoteBody(e.target.value)}
                placeholder="输入批注"
              />
              <button className="primary" disabled={!noteBody.trim()} onClick={saveNote}>
                保存批注
              </button>
            </>
          ) : (
            <>
              <input
                autoFocus
                placeholder="搜索节点、批注或段落"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {items
                .filter((t) => t.label.includes(search))
                .map((t) => (
                  <button
                    className="writing-choice"
                    key={t.target}
                    disabled={excluded.has(t.target)}
                    onClick={() => {
                      if (excluded.has(t.target)) return
                      change(
                        { ...value, links: [...links, { ...anchor, target: t.target, label: t.label }] }
                      )
                      close()
                    }}
                  >
                    {t.label}
                    {excluded.has(t.target) ? '（自身段落）' : ''}
                  </button>
                ))}
            </>
          )}
        </div>
      )}
      {tool === 'compare' && (
        <Compare
          {...{ work, rows, close }}
          disabled={locked || props.stale}
          revertAll={() => {
            // Reverse adjacent removals at the same insertion point, keeping unaffected anchors intact.
            const patches = rows.filter((row) => row.kind).reverse().map(({ index, before, after }) => ({
              index, count: after ? 1 : 0, insert: before ? [before] : [],
            }))
            patchBlocks(editor, blocks, patches, '撤销全部正文改动')
          }}
          revert={({ index, before, after }) =>
            patchBlocks(
              editor,
              blocks,
              [{ index, count: after ? 1 : 0, insert: before ? [before] : [] }],
              '撤销单处正文改动'
            )
          }
        />
      )}
      {tool === 'assistant' && <Assistant {...{ dbPath, nodes, id, work, editor, anchor, locate, locked, close }} />}
      {tool === 'review' && (
        <Review
          {...{ dbPath, nodes, id, work, lib, editor, close }}
          targets={new Map(items.map((item) => [item.target, item.label]))}
          invalid={props.stale}
          committed={props.committed}
        />
      )}
    </>
  )
}
