import { useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

const remarkPlugins = [remarkGfm]
const inlineElements = ['a', 'code', 'del', 'em', 'strong']

export function ResultMarkdown({ text, inline = false }: { text: string; inline?: boolean }) {
  return <Markdown skipHtml remarkPlugins={remarkPlugins} unwrapDisallowed
    allowedElements={inline ? inlineElements : undefined} disallowedElements={inline ? undefined : ['img']}
    components={{ a: (props) => <a href={props.href} target="_blank" rel="noreferrer">{props.children}</a> }}>
    {text}
  </Markdown>
}

export function StoryReply({ text, label }: { text: string; label: string }) {
  return <article className="generate-reply result-markdown" aria-label={label}>
    <ResultMarkdown text={text} />
  </article>
}

export function FieldMarkdown({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false)
  return <details className="field-markdown" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {open && <div className="result-markdown"><ResultMarkdown text={text} /></div>}
  </details>
}
