import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { bridge, USER_INTERACTION_TIMEOUT_MS } from '@storymaker/plugin-sdk'
import { lessons, quickStart, examples, type Action, type Lesson, type Copy } from './content'
import { Demo, lessonScreen, Screenshot } from './Demo'
import { Cover } from './Cover'
import { CopyExample, createPractice, type Translate } from './Practice'
import './styles.css'

const sdk = bridge()
const tutorialAddress = 'plugin:tutorial'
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

type Progress = { topic: string; position: number; choice?: string; viewed: string[] }
type View = 'home' | 'wizard' | 'docs'
const levels: Copy[] = [['全部', 'All'], ['入门', 'Beginner'], ['进阶', 'Advanced'], ['技巧', 'Tips']]

function restoreProgress(value: unknown): Progress {
  const saved = value as Partial<Progress> & { step?: number } | null
  const topic = typeof saved?.topic === 'string' && byId.has(saved.topic)
    ? saved.topic
    : legacyTopics[saved?.step ?? -1] ?? 'create'
  const viewed = Array.isArray(saved?.viewed) ? saved.viewed.filter((id) => byId.has(id)) : []
  const position = saved?.position
  return {
    topic: topic === 'assistant' && saved?.choice === 'inline' ? 'writing' : topic,
    viewed,
    position: typeof position === 'number' && Number.isInteger(position) ? position : 0,
    choice: saved?.choice,
  }
}

function searchableText(lesson: Lesson, language: number) {
  const { instructions, tip } = lesson
  const details = 'terms' in instructions ? instructions.terms.flat() : 'steps' in instructions
    ? instructions.steps
    : instructions.choices.flatMap(({ label, steps, outcome }) => [label, outcome, ...steps])
  return [lesson.nav, lesson.title, lesson.intro, lesson.summary, lesson.keywords, instructions.title,
    tip?.title, tip?.text, ...details,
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

function Shortcuts({ text }: { text: string }) {
  return <>{text.split(/(Ctrl \/ ⌘ \+ [FH]|Markdown|\.db|\.txt|\.md|\.epub|(?<!\S)[#\/](?=\s))/).map((part, i) =>
    i % 2 ? <kbd key={i}>{part}</kbd> : part)}</>
}

function Glossary({ entries, language, t }: { entries: [Copy, Copy][]; language: number; t: Translate }) {
  const [filter, setFilter] = useState('')
  const terms = entries.filter(pair => pair.flat().join(' ').toLowerCase().includes(filter.trim().toLowerCase()))
  const label = t('筛选术语或释义', 'Filter terms and definitions')
  return <section className="glossary">
    <input type="search" placeholder={label} aria-label={label} value={filter} onChange={e => setFilter(e.target.value)} />
    {!terms.length && <p role="status">{t('没有匹配的术语。', 'No matching terms.')}</p>}
    <dl>{terms.map(([name, description]) => <div key={name[0]}>
      <dt>{name[language]}</dt><dd>{description[language]}</dd>
    </div>)}</dl>
  </section>
}

function Tutorial() {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const [override, setOverride] = useState<number>()
  const language = override ?? (locale === 'en' ? 1 : 0)
  const t: Translate = (zh, en) => language ? en : zh
  const [progress, setProgress] = useState<Progress>()
  const [view, setView] = useState<View>('home')
  const [level, setLevel] = useState(0)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pane = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const lesson = byId.get(progress?.topic ?? 'create')!
  const { instructions, related, tip } = lesson
  const choices = 'choices' in instructions ? instructions.choices : []
  const choice = choices.find(item => item.id === progress?.choice) ?? choices[0]
  const steps = 'steps' in instructions ? instructions.steps : choice?.steps ?? []
  const position = Math.max(0, Math.min(steps.length - 1, progress?.position ?? 0))
  const example = choice && examples[choice.id]
  const action = lesson.action
  const search = query.trim().toLowerCase()
  const wizard = view === 'wizard'
  const docs = view === 'docs' && !search
  const next = quickStart.includes(lesson) ? quickStart[quickStart.indexOf(lesson) + 1] : undefined

  useEffect(() => {
    void sdk.whenReady.then(async ({ state }) => {
      const saved = await sdk.request(tutorialAddress, 'tutorial.progress').catch(() => null)
      const initial = restoreProgress(saved ?? state)
      setProgress(initial)
      if (initial.viewed.length || saved) setView('docs')
    })
  }, [])
  useEffect(() => setOverride(undefined), [locale])

  const navigate = (target: View, item = lesson, step = item === lesson ? position : 0,
    option = item === lesson ? choice?.id : undefined) => {
    setQuery('')
    setError('')
    setView('terms' in item.instructions && target === 'wizard' ? 'docs' : target)
    if (target !== 'home') {
      const updated = { topic: item.id, position: step, choice: option,
        viewed: [...new Set([...(progress?.viewed ?? []), item.id])] }
      setProgress(updated)
      sdk.saveState(updated)
      void sdk.request(tutorialAddress, 'tutorial.visit', updated).catch(() => undefined)
    }
    requestAnimationFrame(() => {
      pane.current?.scrollTo(0, 0)
      heading.current?.focus({ preventScroll: true })
    })
  }
  const run = async (action: Action | 'close' | 'practice') => {
    setBusy(true)
    setError('')
    try {
      if (action === 'close') await sdk.request('main', 'window.close', { id: sdk.windowId })
      else if (action === 'practice') {
        await createPractice(t, language, lesson.id === 'graph' ? 'graph' :
          lesson.id === 'assistant' ? 'assistant' : 'writing')
      } else await openFeature(action, actionLabels.openLibrary[language], lesson.id === 'video' ? 'video' : choice?.id)
    } catch {
      if (action === 'close') {
        setError(t('暂时无法关闭教程，请使用窗口的关闭按钮。', 'Could not close the guide. Use the window’s close button.'))
      } else if (action === 'practice') {
        setError(t('无法打开练习库。请选择新的文件名，或到任务管理查看建库进度。', 'Could not open the practice library. Choose a new file name or check Task Manager.'))
      } else if (action === 'openLibrary' || action === 'writing' || action === 'assistant') {
        setError(t('无法打开故事库。请确认文件是可读取的 StoryMaker .db 故事库，再重试。', 'Could not open the library. Make sure you selected a readable StoryMaker .db file and try again.'))
      } else {
        setError(t('暂时无法打开此功能。请重试，或检查相应插件是否已启用。', 'Could not open this feature. Try again or check that its plugin is enabled.'))
      }
    } finally {
      setBusy(false)
    }
  }

  const cards = lessons.filter(item => {
    if (!search) return !level || level === item.level
    const text = searchableText(item, language)
    return search.split(/\s+/).every(term => text.includes(term))
  })
  const openCard = (item: Lesson) => {
    if (!search) return navigate('wizard', item, 0)
    const options = 'choices' in item.instructions ? item.instructions.choices : []
    const match = options.find(c => [c.label, ...c.steps, c.outcome].some(pair => pair[language].toLowerCase().includes(search)))
    navigate('docs', item, 0, match?.id)
  }
  const start = () => navigate('wizard', quickStart[0], 0, 'blank')
  const progressLabel = t(`第 ${position + 1} 步，共 ${steps.length} 步`, `Step ${position + 1} of ${steps.length}`)
  const homeLabel = t('教程首页', 'Tutorials')
  const docLabel = t('查阅文档', 'Docs')
  const searchLabel = t('搜索教程', 'Search the guide')
  const close = t('关闭教程', 'Close guide')
  if (!progress) return null
  return <div className="guide" lang={language ? 'en' : 'zh-CN'}>
    <header className="topbar">
      <button className="home-link" aria-current={view === 'home' && !search ? 'page' : undefined} onClick={() => navigate('home')}>
        <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15" />
        </svg>{homeLabel}
      </button>
      <button aria-current={docs ? 'page' : undefined} onClick={() => navigate('docs')}>{docLabel}</button>
      <input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query}
        onChange={e => { setQuery(e.target.value); pane.current?.scrollTo(0, 0) }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' && search && cards.length === 1) openCard(cards[0])
          if (e.key === 'Escape') { e.preventDefault(); setQuery('') }
        }} />
      <button onClick={() => setOverride(1 - language)} lang={language ? 'zh-CN' : 'en'}>{t('English','中文')}</button>
      <button className="close" aria-label={close} title={close} onClick={() => void run('close')}>×</button>
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    <div className={docs ? 'layout docs' : 'layout'}>
      {docs && <aside>
        <nav aria-label={t('教程目录', 'Guide contents')}>
          {levels.slice(1).map((label, i) => <section key={i}>
            <h2>{label[language]}</h2>
            {lessons.filter(item => item.level === i + 1).map(item =>
              <button key={item.id} aria-current={item === lesson ? 'page' : undefined}
                onClick={() => navigate('docs', item)}>{item.nav[language]}</button>)}
          </section>)}
        </nav>
        <select aria-label={t('跳到教程', 'Jump to a lesson')} value={lesson.id}
          onChange={e => navigate('docs', byId.get(e.target.value))}>
          {lessons.map(item => <option key={item.id} value={item.id}>{item.nav[language]}</option>)}
        </select>
      </aside>}
      <main ref={pane}>
        {search || view === 'home' ? <div className="catalog">
          {search ? <div className="row">
            <h1 ref={heading} tabIndex={-1}>{t('搜索结果', 'Search results')}</h1>
            <p role="status">{t(`找到 ${cards.length} 篇教程`, `${cards.length} ${cards.length === 1 ? 'lesson' : 'lessons'} found`)}</p>
            <button onClick={() => setQuery('')}>{t('返回', 'Back')}</button>
          </div> : <>
            <section className="hero">
              <div>
                <strong>StoryMaker</strong>
                <h1 ref={heading} tabIndex={-1}>{t('把文稿和视频整理成故事库', 'Turn drafts and videos into a story library')}</h1>
                <p>{t('沿着图谱找回线索，在正文里修改章节，再把稿件导出为小说或剧本。', 'Trace connections in the graph, revise chapters and export your novel or script.')}</p>
                <div className="row">
                  <button className="primary" onClick={start}>{t('开始向导', 'Start walkthrough')} →</button>
                  {progress.viewed.length && steps.length ? <button onClick={() => navigate('wizard')}>
                    {t('继续', 'Resume')} {lesson.nav[language]}</button> :
                    <button onClick={() => navigate('docs')}>{t('跳过向导', 'Skip to docs')}</button>}
                </div>
              </div>
              <Demo language={language} t={t} />
            </section>
            <div className="row filters">
              <h2>{t('选择想学的操作', 'Choose a topic')}</h2>
              <div className="row" role="group" aria-label={t('难度', 'Level')}>
                {levels.map((label, i) => <button key={i} aria-pressed={level === i}
                  onClick={() => setLevel(i)}>{label[language]}</button>)}
              </div>
            </div>
          </>}
          <div className="cards">
            {cards.map(item => <button className="card" key={item.id} onClick={() => openCard(item)}>
              <Cover lesson={item} language={language} />
              <span className="tag">{levels[item.level][language]}</span>
              <strong>{item.title[language]}</strong>
              <span>{item.summary[language]}</span>
            </button>)}
          </div>
          {!cards.length && <p>{t('试试更短的词，如「密钥」或「导出」。', 'Try a shorter term like “key” or “export”.')}</p>}
        </div> : <article>
          <header className="lesson-heading row">
            <h1 ref={heading} tabIndex={-1}>{lesson.title[language]}</h1>
            {!!steps.length && <button onClick={() => navigate(wizard ? 'docs' : 'wizard')}>
              {wizard ? t('查看全部步骤', 'View all steps') : t('分步向导', 'Walkthrough')}</button>}
          </header>
          {wizard && <div className="progress row">
            <label htmlFor="progress">{progressLabel}</label>
            <progress id="progress" value={position + 1} max={steps.length} />
          </div>}
          {(!wizard || position === 0) && <p className="intro">{lesson.intro[language]}</p>}
          {'terms' in instructions ? <Glossary entries={instructions.terms} t={t} language={language} /> : <>
            {choices.length > 0 && <div role="group" className="row choices" aria-label={instructions.title[language]}>
              {choices.map(option => <button key={option.id} aria-pressed={option === choice}
                onClick={() => navigate(view, lesson, 0, option.id)}>{option.label[language]}</button>)}
            </div>}
            {wizard ? <>
              <section className={'step ' + (position % 2 ? 'reverse' : '')} aria-live="polite">
                <Screenshot screen={lessonScreen(lesson.id, choice?.id, position, true)} language={language} />
                <p><Shortcuts text={steps[position][language]} /></p>
              </section>
              <div className="row paging">
                <button disabled={!position} onClick={() => navigate(view, lesson, position - 1)}>← {t('上一步', 'Back')}</button>
                {position < steps.length - 1 ? <button className="primary" onClick={() => navigate(view, lesson, position + 1)}>
                  {t('下一步', 'Next step')} →</button> : <button className="primary" onClick={() => navigate('docs')}>
                  {t('完成', 'Finish')} ✓</button>}
                {next && <button onClick={() => navigate(view, next, 0)}>{t('下一课', 'Next lesson')} →</button>}
              </div>
            </> : <>
              {!choices.length && <h2>{instructions.title[language]}</h2>}
              <ol>{steps.map(step => <li key={step[0]}><Shortcuts text={step[language]} /></li>)}</ol>
            </>}
            {choice && (!wizard || position === steps.length - 1) && <p className="outcome">{choice.outcome[language]}</p>}
            {example && <CopyExample key={example[language]} text={example[language]} t={t} />}
            <div className="row actions">
              {action && <button disabled={busy} className={wizard ? '' : 'primary'} onClick={() => void run(action)}>
                {actionLabels[action][language]} ↗</button>}
              {related?.map(link => <button key={link.id} className="text-button"
                onClick={() => navigate('docs', byId.get(link.id), 0, link.choice)}>{link.label[language]} →</button>)}
            </div>
            {['writing', 'graph', 'assistant'].includes(lesson.id) && <div className="practice">
              <button disabled={busy} onClick={() => void run('practice')}>{t('另存练习库并打开…', 'Save and open a practice library…')}</button>
              <p>{t('用独立的 .db 文件在真实界面练习。建库无需模型，使用助手发送请求时会调用已配置的模型。',
                'Practice in the app with a separate .db file. Creation works offline. Sending an assistant request uses your configured model.')}</p>
            </div>}
            {docs && <Screenshot screen={lessonScreen(lesson.id, choice?.id, position, false)} language={language} />}
            {tip && <details className="tip" key={lesson.id}>
              <summary>{tip.title[language]}</summary><p><Shortcuts text={tip.text[language]} /></p>
            </details>}
          </>}
        </article>}
      </main>
    </div>
  </div>
}

createRoot(document.getElementById('root')!).render(<Tutorial />)
