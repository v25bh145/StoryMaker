import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Copy } from './content'
import type { Translate } from './Practice'

// These are real Electron views of the practice library. Refresh via tutorial-captures.spec.ts.
const captions = {
  graph: ['在图谱中查看人物、拍和伏笔的关联。', 'See characters, beats and hints in the graph.'],
  search: ['输入拍的标题，按回车定位。', 'Enter a beat title and press Enter to locate it.'],
  related: ['双击打开详情，在关联图谱选择两层关联。', 'Double-click for details. In Related Graph, choose Two levels.'],
  jump: ['回到图谱，右键点拍，选「跳转到正文」。', 'Back in Graph, right-click the beat and jump to Writing.'],
  writing: ['正文会定位到这个拍对应的段落。', 'Writing selects the linked passage.'],
  selection: ['选中文字，从浮动工具栏添加批注。', 'Select text and choose Note in the floating toolbar.'],
  note: ['保存批注后，在正文右侧查看。', 'The saved note appears in the right margin.'],
  compare: ['改写一段，打开「查看对比改动」。', 'Edit a paragraph and compare it with the saved text.'],
  review: ['打开「整理入库」，核对正文和写入方式。', 'Review the edits and choose how to save them.'],
  find: ['正文中的查找栏与匹配结果', 'Find bar and matches in Writing'],
  inline: ['正文里的创作助手和增量改动', 'In-page assistant and local changes'],
  assistant: ['侧栏创作助手的自动输出方式', 'Automatic response mode in Writing Assistant'],
  reply: ['侧栏创作助手的仅回答模式', 'Reply Only in Writing Assistant'],
  tracks: ['轨道中的场景、拍和镜头', 'Scenes, beats and shots in Tracks'],
  order: ['编排中的稿件和章节顺序', 'Manuscript and chapter order in Arrangements'],
  save: ['故事设置中的保存按钮', 'Save button in Story Settings'],
  arrange: ['渲染任务的稿件与输出目录选项', 'Manuscript and output folder for Write Chapters'],
  blank: ['新建故事库中的空白故事库表单', 'Blank Library form in New Story Library'],
  seed: ['从一句话创建的设想与开场方案数量', 'Premise and number of openings'],
  text: ['导入文本的源文件和保存位置', 'Source and save location for Import Text'],
  video: ['导入视频的源文件和稿件标题', 'Source and manuscript title for Import Video'],
  extract: ['抽模板的来源与保存位置', 'Source and save location for Extract Template'],
  template: ['从模板创建的模板选择与创作要求', 'Template selection and writing instructions'],
  models: ['故事设置中的文本模型配置', 'Text model in Story Settings'],
  vision: ['故事设置中的视觉模型配置', 'Vision model in Story Settings'],
  tasks: ['任务管理中的搜索与状态筛选', 'Task Manager search and status filters'],
} satisfies Record<string, Copy>
type Screen = keyof typeof captions

const sequence: Screen[] = ['graph', 'search', 'related', 'jump', 'writing', 'selection', 'note', 'compare', 'review']
const seconds = 4
const duration = seconds * sequence.length
const clock = (time: number) => '0:' + String(Math.floor(time)).padStart(2, '0')

export function lessonScreen(id: string, option: string | undefined, step: number, wizard: boolean): Screen {
  switch (id) {
    case 'graph': return wizard ? (['search', 'related', 'jump'] as const)[step] : 'graph'
    case 'writing': return option === 'inline' ? 'inline' : (['writing', 'selection', 'find', 'compare', 'review'] as const)[step]
    case 'assistant': return option === 'reply' ? 'reply' : 'assistant'
    case 'video': return step ? 'tracks' : 'video'
    case 'models': return (['models', 'vision', 'save'] as const)[step]
    case 'template': return option === 'extract' ? 'extract' : 'template'
    case 'arrange': return wizard && !step ? 'order' : 'arrange'
    case 'tasks': return 'tasks'
    default: return option === 'seed' || option === 'text' || option === 'video' ? option : 'blank'
  }
}

export function Screenshot({ screen, language, controls }: { screen: Screen; language: number; controls?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [zoom, setZoom] = useState(false)
  const name = screen + (language ? '-en' : '-zh-CN')
  const src = new URL(`./screens/${name}.png`, import.meta.url).href
  const alt = captions[screen][language]
  const expand = language ? 'Enlarge screenshot' : '放大截图'
  return <div className="screenshot">
    <button className="thumbnail" title={expand} aria-label={expand} onClick={() => {
      setZoom(false)
      dialog.current?.showModal()
    }}>
      <img key={name} src={src} alt={alt} />
      <span aria-hidden="true">⤢</span>
    </button>
    <dialog ref={dialog} aria-label={alt} onClick={event => {
      if (event.target === dialog.current) dialog.current.close()
    }}>
      <div className="row">
        <strong>{alt}</strong>
        <button onClick={() => setZoom(!zoom)} aria-pressed={zoom}>{language ? 'Actual size' : '原始尺寸'}</button>
        <button onClick={() => dialog.current?.close()}>{language ? 'Close' : '关闭截图'}</button>
      </div>
      <div className={zoom ? 'expanded zoom' : 'expanded'}><img src={src} alt={alt} /></div>
      {controls}
    </dialog>
  </div>
}

export function Demo({ t, language }: { t: Translate; language: number }) {
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const index = Math.min(sequence.length - 1, Math.floor(time / seconds))
  const ended = time === duration
  useEffect(() => {
    if (!playing) return
    let previous = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const elapsed = (now - previous) / 1000
      previous = now
      setTime(value => Math.min(duration, value + elapsed))
    }, 80)
    return () => clearInterval(timer)
  }, [playing])
  useEffect(() => { if (ended) setPlaying(false) }, [ended])
  const toggle = () => {
    if (ended) setTime(0)
    setPlaying(!playing)
  }
  const play = ended ? t('重播演示', 'Replay demo') : playing ? t('暂停演示', 'Pause demo') : t('播放演示', 'Play demo')
  const controls = (
    <div className="controls">
      <button onClick={toggle} title={play} aria-label={play}>
        <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true">
          <path d={playing ? 'M4 3h4v14H4zM12 3h4v14h-4z' : 'M4 2l14 8-14 8z'} />
        </svg>
      </button>
      <input type="range" aria-label={t('演示进度','Demo position')} min="0" max={duration} step=".1"
        value={time} aria-valuetext={clock(time)} onChange={e => setTime(e.target.valueAsNumber)} />
      <span>{clock(time)} / {clock(duration)}</span>
    </div>
  )
  return <figure className="demo" aria-label={t('36 秒操作演示', '36-second demo')}>
    <Screenshot screen={sequence[index]} language={language} controls={controls} />
    <figcaption>{captions[sequence[index]][language]}</figcaption>
    {controls}
    <details>
      <summary>{t('查看字幕并跳转', 'Transcript and chapters')}</summary>
      {sequence.map((screen,i) => <button key={i} onClick={() => { setTime(i * seconds); setPlaying(false) }}>
        <code>{clock(i * seconds)}</code> {captions[screen][language]}
      </button>)}
    </details>
  </figure>
}
