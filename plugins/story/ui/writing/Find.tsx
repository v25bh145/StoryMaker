import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Fragment, Slice, type Node as ProseNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

const key = new PluginKey('chapter-find')
// Markdown paragraphs have two structural positions between them. Map the
// displayed newline to those positions, keeping separate table cells isolated.
function searchableText(doc: ProseNode) {
  const runs: { text: string; positions: number[] }[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return
    const previous = runs.at(-1)
    const text = node.textBetween(0, node.content.size, '', '\ufffc')
    const run = previous && previous.positions.at(-1) === pos - 1 ? previous : undefined
    const current = run ?? { text: '', positions: [] as number[] }
    if (!run) runs.push(current)
    else current.text += '\n'
    current.text += text
    for (let i = 0; i <= text.length; i++) current.positions.push(pos + 1 + i)
    return false
  })
  return runs
}

export function Find({
  editor,
  replace,
  locked,
  close,
}: {
  editor: Editor
  replace: boolean
  locked: boolean
  close: () => void
}) {
  const { from, to } = editor.state.selection
  const [query, setQuery] = useState(() => editor.state.doc.textBetween(from, to, '\n'))
  const [sub, setSub] = useState('')
  const [expanded, setExpanded] = useState(replace)
  const [preserve, setPreserve] = useState(false)
  const history = useRef<string[]>([])
  const historyIndex = useRef(-1)
  const [exact, setExact] = useState(false),
    [word, setWord] = useState(false),
    [regex, setRegex] = useState(false)
  const [selection, setSelection] = useState(false)
  const scope = useRef({ from, to })
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    setExpanded(replace)
    input.current?.select()
  }, [replace])
  const [index, setIndex] = useState(0)
  const doc = editor.state.doc
  const runs = useMemo(() => searchableText(doc), [doc])
  const { hits, error } = useMemo(() => {
    const hits: { from: number; to: number; text: string }[] = []
    if (query)
      try {
        const raw = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(
          word ? '(?<![\\p{L}\\p{N}_])(?:' + raw + ')(?![\\p{L}\\p{N}_])' : raw,
          exact ? 'gmu' : 'gimu'
        )
        for (const { text, positions } of runs) {
          for (const m of text.matchAll(re)) {
            const from = positions[m.index!],
              to = positions[m.index! + m[0].length]
            if (selection && (from < scope.current.from || to > scope.current.to)) continue
            let replacement = regex
              ? sub.replace(/\$(\d+|&|\$)/g, (_, n) => (n === '$' ? '$' : (m[n === '&' ? 0 : Number(n)] ?? '')))
              : sub
            if (preserve && m[0]) {
              if (m[0] === m[0].toUpperCase() && m[0] !== m[0].toLowerCase()) replacement = replacement.toUpperCase()
              else if (m[0] === m[0].toLowerCase() && m[0] !== m[0].toUpperCase())
                replacement = replacement.toLowerCase()
              else if (m[0][0] === m[0][0].toUpperCase())
                replacement = replacement.charAt(0).toUpperCase() + replacement.slice(1)
            }
            hits.push({ from, to, text: replacement })
          }
        }
      } catch {
        return { hits, error: '正则表达式无效' }
      }
    return { hits, error: '' }
  }, [query, sub, exact, regex, word, selection, runs, preserve])
  const active = hits.length ? index % hits.length : 0
  const marks = useRef(DecorationSet.empty)
  useLayoutEffect(() => {
    input.current?.select()
    editor.registerPlugin(
      new Plugin({ key, props: { decorations: (state) => (state.doc === editor.state.doc ? marks.current : null) } })
    )
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(key)
    }
  }, [editor])
  useLayoutEffect(() => {
    if (editor.isDestroyed || editor.view.composing || editor.state.doc !== doc) return
    marks.current = DecorationSet.create(
      doc,
      hits.map((h, i) => {
        const className = i === active ? 'find-current' : 'find-hit'
        if (h.from !== h.to) return Decoration.inline(h.from, h.to, { class: className })
        return Decoration.widget(h.from, () => {
          const marker = document.createElement('span')
          marker.className = className
          return marker
        })
      })
    )
    editor.view.dispatch(editor.state.tr.setMeta(key, true))
    editor.view.dom.querySelector('.find-current')?.scrollIntoView({ block: 'nearest' })
  }, [hits, active])
  const step = (n: number) => {
    if (query && !history.current.includes(query)) history.current.unshift(query)
    setIndex((active + n + hits.length) % (hits.length || 1))
  }
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (e.key === 'F3' || ((e.ctrlKey || e.metaKey) && e.code === 'KeyG')) {
        e.preventDefault()
        step(e.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })
  const apply = (all: boolean) => {
    if (locked || !hits.length) return
    const tr = editor.state.tr.setMeta('writingHistory', all ? '全部替换正文' : '替换正文')
    for (const h of all ? hits.slice().reverse() : [hits[active]]) {
      if (h.text.includes('\n') && !tr.doc.resolve(h.from).parent.type.spec.code) {
        const lines = h.text
          .split('\n')
          .map((line) => editor.schema.nodes.paragraph.create(null, line ? editor.schema.text(line) : undefined))
        tr.replaceRange(h.from, h.to, new Slice(Fragment.fromArray(lines), 1, 1))
      } else tr.insertText(h.text, h.from, h.to)
    }
    scope.current.to = tr.mapping.map(scope.current.to)
    editor.view.dispatch(tr)
  }
  const exit = () => {
    close()
    if (hits[active]) editor.commands.setTextSelection(hits[active])
    editor.commands.focus()
  }
  return (
    <section
      className="chapter-find"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          exit()
        }
        if (e.target === input.current && ['ArrowUp', 'ArrowDown'].includes(e.key) && history.current.length) {
          e.preventDefault()
          historyIndex.current = Math.min(
            history.current.length - 1,
            Math.max(-1, historyIndex.current + (e.key === 'ArrowUp' ? 1 : -1))
          )
          setQuery(history.current[historyIndex.current] ?? '')
        }
        if (e.key === 'Enter' && e.target instanceof HTMLTextAreaElement) {
          if ((e.ctrlKey || e.metaKey) && e.target === input.current) {
            e.preventDefault()
            const field = e.target
            field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end')
            setQuery(field.value)
            return
          }
          if (e.shiftKey && e.target !== input.current) return
          e.preventDefault()
          if (e.target === input.current) step(e.shiftKey ? -1 : 1)
          else apply(e.ctrlKey || e.metaKey)
        }
        if (e.altKey) {
          if (e.code === 'KeyL' && scope.current.from !== scope.current.to) setSelection(!selection)
          if (e.code === 'KeyP') setPreserve(!preserve)
          if (e.code === 'KeyC') setExact(!exact)
          if (e.code === 'KeyW') setWord(!word)
          if (e.code === 'KeyR') setRegex(!regex)
        }
      }}
    >
      <div>
        <button title="切换替换" onClick={() => setExpanded(!expanded)}>
          {expanded ? '⌄' : '›'}
        </button>
        <textarea
          rows={Math.min(4, query.split('\n').length)}
          aria-label="查找"
          spellCheck={false}
          autoFocus
          ref={input}
          placeholder="查找"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
        />
        <button title="区分大小写 · Alt+C" aria-pressed={exact} onClick={() => setExact(!exact)}>
          Aa
        </button>
        <button title="全字匹配 · Alt+W" aria-pressed={word} onClick={() => setWord(!word)}>
          ab
        </button>
        <button title="使用正则表达式 · Alt+R" aria-pressed={regex} onClick={() => setRegex(!regex)}>
          .*
        </button>
        <small>{error || (hits.length ? active + 1 + ' / ' + hits.length : '无结果')}</small>
        <button title="上一个 · Shift+Enter" onClick={() => step(-1)}>
          ↑
        </button>
        <button title="下一个 · Enter" onClick={() => step(1)}>
          ↓
        </button>
        <button
          title="在选定内容中查找 · Alt+L"
          aria-pressed={selection}
          disabled={scope.current.from === scope.current.to}
          onClick={() => setSelection(!selection)}
        >
          ☷
        </button>
        <button title="关闭 · Esc" onClick={exit}>
          ×
        </button>
      </div>
      {expanded && (
        <div>
          <textarea
            rows={Math.min(4, sub.split('\n').length)}
            aria-label="替换"
            spellCheck={false}
            placeholder="替换"
            value={sub}
            onChange={(e) => setSub(e.target.value)}
          />
          <button title="保留大小写 · Alt+P" aria-pressed={preserve} onClick={() => setPreserve(!preserve)}>
            AB
          </button>
          <button disabled={locked || !hits.length} title="替换 · Enter" onClick={() => apply(false)}>
            替换
          </button>
          <button disabled={locked || !hits.length} title="全部替换 · Ctrl+Enter" onClick={() => apply(true)}>
            全部替换
          </button>
        </div>
      )}
    </section>
  )
}
