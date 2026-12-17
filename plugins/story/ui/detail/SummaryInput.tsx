import { Node, type Editor, type JSONContent } from '@tiptap/core'
import { EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { useAnnotations } from '../Annotations'
import { nodeLabel } from '../copy'
import type { GraphNode } from '../graph/model'
import './references.css'

export interface SummaryReference { id: number; type: string; label: string }

const referenceLabel = (type: string) => type === 'task' ? '任务' : type === 'annotation' ? '批注' : nodeLabel(type)

const StoryReference = Node.create({
  name: 'storyReference',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: false,
  addAttributes() {
    return { id: { default: null }, type: { default: '' }, label: { default: '' } }
  },
  renderHTML({ node }) { return ['span', {}, node.attrs.label] },
  renderText({ node }) { return ['annotation', 'task'].includes(node.attrs.type) ? '' : node.attrs.label },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('span')
      dom.className = 'story-reference'
      dom.dataset.referenceType = node.attrs.type
      dom.contentEditable = 'false'
      dom.title = referenceLabel(node.attrs.type)
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `移除引用 ${node.attrs.label}`)
      remove.onpointerdown = (event) => event.preventDefault()
      remove.onclick = () => {
        const from = getPos()
        if (editor.isEditable && typeof from === 'number') {
          editor.chain().focus().deleteRange({ from, to: from + node.nodeSize }).run()
        }
      }
      dom.append(node.attrs.label, remove)
      return { dom, stopEvent: (event) => event.target === remove }
    }
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { empty, $from } = this.editor.state.selection
        const previous = $from.nodeBefore
        if (!empty || previous?.type !== this.type) return false
        return this.editor.commands.deleteRange({ from: $from.pos - previous.nodeSize, to: $from.pos })
      },
    }
  },
})

function plainDocument(value: string): JSONContent {
  return { type: 'doc', content: value.split('\n').map((text) => ({
    type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}),
  })) }
}

function plainText(editor: Editor) {
  return editor.getText({ blockSeparator: '\n' }).replaceAll('\u00a0', ' ')
}

function referenceQuery(editor: Editor, tasks: boolean) {
  const { empty, $from } = editor.state.selection
  if (!editor.isEditable || !empty || !$from.parent.isTextblock) return null
  const before = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc')
  const match = (tasks ? /([/#])([^/#\n[\]\ufffc]{0,60})$/ : /(\/)([^/\n[\]\ufffc]{0,60})$/).exec(before)
  return match ? { from: $from.pos - match[0].length, to: $from.pos, trigger: match[1], query: match[2] } : null
}

export function SummaryInput({ label, placeholder, value, document, nodes, tasks, onChange, disabled = false }: {
  label: string
  placeholder: string
  value: string
  document?: JSONContent | null
  nodes?: GraphNode[]
  tasks?: SummaryReference[]
  onChange: (value: string, references: SummaryReference[], document: JSONContent) => void
  disabled?: boolean
}) {
  const id = useId()
  const annotations = useAnnotations()
  const update = useRef(onChange)
  update.current = onChange
  const [match, setMatch] = useState<ReturnType<typeof referenceQuery>>(null)
  const [type, setType] = useState('')
  const [index, setIndex] = useState(0)
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: false, blockquote: false, codeBlock: false, bulletList: false, orderedList: false,
        horizontalRule: false, bold: false, italic: false, code: false, strike: false, link: false, underline: false }),
      StoryReference,
      Placeholder.configure({ placeholder }),
    ],
    content: document ?? plainDocument(value),
    editable: !disabled,
    editorProps: {
      attributes: { role: 'textbox', 'aria-labelledby': id, 'aria-multiline': 'true', class: 'reference-editor' },
    },
    onUpdate: ({ editor }) => {
      const references = new Map<string, SummaryReference>()
      editor.state.doc.descendants((node) => {
        if (node.type.name !== StoryReference.name) return
        const reference = node.attrs as SummaryReference
        references.set(`${reference.type}:${reference.id}`, reference)
      })
      update.current(plainText(editor), [...references.values()], editor.getJSON())
      setMatch(referenceQuery(editor, Boolean(tasks)))
      setIndex(0)
    },
    onSelectionUpdate: ({ editor }) => { setMatch(referenceQuery(editor, Boolean(tasks))); setIndex(0) },
  })

  useEffect(() => {
    if (!editor) return
    const next = document ?? plainDocument(value)
    const changed = document === undefined ? plainText(editor) !== value : JSON.stringify(editor.getJSON()) !== JSON.stringify(next)
    if (changed) {
      editor.commands.setContent(next, { emitUpdate: false })
      setMatch(null)
    }
  }, [document, editor, value])

  useEffect(() => {
    editor?.setEditable(!disabled, false)
    if (disabled) setMatch(null)
  }, [disabled, editor])

  const terms = (match?.query ?? '').trim().toLocaleLowerCase().split(/\s+/)
  const records = (nodes ?? []).map((node) => ({ ...node, id: Number(node.id.split(':')[1]) }))
  const notes = (annotations?.notes ?? []).map((note) => ({
    id: note.id, type: 'annotation', label: note.body.slice(0, 120), search: `${note.body} ${note.quote ?? ''}`,
  }))
  const taskMenu = match?.trigger === '#'
  const options = match ? (taskMenu ? tasks ?? [] : [...records, ...notes]).filter((node) => (taskMenu || !type || type === node.type) &&
    terms.every((term) => `${node.label} ${'search' in node ? node.search : ''} ${referenceLabel(node.type)} ${node.type}`.toLocaleLowerCase().includes(term))).slice(0, 12) : []

  const choose = (node: SummaryReference) => {
    if (!editor || !match || disabled) return
    const attrs = { id: node.id, type: node.type, label: node.label.replace(/\n/g, ' ') }
    const chain = editor.chain().focus().insertContentAt({ from: match.from, to: match.to }, { type: StoryReference.name, attrs })
    if (node.type === 'task') {
      const old: number[] = []
      chain.command(({ tr }) => {
        tr.doc.descendants((item, position) => {
          if (item.type.name === StoryReference.name && item.attrs.type === 'task'
            && position !== match.from) old.push(position)
        })
        for (const position of old.reverse()) tr.delete(position, position + 1)
        return true
      })
    }
    chain.run()
    setMatch(null)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!match || event.nativeEvent.isComposing || !(event.target as HTMLElement).closest('.reference-editor')) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setMatch(null)
    } else if (options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setIndex((current) => (current + options.length + (event.key === 'ArrowDown' ? 1 : -1)) % options.length)
    } else if (event.key === 'Enter' && options.length) {
      event.preventDefault()
      choose(options[index] ?? options[0]!)
    }
  }

  return <div className="field summary-input" data-disabled={disabled}
    onKeyDownCapture={onKeyDown}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setMatch(null) }}>
    <span id={id} className="annotation-field-label">{label}</span>
    <EditorContent data-history-edit editor={editor} />
    {match && <div className="summary-references" role="group" aria-label={taskMenu ? "选择创作任务" : "引用故事节点或批注"}>
      {!taskMenu && Boolean(records.length || notes.length) && <select aria-label="引用的节点类型" value={type} onChange={(event) => { setType(event.target.value); setIndex(0) }}>
        <option value="">所有类型</option>
        {notes.length > 0 && <option value="annotation">批注</option>}
        {[...new Set(nodes?.map((node) => node.type))].map((key) => <option key={key} value={key}>{nodeLabel(key)}</option>)}
      </select>}
      {options.length ? options.map((node, option) => <button key={`${node.type}:${node.id}`} type="button" data-active={option === index}
        onPointerDown={(event) => event.preventDefault()} onClick={() => choose(node)}>
        <strong>{node.label}</strong><small>{referenceLabel(node.type)}</small>
      </button>) : <p className="muted">{taskMenu ? '没有匹配的任务' : !nodes ? '正在读取节点…' : nodes.length ? '没有匹配的节点' : '没有可引用的节点'}</p>}
    </div>}
  </div>
}
