import { Backlinks } from './writing/Backlinks'
import type { Note } from './writing/model'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent } from 'react'
import { call, messageOf, sdk } from './api'
import { FIELD_LABELS, nodeLabel } from './copy'
import type { NodeTarget } from './graph/Records'
import type { GraphNode } from './graph/model'
import { useStoryLocale } from './locale'
import { AnnotationMenu, annotationMenuPoint, type MenuPoint } from './AnnotationMenu'
import './annotations.css'

export type AnnotationTarget = NodeTarget & { field?: string; quote?: string; start?: number }
export type Annotation = {
  id: number
  type: string
  node_id: number
  field: string | null
  quote: string | null
  start: number | null
  body: string
}
type Draft = { target: AnnotationTarget; note?: Annotation }
type AnnotationContext = {
  notes: Annotation[]
  forNode: (target: NodeTarget) => Annotation[]
  add: (target: AnnotationTarget) => void
  edit: (note: Annotation) => void
  remove: (note: Annotation) => Promise<void>
  clear: () => Promise<boolean>
  error: string
}
const Context = createContext<AnnotationContext | null>(null)
const empty: Annotation[] = []

export const useAnnotations = () => useContext(Context)
const targetOf = (note: Annotation): AnnotationTarget => ({
  type: note.type, id: note.node_id, field: note.field ?? undefined, quote: note.quote ?? undefined, start: note.start ?? undefined,
})

export function AnnotationProvider({ dbPath, children }: { dbPath?: string; children: ReactNode }) {
  const parent = useAnnotations()
  if (parent || !dbPath) return <>{children}</>
  return <LibraryAnnotations key={dbPath} dbPath={dbPath}>{children}</LibraryAnnotations>
}

function LibraryAnnotations({ dbPath, children }: { dbPath: string; children: ReactNode }) {
  const t = useStoryLocale()
  const [notes, setNotes] = useState<Annotation[]>([])
  const [draft, setDraft] = useState<Draft>()
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const byNode = useMemo(() => {
    const index = new Map<string, Annotation[]>()
    for (const note of notes) {
      const key = `${note.type}:${note.node_id}`
      const list = index.get(key) ?? []
      list.push(note)
      index.set(key, list)
    }
    return index
  }, [notes])

  useEffect(() => {
    let request = 0
    const load = async () => {
      const current = ++request
      try {
        const result = await call<{ annotations: Annotation[] }>('story.annotations', { path: dbPath })
        if (current === request) setNotes(result.annotations)
      } catch (cause) {
        if (current === request) setError(messageOf(cause))
      }
    }
    void load()
    const offChange = sdk.onEvent('story.dbChanged', (payload) => {
      if ((payload as { dbPath?: string })?.dbPath === dbPath) void load()
    })
    const offRefresh = sdk.onEvent('story.refresh', () => void load())
    return () => { request += 1; offChange(); offRefresh() }
  }, [dbPath])

  const operation = async (topic: string, payload: object) => {
    setError('')
    try {
      await call(`story.${topic}`, { path: dbPath, body: payload }, 30_000)
      return true
    } catch (cause) {
      setError(messageOf(cause))
      return false
    }
  }
  const context: AnnotationContext = {
    notes, error,
    forNode: ({ type, id }) => byNode.get(`${type}:${id}`) ?? empty,
    add: (target) => { setError(''); setBody(''); setDraft({ target }) },
    edit: (note) => { setError(''); setBody(note.body); setDraft({ target: targetOf(note), note }) },
    remove: async (note) => { await operation('deleteAnnotation', { id: note.id }) },
    clear: () => operation('clearAnnotations', {}),
  }

  return <Context.Provider value={context}>
    {children}
    {!draft && error && <div className="annotation-error" role="alert">{error}<button onClick={() => setError('')} aria-label={t('关闭提示', 'Dismiss')}>×</button></div>}
    {draft && <div className="annotation-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) setDraft(undefined) }}>
      <form className="annotation-dialog" role="dialog" aria-modal="true" aria-labelledby="annotation-heading"
        onKeyDown={(event) => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); setDraft(undefined) } }}
        onSubmit={(event) => {
          event.preventDefault()
          if (busy || !body.trim()) return
          setBusy(true)
          const { id, type, field, quote, start } = draft.target
          void (draft.note ? operation('editAnnotation', { id: draft.note.id, body })
            : operation('addAnnotation', { nodeId: id, type, field, quote, start, body }))
            .then((saved) => { if (saved) setDraft(undefined) }).finally(() => setBusy(false))
        }}>
        <h3 id="annotation-heading">{draft.note ? t('修改批注', 'Edit Annotation') : t('新增批注', 'Add Annotation')}</h3>
        <div>{nodeLabel(draft.target.type)} #{draft.target.id}{draft.target.field && ` · ${FIELD_LABELS[draft.target.field] ?? draft.target.field}`}</div>
        {draft.target.quote && <blockquote><mark>{draft.target.quote}</mark></blockquote>}
        <textarea aria-label={t('批注内容', 'Annotation text')} autoFocus rows={5} maxLength={12000}
          value={body} onChange={(event) => setBody(event.target.value)} />
        {error && <p role="alert">{error}</p>}
        <div className="annotation-actions">
          <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>{t('取消', 'Cancel')}</button>
          <button className="primary" disabled={busy || !body.trim()}>{t('保存批注', 'Save Annotation')}</button>
        </div>
      </form>
    </div>}
  </Context.Provider>
}

export function AnnotationExcerpt({ note }: { note: Annotation }) {
  return <>{note.field && <small>{FIELD_LABELS[note.field] ?? note.field}</small>}{note.quote && <mark>{note.quote}</mark>}</>
}

export function AnnotationItems({ notes }: { notes: Annotation[] }) {
  const annotations = useAnnotations()
  const t = useStoryLocale()
  if (!annotations || !notes.length) return null
  return <ul className="annotation-items" onClick={(event) => event.stopPropagation()}>
    {notes.map((note) => <li key={note.id}>
      <AnnotationExcerpt note={note} />
      <div className="annotation-body">{note.body}</div>
      <div className="annotation-actions">
        <button onClick={() => annotations.edit(note)}>{t('修改批注', 'Edit Annotation')}</button>
        <button className="danger" onClick={() => void annotations.remove(note)}>{t('删除批注', 'Delete Annotation')}</button>
      </div>
    </li>)}
  </ul>
}

export function AnnotationToggle({ shown, onChange, targets }: {
  shown: boolean; onChange: (shown: boolean) => void; targets: NodeTarget[]
}) {
  const t = useStoryLocale()
  const annotations = useAnnotations()
  const count = targets.reduce((total, target) => total + (annotations?.forNode(target).length ?? 0), 0)
  return <div className="annotation-toggle">
    <button type="button" aria-expanded={shown} onClick={() => onChange(!shown)}>
      {shown ? t('折叠批注', 'Collapse Annotations') : t('展示批注', 'Show Annotations')}
    </button>
    <small aria-label={t(`当前页面有 ${count} 条批注`, `${count} annotations on this page`)}>{count}</small>
  </div>
}

export function NodeAnnotations({ target }: { target: NodeTarget }) {
  return <AnnotationItems notes={useAnnotations()?.forNode(target) ?? empty} />
}

export function useNoteActions(locate: (note: Annotation) => void, locateLabel?: string) {
  const annotations = useAnnotations()
  const t = useStoryLocale()
  return (note: Annotation) => [
    { label: locateLabel ?? t('在全图中查看', 'View in Graph'), icon: '◎', run: () => locate(note) },
    { label: t('修改批注', 'Edit Annotation'), run: () => annotations?.edit(note) },
    { label: t('删除批注', 'Delete Annotation'), run: () => void annotations?.remove(note), danger: true },
  ]
}

export type BodyAnnotation = { episode: number; title: string; note: Note; locked: boolean }

export function AnnotationManager({ nodes, locate, open, bodyNotes, openBody, removeBody }: {
  nodes: GraphNode[]
  locate: (target: NodeTarget, noteId: number) => void
  open: (target: NodeTarget) => void
  bodyNotes: BodyAnnotation[]
  openBody: (entry: BodyAnnotation, edit?: boolean) => void
  removeBody: (entries: BodyAnnotation[]) => void
}) {
  const annotations = useAnnotations()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('all')
  const [menu, setMenu] = useState<{ point: MenuPoint; key: string }>()
  const [libraryMenu, setLibraryMenu] = useState<MenuPoint>()
  const t = useStoryLocale()
  const labels = useMemo(() => new Map(nodes.map((node) => [node.id, node.label])), [nodes])
  const nodeActions = useNoteActions((note) => locate(targetOf(note), note.id))
  const records = annotations?.notes ?? empty
  const entries = [
    ...records.map((note) => ({
      key: 'annotation:' + note.id,
      title: labels.get(`${note.type}:${note.node_id}`) ?? `${nodeLabel(note.type)} #${note.node_id}`,
      kind: note.quote ? 'quote' : note.field ? 'field' : 'record',
      scope: note.field ? FIELD_LABELS[note.field] ?? note.field : t('整个节点', 'Whole record'),
      quote: note.quote,
      body: note.body,
      open: () => open(targetOf(note)),
      edit: () => annotations?.edit(note),
      actions: nodeActions(note),
    })),
    ...bodyNotes.map((entry) => ({
      key: 'note:' + entry.note.id,
      title: entry.title,
      kind: 'body',
      scope: t('正文', 'Manuscript'),
      quote: entry.note.quote,
      body: entry.note.body,
      open: () => openBody(entry),
      edit: entry.locked ? undefined : () => openBody(entry, true),
      actions: [
        { label: t('在正文中查看', 'View in Manuscript'), run: () => openBody(entry) },
        ...(!entry.locked ? [
          { label: t('修改批注', 'Edit Annotation'), run: () => openBody(entry, true) },
          { label: t('删除批注', 'Delete Annotation'), run: () => removeBody([entry]), danger: true },
        ] : []),
      ],
    })),
  ]
  const search = query.trim().toLocaleLowerCase()
  const notes = entries.filter((entry) =>
    (scope === 'all' || entry.kind === scope || (scope === 'quote' && entry.kind === 'body'))
      && [entry.title, entry.body, entry.quote, entry.scope].some((value) => value?.toLocaleLowerCase().includes(search)))
  const activeNote = menu && notes.find((note) => note.key === menu.key)
  const clear = async () => {
    const choice = await sdk.confirm({
      title: t('删除所有批注', 'Delete All Annotations'),
      message: t('要删除这个故事库里的所有批注吗？', 'Delete all annotations in this library?'),
      buttons: [t('取消', 'Cancel'), t('删除所有', 'Delete All')], cancelId: 0, defaultId: 0,
    })
    if (choice !== 1 || (records.length && !await annotations?.clear())) return
    if (bodyNotes.length) removeBody(bodyNotes)
  }
  return <section className="annotation-manager">
    <header className="annotation-manager-header">
      <div><h2>{t('批注', 'Annotations')}</h2><p>{t(`故事库共 ${entries.length} 条批注`, `${entries.length} annotations in this library`)}</p></div>
      <button type="button" className="annotation-more" disabled={!entries.length || bodyNotes.some((entry) => entry.locked)}
        aria-label={t('批注管理操作', 'Manage annotations')} aria-haspopup="menu" aria-expanded={Boolean(libraryMenu)} onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect()
          setLibraryMenu({ x: bounds.right - 166, y: bounds.bottom + 5 })
        }}>···</button>
    </header>
    <div className="annotation-manager-tools">
      <input type="search" aria-label={t('搜索批注', 'Search annotations')} value={query}
        onChange={(event) => setQuery(event.target.value)} placeholder={t('搜索标题、批注或引用文字', 'Search titles, annotations, or quotes')} />
      <select aria-label={t('批注范围', 'Annotation scope')} value={scope} onChange={(event) => setScope(event.target.value)}>
        <option value="all">{t('全部批注', 'All annotations')}</option>
        <option value="record">{t('节点', 'Record')}</option>
        <option value="field">{t('栏目', 'Field')}</option>
        <option value="quote">{t('选取文字', 'Selected text')}</option>
        <option value="body">{t('正文', 'Manuscript')}</option>
      </select>
    </div>
    <p className="annotation-results" aria-live="polite">{(search || scope !== 'all') && t(`${notes.length} 条结果`, `${notes.length} results`)}</p>
    <ul className="annotation-library">
      {notes.map((note) => <li key={note.key} className="annotation-library-row" tabIndex={0}
        onContextMenu={(event) => setMenu({ point: annotationMenuPoint(event), key: note.key })}
        onDoubleClick={(event) => { if (!(event.target as HTMLElement).closest('button')) (note.edit ?? note.open)() }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); (note.edit ?? note.open)() }
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            const bounds = event.currentTarget.getBoundingClientRect()
            setMenu({ point: { x: bounds.left, y: bounds.top + 24 }, key: note.key })
          }
        }}>
        <div className="annotation-library-title">
          <button className="annotation-title-link" onClick={note.open}>{note.title}</button>
          <small>{note.scope}</small>
        </div>
        {note.quote && <blockquote>{note.quote}</blockquote>}
        <p className="annotation-body">{note.body}</p><Backlinks target={note.key} />
      </li>)}
    </ul>
    {!notes.length && <div className="annotation-empty">{search || scope !== 'all' ? t('没有匹配的批注', 'No matching annotations') : t('暂无批注', 'No annotations yet')}</div>}
    {menu && activeNote && <AnnotationMenu key={activeNote.key} point={menu.point} actions={activeNote.actions} onClose={() => setMenu(undefined)} />}
    {libraryMenu && <AnnotationMenu point={libraryMenu} onClose={() => setLibraryMenu(undefined)} actions={[
      { label: t('删除所有批注', 'Delete All Annotations'), danger: true, run: () => void clear() },
    ]} />}
  </section>
}

export function AnnotationDetailHeading({ target, children }: { target?: NodeTarget; children: ReactNode }) {
  const annotations = useAnnotations()
  const t = useStoryLocale()
  const [point, setPoint] = useState<MenuPoint>()
  return <>
    <h1 className={target ? 'annotation-heading' : undefined} onContextMenu={target && annotations ? (event) => setPoint(annotationMenuPoint(event)) : undefined}>{children}</h1>
    {point && target && annotations && <AnnotationMenu point={point} onClose={() => setPoint(undefined)} actions={[
      { label: t('批注整个节点', 'Annotate Record'), run: () => annotations.add(target) },
    ]} />}
  </>
}

function highlightedText(value: string, notes: Annotation[]) {
  const ranges = notes.flatMap(({ quote, start }) => {
    if (!quote) return []
    const at = start != null && value.slice(start, start + quote.length) === quote ? start
      : value.indexOf(quote) === value.lastIndexOf(quote) ? value.indexOf(quote) : -1
    return at < 0 ? [] : [{ start: at, end: at + quote.length }]
  }).sort((a, b) => a.start - b.start)
  const merged: typeof ranges = []
  for (const range of ranges) {
    const prior = merged.at(-1)
    if (prior && range.start <= prior.end) prior.end = Math.max(prior.end, range.end)
    else merged.push(range)
  }
  let end = 0
  const parts = merged.map((range) => {
    const before = value.slice(end, range.start)
    end = range.end
    return <span key={range.start}>{before}<mark className="annotation-highlight">{value.slice(range.start, range.end)}</mark></span>
  })
  return end > 0 ? <div className="annotation-field-preview">{parts}{value.slice(end)}</div> : null
}

export function AnnotatedField({ target, field, value, shown, wide, children }: {
  target?: NodeTarget; field: string; value: string; shown: boolean; wide?: boolean; children: ReactNode
}) {
  const annotations = useAnnotations()
  const t = useStoryLocale()
  const selection = useRef<{ quote: string; start?: number }>()
  const [menu, setMenu] = useState<{ point: MenuPoint; selection?: { quote: string; start?: number } }>()
  if (!annotations || !target) return <>{children}</>
  const notes = annotations.forNode(target).filter((note) => note.field === field)
  const capture = (container: HTMLElement) => {
    const active = document.activeElement
    if (active && container.contains(active) && (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement)) {
      const start = active.selectionStart ?? 0
      const quote = active.value.slice(start, active.selectionEnd ?? start)
      return quote.trim() ? { quote, start } : undefined
    }
    const selected = window.getSelection()
    if (!selected?.rangeCount || !selected.anchorNode || !selected.focusNode) return undefined
    const editor = container.querySelector('.reference-editor')
    if (!editor?.contains(selected.anchorNode) || !editor.contains(selected.focusNode)) return undefined
    const range = selected.getRangeAt(0)
    const before = (node: Node, offset: number) => {
      const prefix = document.createRange()
      prefix.selectNodeContents(editor)
      prefix.setEnd(node, offset)
      const content = prefix.cloneContents()
      content.querySelectorAll('button, .ProseMirror-trailingBreak, [data-reference-type=annotation]').forEach((element) => element.remove())
      content.querySelectorAll('br').forEach((element) => element.replaceWith('\n'))
      return Array.from(content.childNodes, (child) => child.textContent ?? '').join('\n').length
    }
    const start = before(range.startContainer, range.startOffset)
    const quote = value.slice(start, before(range.endContainer, range.endOffset))
    return quote.trim() ? { quote, start } : undefined
  }
  return <div className={`annotation-field${wide ? ' wide' : ''}`}
    onPointerDownCapture={(event) => {
      if (event.button === 2) selection.current = capture(event.currentTarget)
    }}
    onContextMenu={(event) => {
      const element = event.target as HTMLElement
      const label = element.closest('.annotation-field-label')
      const editor = element.closest('textarea, input, .reference-editor')
      const selected = editor ? capture(event.currentTarget) ?? selection.current : undefined
      selection.current = undefined
      if (label || selected) setMenu({ point: annotationMenuPoint(event), selection: selected })
    }}>
    {children}
    {menu && <AnnotationMenu point={menu.point} onClose={() => setMenu(undefined)} actions={[
      menu.selection ? { label: t('批注所选文字', 'Annotate Selection'), run: () => annotations.add({ ...target, field, ...menu.selection }) }
        : { label: t('批注栏目', 'Annotate Field'), run: () => annotations.add({ ...target, field }) },
    ]} />}
    {shown && <>{highlightedText(value, notes)}<AnnotationItems notes={notes} /></>}
  </div>
}
