import type { ReactElement, ReactNode } from 'react'

/**
 * 一个够用的 Markdown 渲染器：agent 的回复里最常见的是标题、列表、行内代码、
 * 围栏代码块、引用、表格和链接。这里不引第三方包，按块解析、按行内语法拼 React
 * 节点，不做 HTML 透传（避免把模型输出当 HTML 执行）。
 */

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+)/g

const safeHref = (href: string): string | null => {
  const value = href.trim()
  if (/^https?:\/\//i.test(value) || /^file:\/\//i.test(value)) return value
  return null
}

function inline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let last = 0
  let index = 0
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0
    if (start > last) nodes.push(text.slice(last, start))
    const token = match[0]
    const key = `${keyPrefix}-${index++}`
    if (token.startsWith('`')) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={key}>{token.slice(2, -2)}</del>)
    } else if (token.startsWith('[')) {
      const split = token.indexOf('](')
      const label = token.slice(1, split)
      const href = safeHref(token.slice(split + 2, -1))
      nodes.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer">
            {label}
          </a>
        ) : (
          label
        ),
      )
    } else if (token.startsWith('http')) {
      nodes.push(
        <a key={key} href={token} target="_blank" rel="noreferrer">
          {token}
        </a>,
      )
    } else {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    }
    last = start + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

const HEADING = /^(#{1,6})\s+(.*)$/
const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
const BULLET = /^(\s*)([-*+])\s+(.*)$/
const ORDERED = /^(\s*)(\d+)[.)]\s+(.*)$/
const TABLE_ROW = /^\s*\|(.+)\|\s*$/
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())

export function Markdown({ text }: { text: string }): ReactElement {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let index = 0
  let key = 0

  while (index < lines.length) {
    const line = lines[index]!

    if (!line.trim()) {
      index += 1
      continue
    }

    const fence = /^```([\w+-]*)\s*$/.exec(line.trim())
    if (fence) {
      const language = fence[1] ?? ''
      const body: string[] = []
      index += 1
      while (index < lines.length && !/^```\s*$/.test(lines[index]!.trim())) {
        body.push(lines[index]!)
        index += 1
      }
      index += 1
      blocks.push(
        <pre key={`b${key++}`} className="md-code" data-language={language || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      )
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      const level = heading[1]!.length
      const content = inline(heading[2]!, `h${key}`)
      const Tag = HEADING_TAGS[Math.min(level, 6) - 1]!
      blocks.push(
        <Tag key={`b${key++}`} className={`md-heading md-h${level}`}>
          {content}
        </Tag>,
      )
      index += 1
      continue
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      blocks.push(<hr key={`b${key++}`} className="md-hr" />)
      index += 1
      continue
    }

    if (line.trimStart().startsWith('>')) {
      const body: string[] = []
      while (index < lines.length && lines[index]!.trimStart().startsWith('>')) {
        body.push(lines[index]!.replace(/^\s*>\s?/, ''))
        index += 1
      }
      blocks.push(
        <blockquote key={`b${key++}`} className="md-quote">
          {inline(body.join('\n'), `q${key}`)}
        </blockquote>,
      )
      continue
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = ORDERED.test(line)
      const items: Array<{ level: number; text: string }> = []
      while (index < lines.length) {
        const candidate = lines[index]!
        const match = ordered ? ORDERED.exec(candidate) : BULLET.exec(candidate)
        if (!match) break
        const indent = match[1]!.replace(/\t/g, '  ').length
        items.push({ level: Math.min(2, Math.floor(indent / 2)), text: match[3]! })
        index += 1
      }
      const ListTag = ordered ? 'ol' : 'ul'
      blocks.push(
        <ListTag key={`b${key++}`} className="md-list">
          {items.map((item, itemIndex) => (
            <li key={itemIndex} className={item.level > 0 ? 'md-list-nested' : undefined}>
              {inline(item.text, `li${key}-${itemIndex}`)}
            </li>
          ))}
        </ListTag>,
      )
      continue
    }

    if (TABLE_ROW.test(line) && index + 1 < lines.length && TABLE_SEP.test(lines[index + 1]!)) {
      const head = cellsOf(line)
      index += 2
      const rows: string[][] = []
      while (index < lines.length && TABLE_ROW.test(lines[index]!)) {
        rows.push(cellsOf(lines[index]!))
        index += 1
      }
      blocks.push(
        <div key={`b${key++}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {head.map((cell, cellIndex) => (
                  <th key={cellIndex}>{inline(cell, `th${key}-${cellIndex}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex}>{inline(cell, `td${key}-${rowIndex}-${cellIndex}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    const paragraph: string[] = []
    while (index < lines.length) {
      const candidate = lines[index]!
      if (
        !candidate.trim() ||
        /^```/.test(candidate.trim()) ||
        HEADING.test(candidate) ||
        BULLET.test(candidate) ||
        ORDERED.test(candidate) ||
        candidate.trimStart().startsWith('>') ||
        TABLE_ROW.test(candidate)
      ) {
        break
      }
      paragraph.push(candidate)
      index += 1
    }
    blocks.push(
      <p key={`b${key++}`} className="md-paragraph">
        {inline(paragraph.join('\n'), `p${key}`)}
      </p>,
    )
  }

  return <div className="markdown">{blocks}</div>
}
