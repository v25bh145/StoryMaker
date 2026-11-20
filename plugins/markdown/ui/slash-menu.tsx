import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { Extension, type Editor, type Range } from '@tiptap/core'
import Suggestion, { type SuggestionOptions } from '@tiptap/suggestion'
import { ReactRenderer } from '@tiptap/react'

export interface SlashItem {
  id: string
  title: string
  hint: string
  keywords: string
  run: (editor: Editor, range: Range) => void
}

/** 需要用户输入 LaTeX 时，由 App 注入弹窗实现。 */
type LatexPrompt = (mode: 'inline' | 'block') => Promise<string | null>

/** 选图片并落到资源目录，返回文档里要写的绝对路径；由 App 注入。 */
type ImagePicker = () => Promise<string | null>

let latexPrompt: LatexPrompt | null = null
let imagePicker: ImagePicker | null = null

export function setLatexPrompt(prompt: LatexPrompt | null): void {
  latexPrompt = prompt
}

export function setImagePicker(picker: ImagePicker | null): void {
  imagePicker = picker
}

const chainFrom = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range)

async function insertMath(editor: Editor, range: Range, mode: 'inline' | 'block'): Promise<void> {
  if (!latexPrompt) return
  // 先把 `/公式` 这段文字删掉再弹窗：弹窗期间文档可能被别的输入改动，
  // 旧 range 会失效；先删掉也让用户马上看到命令被接住了。
  chainFrom(editor, range).run()
  const latex = (await latexPrompt(mode))?.trim()
  if (!latex) return
  if (mode === 'inline') editor.chain().focus().insertInlineMath({ latex }).run()
  else editor.chain().focus().insertBlockMath({ latex }).run()
}

async function insertImage(editor: Editor, range: Range): Promise<void> {
  if (!imagePicker) return
  // 先删掉 `/图片` 再弹窗：弹窗期间旧 range 会失效。
  chainFrom(editor, range).run()
  const target = await imagePicker()
  if (!target) return
  editor.chain().focus().setImage({ src: target, alt: target.split('/').pop() ?? '' }).run()
}

/** 斜杠菜单里的块级命令。 */
const ITEMS: SlashItem[] = [
  { id: 'h1', title: '标题 1', hint: '# ', keywords: 'heading 标题', run: (e, r) => void chainFrom(e, r).setNode('heading', { level: 1 }).run() },
  { id: 'h2', title: '标题 2', hint: '## ', keywords: 'heading 标题', run: (e, r) => void chainFrom(e, r).setNode('heading', { level: 2 }).run() },
  { id: 'h3', title: '标题 3', hint: '### ', keywords: 'heading 标题', run: (e, r) => void chainFrom(e, r).setNode('heading', { level: 3 }).run() },
  { id: 'bullet', title: '无序列表', hint: '- ', keywords: 'ul bullet 列表', run: (e, r) => void chainFrom(e, r).toggleBulletList().run() },
  { id: 'ordered', title: '有序列表', hint: '1. ', keywords: 'ol ordered 列表 编号', run: (e, r) => void chainFrom(e, r).toggleOrderedList().run() },
  { id: 'task', title: '任务列表', hint: '- [ ] ', keywords: 'task todo 待办', run: (e, r) => void chainFrom(e, r).toggleTaskList().run() },
  { id: 'quote', title: '引用', hint: '> ', keywords: 'quote blockquote 引用', run: (e, r) => void chainFrom(e, r).toggleBlockquote().run() },
  { id: 'code', title: '代码块', hint: '\u0060\u0060\u0060', keywords: 'code 代码', run: (e, r) => void chainFrom(e, r).toggleCodeBlock().run() },
  { id: 'table', title: '表格', hint: '3 × 3', keywords: 'table 表格', run: (e, r) => void chainFrom(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  { id: 'math-inline', title: '行内公式', hint: '$…$', keywords: 'math latex 公式', run: (e, r) => void insertMath(e, r, 'inline') },
  { id: 'math-block', title: '块级公式', hint: '$$…$$', keywords: 'math latex 公式', run: (e, r) => void insertMath(e, r, 'block') },
  { id: 'image', title: '图片', hint: '插入图片', keywords: 'image picture 图片 截图', run: (e, r) => void insertImage(e, r) },
  { id: 'divider', title: '分割线', hint: '---', keywords: 'hr divider 分割线', run: (e, r) => void chainFrom(e, r).setHorizontalRule().run() },
]

function SlashList(
  props: { items: SlashItem[]; command: (item: SlashItem) => void },
  ref: React.ForwardedRef<{ onKeyDown: (event: KeyboardEvent) => boolean }>,
): ReactElement | null {
  const [active, setActive] = useState(0)
  const activeRef = useRef(0)

  useEffect(() => setActive(0), [props.items])

  const select = (index: number): void => {
    const item = props.items[index]
    if (item) props.command(item)
  }

  useImperativeHandle(ref, () => ({
    onKeyDown: (event) => {
      if (props.items.length === 0) return false
      if (event.key === 'ArrowDown') {
        const next = (activeRef.current + 1) % props.items.length
        activeRef.current = next
        setActive(next)
        return true
      }
      if (event.key === 'ArrowUp') {
        const next = (activeRef.current - 1 + props.items.length) % props.items.length
        activeRef.current = next
        setActive(next)
        return true
      }
      if (event.key === 'Enter') {
        select(activeRef.current)
        return true
      }
      return false
    },
  }))

  if (props.items.length === 0) {
    return <div className="md-slash md-slash-empty">没有匹配的块</div>
  }

  return (
    <div className="md-slash" role="listbox" data-slash-menu="true">
      {props.items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={index === active}
          className={`md-slash-item ${index === active ? 'md-slash-item-active' : ''}`}
          // 用 mousedown 而不是 click：菜单在 blur 后会被收掉。
          onMouseDown={(event) => {
            event.preventDefault()
            select(index)
          }}
          onMouseEnter={() => {
            activeRef.current = index
            setActive(index)
          }}
        >
          <span className="md-slash-title">{item.title}</span>
          <span className="md-slash-hint">{item.hint}</span>
        </button>
      ))}
    </div>
  )
}

const SlashListRef = forwardRef(SlashList)

function runItem(editor: Editor, range: Range, item: SlashItem): void {
  item.run(editor, range)
}

const render: SuggestionOptions<SlashItem>['render'] = () => {
  let component: ReactRenderer | null = null
  let host: HTMLDivElement | null = null

  let reference: DOMRect | null = null

  /**
   * 自己算位置而不是用 floating-ui 的 flip：宿主要先渲染出来才有高度，
   * flip 在高度还是 0 的时候会误判「下面放得下」，菜单就压到屏幕外。
   * 这里按实测尺寸摆放，下面放不下就翻到输入行上方，再整体夹进视口。
   */
  const place = (rect: DOMRect | null): void => {
    reference = rect ?? reference
    if (!host || !reference) return
    const margin = 8
    const box = host.getBoundingClientRect()
    const width = box.width || 240
    const height = box.height || 320
    let x = reference.left
    let y = reference.bottom + 6
    if (y + height > window.innerHeight - margin) y = reference.top - height - 6
    y = Math.max(margin, Math.min(y, window.innerHeight - margin - height))
    x = Math.max(margin, Math.min(x, window.innerWidth - margin - width))
    host.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
  }

  // 内容变化（过滤后条目变少）会改高度，重新摆一次。
  let observer: ResizeObserver | null = null
  const watchSize = (): void => {
    if (!host || observer) return
    observer = new ResizeObserver(() => place(null))
    observer.observe(host)
  }

  return {
    onStart: (props) => {
      host = document.createElement('div')
      host.className = 'md-slash-host'
      document.body.appendChild(host)
      component = new ReactRenderer(SlashListRef, {
        editor: props.editor,
        props: {
          items: props.items,
          command: (item: SlashItem) => {
            runItem(props.editor, props.range, item)
          },
        },
      })
      host.appendChild(component.element)
      watchSize()
      place(props.clientRect?.() ?? null)
      // 首帧样式还没落地，等一帧用真实尺寸再摆一次。
      requestAnimationFrame(() => place(null))
    },
    onUpdate: (props) => {
      component?.updateProps({ items: props.items, command: (item: SlashItem) => runItem(props.editor, props.range, item) })
      place(props.clientRect?.() ?? null)
      requestAnimationFrame(() => place(null))
    },
    onKeyDown: (props) => {
      if (props.event.key === 'Escape') return true
      const handle = component?.ref as { onKeyDown?: (event: KeyboardEvent) => boolean } | null
      return handle?.onKeyDown?.(props.event) ?? false
    },
    onExit: () => {
      observer?.disconnect()
      observer = null
      reference = null
      component?.destroy()
      component = null
      host?.remove()
      host = null
    },
  }
}

/** 输入 `/` 打开块级菜单。 */
export const SlashCommands = Extension.create({
  name: 'slashCommands',
  addOptions() {
    return { suggestion: {} as Partial<SuggestionOptions<SlashItem>> }
  },
  addProseMirrorPlugins() {
    return [
      Suggestion<SlashItem>({
        editor: this.editor,
        char: '/',
        allowSpaces: false,
        startOfLine: false,
        pluginKey: undefined,
        items: ({ query }) => {
          const needle = query.trim().toLowerCase()
          if (!needle) return ITEMS
          return ITEMS.filter(
            (item) =>
              item.title.toLowerCase().includes(needle) || item.keywords.toLowerCase().includes(needle),
          )
        },
        command: ({ editor, range, props }) => runItem(editor, range, props),
        render,
      }),
    ]
  },
})
