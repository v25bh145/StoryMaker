import StarterKit from '@tiptap/starter-kit'
import { Markdown } from '@tiptap/markdown'
import Placeholder from '@tiptap/extension-placeholder'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { mergeAttributes } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { TableKit } from '@tiptap/extension-table'
import { Mathematics } from '@tiptap/extension-mathematics'
import 'katex/dist/katex.min.css'

/**
 * 文档里存绝对路径（跨工具可读），渲染时转成 asset:// 交给主进程读盘。
 * 序列化走的是节点属性 src，所以写回文件仍然是路径。
 */
const assetSrc = (src: string): string =>
  src && !src.startsWith('asset://') && !src.startsWith('data:') ? `asset://image?path=${encodeURIComponent(src)}` : src

const MarkdownImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const src = typeof HTMLAttributes.src === 'string' ? assetSrc(HTMLAttributes.src) : HTMLAttributes.src
    return ['img', mergeAttributes(this.options.HTMLAttributes, { ...HTMLAttributes, src })]
  },
})

export function markdownEngine(placeholder: string) {
  return [
    StarterKit.configure({ undoRedo: false, link: { openOnClick: false, autolink: true } }),
    Markdown.configure({ indentation: { style: 'space', size: 2 } }),
    Placeholder.configure({ placeholder: placeholder }),
    TaskList,
    TaskItem.configure({ nested: true }),
    MarkdownImage.configure({ inline: false, allowBase64: false }),
    TableKit.configure({ table: { resizable: false } }),
    Mathematics.configure({ katexOptions: { throwOnError: false } }),
  ]
}
