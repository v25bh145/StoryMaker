import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SystemFont } from '@storymaker/manifest'

type Props = {
  fonts: SystemFont[] | undefined
  label: string
  family: string
  onChange: (value: string) => void
  t: (zh: string, en: string) => string
}

const searchKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s_-]/g, '')

export function FontPicker({ fonts, label, family, onChange, t }: Props) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const [open, setOpen] = useState(false)
  const [above, setAbove] = useState(false)
  // Keep a pending search distinct from the family that Apply will save.
  const [query, setQuery] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const defaultLabel = t('使用默认字体', 'Use default font')
  const options = useMemo(() => {
    if (!fonts) return []
    const term = searchKey(query ?? '')
    if (!term) return [{ family: '', aliases: [] }, ...fonts]
    const matches = fonts.filter(font => searchKey(font.family).includes(term)
      || font.aliases.some(name => searchKey(name).includes(term)))
    const exact = matches.findIndex(font => searchKey(font.family) === term)
    if (exact > 0) matches.unshift(...matches.splice(exact, 1))
    return matches
  }, [fonts, query])

  // Settings runs in a full-content-height iframe. Its own innerHeight
  // includes the area clipped by the shell's scrollable settings panel.
  useLayoutEffect(() => {
    if (!open) return
    const observer = new IntersectionObserver(([entry]) => {
      const field = input.current?.getBoundingClientRect()
      if (!field || !entry.isIntersecting) return
      const below = entry.intersectionRect.bottom - field.bottom
      setAbove(below < 190 && field.top - entry.intersectionRect.top > below)
    })
    observer.observe(document.documentElement)
    return () => observer.disconnect()
  }, [open])

  useLayoutEffect(() => {
    if (!open || !list.current) return
    const box = list.current
    const item = box.children[index] as HTMLElement | undefined
    if (!item) return
    // Scroll the dropdown only, never the containing settings panel.
    if (item.offsetTop < box.scrollTop) box.scrollTop = item.offsetTop
    else if (item.offsetTop + item.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = item.offsetTop + item.offsetHeight - box.clientHeight
    }
  }, [index, open, options])

  function show() {
    if (open) return
    setIndex(Math.max(0, options.findIndex(font => font.family === family)))
    setOpen(true)
    input.current?.select()
  }
  function close() {
    setOpen(false)
    setQuery(null)
  }
  function choose(value: string) {
    onChange(value)
    close()
  }

  if (!fonts?.length) return <label>{t('字体名称', 'Font family')}
    <input aria-label={label} disabled={!fonts} value={family} maxLength={128}
      placeholder={fonts ? t('输入本机字体名称', 'Enter a local font family') : t('正在读取字体…', 'Loading fonts…')}
      onChange={event => onChange(event.target.value)} />
  </label>

  return <div className="font-picker">
    <label htmlFor={id}>{t('字体名称', 'Font family')}</label>
    <div className="font-combo">
      <input ref={input} id={id} role="combobox" aria-label={label} autoComplete="off" spellCheck={false}
        aria-autocomplete="list" aria-expanded={open} aria-controls={open ? id + '-list' : undefined}
        aria-activedescendant={open && options[index] ? id + '-' + index : undefined}
        placeholder={open ? t('搜索字体', 'Search fonts') : defaultLabel}
        value={query ?? family}
        onFocus={show} onClick={show} onBlur={close}
        onChange={event => { setQuery(event.target.value); setIndex(0); setOpen(true) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (!open) show()
            else if (options.length) setIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
          } else if (event.key === 'Enter') {
            event.preventDefault()
            if (!open) show()
            else if (options[index]) choose(options[index].family)
          } else if (event.key === 'Escape' && open) {
            event.preventDefault()
            close()
          }
        }} />
      <button type="button" tabIndex={-1} aria-label={t('切换字体列表', 'Toggle font list')}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (open) close(); else { input.current?.focus(); show() } }}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="M3 6l5 5 5-5" stroke="currentColor" fill="none" strokeWidth="1.5"/>
        </svg>
      </button>
      {open && <ul ref={list} className="font-list" data-above={above} role="listbox" id={id + '-list'} aria-label={label}
        onMouseDown={event => event.preventDefault()}>
        {options.map((font, i) => <li key={font.family} id={id + '-' + i} role="option"
          aria-selected={family === font.family} data-active={i === index}
          onClick={() => choose(font.family)}>
          <span>{font.family || defaultLabel}</span>
          {font.family && <span aria-hidden="true" style={{ fontFamily: JSON.stringify(font.family) }}>{t('字样 Aa', 'Aa 123')}</span>}
        </li>)}
        {!options.length && <li role="status">{t('未找到匹配的字体', 'No matching fonts')}</li>}
      </ul>}
    </div>
  </div>
}
