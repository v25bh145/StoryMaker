import { createContext, useContext } from 'react'
import type { Link } from './model'

export type BodyLocation = { episode: number; linkId: string }

export type Source = { episode: number; title: string; link: Link }
export const References = createContext<{
  sources: Source[]
  openBody: (target: { type: string; id: number }) => void
  jump: (source: Source) => void
}>({
  sources: [],
  openBody: () => {},
  jump: () => {},
})
export function Backlinks({ target }: { target: string }) {
  const { sources, jump } = useContext(References)
  const list = sources.filter((s) => s.link.target === target)
  if (!list.length) return null
  return (
    <details className="body-links" onClick={(e) => e.stopPropagation()}>
      <summary>引用我的段落 · {list.length}</summary>
      {list.map((s) => (
        <button key={s.link.id} onClick={() => jump(s)}>
          {s.title} · {s.link.quote.slice(0, 55)}
          {s.link.start < 0 ? '（原文已变动）' : ''}
        </button>
      ))}
    </details>
  )
}
