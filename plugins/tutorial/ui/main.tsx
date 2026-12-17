import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { bridge, USER_INTERACTION_TIMEOUT_MS } from '@storymaker/plugin-sdk'
import { lessons, quickStart, reference, type Action, type Lesson } from './content'
import { Practice } from './Practice'
import './styles.css'

const sdk = bridge()
const tutorialAddress = 'plugin:tutorial'
const graphImage = new URL('../../../docs/assets/readme/graph.png', import.meta.url).href
const byId = new Map(lessons.map((lesson) => [lesson.id, lesson]))
const legacyTopics = ['create', 'graph', 'assistant', 'tasks']
const actionLabels = {
  writing: ['打开正文…', 'Open Writing…'],
  newLibrary: ['打开新建故事库', 'Open New Story Library'],
  openLibrary: ['打开已有故事库…', 'Open an Existing Library…'],
  assistant: ['打开创作助手…', 'Open Writing Assistant…'],
  settings: ['打开故事设置', 'Open Story Settings'],
  tasks: ['打开任务管理', 'Open Task Manager'],
} as const

type Progress = { topic: string; viewed: string[] }

function restoreProgress(value: unknown): Progress {
  const saved = value as Partial<Progress> & { step?: number } | null
  const topic = typeof saved?.topic === 'string' && byId.has(saved.topic)
    ? saved.topic
    : legacyTopics[saved?.step ?? -1] ?? 'create'
  const viewed = Array.isArray(saved?.viewed) ? saved.viewed.filter((id) => byId.has(id)) : []
  return { topic, viewed }
}

function searchableText(lesson: Lesson, language: number) {
  const { instructions, related, tip } = lesson
  const details = 'terms' in instructions ? instructions.terms.flat() : 'steps' in instructions
    ? instructions.steps
    : instructions.choices.flatMap(({ label, steps, outcome }) => [label, outcome, ...steps])
  return [lesson.nav, lesson.title, lesson.intro, lesson.keywords, instructions.title,
    related?.label, tip?.title, tip?.text, ...details,
  ].map((copy) => copy?.[language] ?? '').join(' ').toLowerCase()
}

async function openFeature(action: Action, libraryPickerTitle: string, mode?: string) {
  if (action === 'newLibrary') {
    await sdk.request('plugin:story', 'story.openNewProject', { mode })
  } else if (action === 'settings') {
    await sdk.request('main', 'settings.open', { section: 'story-settings' })
  } else if (action === 'tasks') {
    await sdk.request('plugin:tasks', 'tasks.open')
  } else {
    const files = await sdk.request<string[]>('main', 'dialog.openFile', {
      title: libraryPickerTitle, filters: [{ name: 'StoryMaker', extensions: ['db'] }],
    }, { timeoutMs: USER_INTERACTION_TIMEOUT_MS })
    if (files?.[0]) {
      await sdk.request('plugin:story', 'story.openGraph', {
        path: files[0], page: action === 'openLibrary' ? 'graph' : action === 'writing' ? 'writing' : undefined, generation: action === 'assistant',
      }, { timeoutMs: 30_000 })
    }
  }
}

function InstructionList({ lesson, language, selected, setSelected }: {
  lesson: Lesson; language: number; selected: number; setSelected: (index: number) => void
}) {
  const { instructions } = lesson
  const [filter, setFilter] = useState('')
  const t = (zh: string, en: string) => language ? en : zh
  if ('terms' in instructions) {
    const terms = instructions.terms.filter(pair => pair.flat().join(' ').toLowerCase().includes(filter.trim().toLowerCase()))
    return <section className="instructions glossary">
      <input type="search" placeholder={t('筛选术语或释义', 'Filter terms and definitions')}
        aria-label={t('筛选术语或释义', 'Filter terms and definitions')} value={filter} onChange={e => setFilter(e.target.value)} />
      {!terms.length && <p role="status">{t('没有匹配的术语。', 'No matching terms.')}</p>}
      <dl>{terms.map(([name, description]) => <div key={name[0]}>
        <dt>{name[language]}</dt><dd>{description[language]}</dd>
      </div>)}</dl>
    </section>
  }
  const title = instructions.title[language]
  const choice = 'choices' in instructions ? instructions.choices[selected] : undefined
  const steps = 'steps' in instructions ? instructions.steps : choice!.steps
  return <section className="instructions" aria-labelledby="instructions-title">
    {(lesson.id === 'writing' || lesson.id === 'graph') &&
      <Practice key={language} t={t} lesson={lesson.id} />}
    <h2 id="instructions-title">{title}</h2>
    {'choices' in instructions && <div className="choice-set" role="group" aria-labelledby="instructions-title">
      {instructions.choices.map(({ id, label }, index) => <button key={id} type="button"
        aria-pressed={index === selected} aria-controls="instructions-content" onClick={() => setSelected(index)}>
        {label[language]}
      </button>)}
    </div>}
    {lesson.id === 'assistant' && <Practice key={language + ':' + selected} t={t} lesson={lesson.id} choice={choice?.id} />}
    <div id="instructions-content" className="instruction-card" aria-live={choice ? 'polite' : undefined}>
      <ol className="step-list">
        {steps.map((step) => <li key={step[0]}>{step[language]}</li>)}
      </ol>
      {choice && <p className="outcome">{choice.outcome[language]}</p>}
    </div>
  </section>
}

function Tutorial() {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const language = locale === 'en' ? 1 : 0
  const t = (zh: string, en: string) => language ? en : zh
  const [progress, setProgress] = useState<Progress | null>(null)
  const [choices, setChoices] = useState<Record<string, number>>({})
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pane = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const recordVisit = (next: Progress) => {
    const updated = { ...next, viewed: [...new Set([...next.viewed, next.topic])] }
    setProgress(updated)
    sdk.saveState(updated)
    void sdk.request(tutorialAddress, 'tutorial.visit', { topic: updated.topic }).catch(() => undefined)
  }

  useEffect(() => {
    void sdk.whenReady.then(async ({ state }) => {
      const saved = await sdk.request(tutorialAddress, 'tutorial.progress').catch(() => null)
      recordVisit(restoreProgress(saved ?? state))
    })
  }, [])

  const navigate = (topic: string) => {
    if (!progress) return
    setQuery('')
    setError('')
    recordVisit({ ...progress, topic })
    requestAnimationFrame(() => {
      pane.current?.scrollTo(0, 0)
      heading.current?.focus({ preventScroll: true })
    })
  }

  const run = async (action: Action | 'close') => {
    setBusy(true)
    setError('')
    try {
      if (action === 'close') await sdk.request('main', 'window.close', { id: sdk.windowId })
      else await openFeature(action, actionLabels.openLibrary[language], lesson.id === 'video' ? 'video' : selectedId)
    } catch {
      if (action === 'close') {
        setError(t('暂时无法关闭教程，请使用窗口的关闭按钮。', 'Could not close the guide. Use the window’s close button.'))
      } else if (action === 'openLibrary' || action === 'writing' || action === 'assistant') {
        setError(t('无法打开故事库。请确认文件是可读取的 StoryMaker .db 故事库，再重试。', 'Could not open the library. Make sure you selected a readable StoryMaker .db file and try again.'))
      } else {
        setError(t('暂时无法打开此功能。请重试，或检查相应插件是否已启用。', 'Could not open this feature. Try again or check that its plugin is enabled.'))
      }
    } finally {
      setBusy(false)
    }
  }

  const lesson = byId.get(progress?.topic ?? 'create')!
  const selected = choices[lesson.id] ?? 0
  const selectedId = 'choices' in lesson.instructions ? lesson.instructions.choices[selected]?.id : undefined
  const action = selectedId === 'inline' ? 'writing' : lesson.action
  const quickIndex = quickStart.indexOf(lesson)
  const viewed = quickStart.filter(({ id }) => progress?.viewed.includes(id)).length
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const results = terms.length ? lessons.filter((item) => {
    const text = searchableText(item, language)
    return terms.every((term) => text.includes(term))
  }) : null
  const progressLabel = t(`已浏览 ${viewed}/${quickStart.length} 课`, `${viewed} of ${quickStart.length} lessons viewed`)

  return <div className="guide">
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-icon" aria-hidden="true"><i /><i /><i /></span>
        <div><span>StoryMaker</span><strong>{t('使用教程', 'User guide')}</strong></div>
      </div>
      <div className="searchbox">
        <span className="search-icon" aria-hidden="true" />
        <input type="search" aria-label={t('搜索教程', 'Search the guide')}
          placeholder={t('搜索教程', 'Search the guide')} value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            pane.current?.scrollTo(0, 0)
          }} onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && results?.length === 1) navigate(results[0]!.id)
            if (event.key === 'Escape') {
              event.preventDefault()
              setQuery('')
            }
          }} />
      </div>
      <nav className="navigation" aria-label={t('教程目录', 'Guide contents')}>
        {[quickStart, reference].map((group) => <div className="nav-group" key={group[0]!.id}>
          <h2>{group === quickStart ? t('快速上手', 'Quick start') : t('进阶与排查', 'Workflows and troubleshooting')}</h2>
          <ul>
            {group.map((item, index) => <li key={item.id}>
              <button type="button" disabled={!progress} aria-current={lesson === item && !results ? 'page' : undefined}
                onClick={() => navigate(item.id)}>
                <span className="nav-marker" aria-hidden="true">{group === quickStart ? index + 1 : '·'}</span>
                {item.nav[language]}
              </button>
            </li>)}
          </ul>
        </div>)}
      </nav>
      <select className="compact-navigation" aria-label={t('跳到教程', 'Jump to a lesson')} value={lesson.id}
        disabled={!progress} onChange={(event) => navigate(event.target.value)}>
        <optgroup label={t('快速上手', 'Quick start')}>
          {quickStart.map((item) => <option key={item.id} value={item.id}>{item.nav[language]}</option>)}
        </optgroup>
        <optgroup label={t('进阶与排查', 'Workflows and troubleshooting')}>
          {reference.map((item) => <option key={item.id} value={item.id}>{item.nav[language]}</option>)}
        </optgroup>
      </select>
      <div className="progress">
        <label htmlFor="guide-progress">{progressLabel}</label>
        <progress id="guide-progress" max={quickStart.length} value={viewed} />
      </div>
    </aside>

    <main className="reading-pane" ref={pane}>
      {results ? <section className="results" aria-labelledby="results-heading">
        <div className="results-heading">
          <div><h1 id="results-heading">{t('搜索结果', 'Search results')}</h1>
            <p role="status">{t(`找到 ${results.length} 篇教程`, `${results.length} ${results.length === 1 ? 'lesson' : 'lessons'} found`)}</p>
          </div>
          <button className="quiet-button" onClick={() => navigate(lesson.id)}>{t('返回当前课', 'Back to current lesson')}</button>
        </div>
        {results.length ? <ul className="result-list">
          {results.map((item) => <li key={item.id}>
            <button type="button" disabled={!progress} onClick={() => navigate(item.id)}>
              <strong>{item.title[language]}</strong><span>{item.intro[language]}</span>
            </button>
          </li>)}
        </ul> : <p className="empty">{t('试试更短的词，例如「密钥」「图谱」或「导出」。', 'Try a shorter term such as “key”, “graph”, or “export”.')}</p>}
      </section> : <article className="lesson" aria-labelledby="lesson-title">
        <header className="lesson-header">
          <svg className="harbor" viewBox="0 0 210 144" aria-hidden="true" fill="none">
            <circle cx="156" cy="62" r="31" fill="#e6ae66" opacity=".57" />
            <path fill="currentColor" opacity=".11" d="M10 117Q60 91 95 100T164 93L210 64V144H0Z" />
            <path fill="currentColor" opacity=".14" d="M2 129L58 117Q110 102 140 109L210 83V144H0Z" />
            <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5">
              <path d="M67 103h69l-11 11H78z" fill="currentColor"/>
              <path d="M102 102V45L72 96H98M108 57l20 39h-20z" fill="var(--surface)" />
              <path d="M101 46l-12 3 12 3" fill="currentColor"/>
              <path d="M68 39q5 -2 9 3q2 -6 8 -6M104 22q4 -1 7 3q1 -5 6 -5" opacity=".7"/>
              <path d="M47 114h114m-83 6h64m-86 6h42m13 5h34m14 -11h31" opacity=".55" />
            </g>
          </svg>
          <p className="section-label">{quickIndex < 0 ? t('进阶与排查', 'Workflows and troubleshooting')
            : t(`快速上手 · 第 ${quickIndex + 1} 课，共 ${quickStart.length} 课`, `Quick start · Lesson ${quickIndex + 1} of ${quickStart.length}`)}</p>
          <h1 id="lesson-title" tabIndex={-1} ref={heading}>{lesson.title[language]}</h1>
          <p className="intro">{lesson.intro[language]}</p>
        </header>

        <InstructionList key={lesson.id} lesson={lesson} language={language} selected={selected}
          setSelected={index => setChoices({ ...choices, [lesson.id]: index })} />
        {action && <div className="lesson-actions">
          <button type="button" className="primary" disabled={!progress || busy} onClick={() => void run(action)}>
            {actionLabels[action][language]} <span aria-hidden="true">↗</span>
          </button>
          {lesson.related && <button type="button" className="text-button" onClick={() => navigate(lesson.related!.id)}>
            {lesson.related.label[language]} <span aria-hidden="true">→</span>
          </button>}
        </div>}
        {error && <p className="error" role="alert">{error}</p>}

        {lesson.tip && <aside className="tip">
          <h2>{lesson.tip.title[language]}</h2>
          <p>{lesson.tip.text[language]}</p>
        </aside>}
        {lesson.id === 'graph' && <details className="example">
          <summary>{t('展开图谱示例', 'Show a graph example')}</summary>
          <figure>
            <img src={graphImage} width="1280" height="651" loading="lazy"
              alt={t('两层关联图谱，中心是爱丽丝，左侧可按节点类型筛选。', 'A two-hop graph centered on Alice, with record type filters on the left.')} />
            <figcaption>{t('在节点详情的「关联图谱」中，可以查看它附近的一层或两层关联。',
              'Related Graph in a record’s details shows its immediate connections or the next degree of connections.')}</figcaption>
          </figure>
        </details>}

        {quickIndex >= 0 && <footer className="lesson-footer">
          {quickIndex > 0 && <button type="button" className="quiet-button" onClick={() => navigate(quickStart[quickIndex - 1]!.id)}>
            <span aria-hidden="true">←</span> {t('上一课', 'Previous lesson')}
          </button>}
          {quickIndex < quickStart.length - 1
            ? <button type="button" className="quiet-button next" onClick={() => navigate(quickStart[quickIndex + 1]!.id)}>
              {t('下一课', 'Next lesson')} <span aria-hidden="true">→</span>
            </button>
            : <button type="button" className="quiet-button next" disabled={busy} onClick={() => void run('close')}>
              {t('结束导览', 'Close the walkthrough')} <span aria-hidden="true">✓</span>
            </button>}
        </footer>}
      </article>}
    </main>
  </div>
}

createRoot(document.getElementById('root')!).render(<Tutorial />)
