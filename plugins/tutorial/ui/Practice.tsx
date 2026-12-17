import { useRef, useState } from 'react'

type Translate = (zh: string, en: string) => string
type Props = { t: Translate }
const passage = (t: Translate) => t('程青登上渡船，摸到口袋里的怀表。', 'Qing boarded the ferry and felt the watch in her pocket.')
const revision = (t: Translate) => t('程青刚踏上跳板，口袋里的怀表响了。', 'As Qing stepped onto the gangway, the watch in her pocket chimed.')

export function Practice({ lesson, choice, t }: Props & { lesson: string; choice?: string }) {
  const [attempt, reset] = useState(0)
  return <section className="practice" aria-label={t('互动练习', 'Practice')}>
    <header>
      <strong>{t('动手试试', 'Try it')}</strong>
      <small>{t('仅示例 · 不写入故事库，不调用模型', 'Sample only · No library edits or model calls')}</small>
      <button className="text-button" onClick={() => reset(attempt + 1)}>↺ {t('重置', 'Reset')}</button>
    </header>
    <div key={attempt}>
      {lesson === 'writing' ? <Writing t={t} /> : lesson === 'graph' ? <Graph t={t} />
        : <Assistant t={t} mode={choice} />}
    </div>
  </section>
}

function Writing({ t }: Props) {
  const [base, setBase] = useState(passage(t))
  const [text, setText] = useState(base)
  const [panel, setPanel] = useState<'draft' | 'note' | 'link' | 'target' | 'compare' | 'review' | 'analysis'>('draft')
  const [quote, setQuote] = useState('')
  const [note, setNote] = useState<{ quote: string; body: string }>()
  const [savedNote, setSavedNote] = useState(note)
  const [noteText, setNoteText] = useState('')
  const [link, setLink] = useState<{ quote: string; target: string }>()
  const [stored, setStored] = useState('')
  const [includeBeat, setIncludeBeat] = useState(true)
  const input = useRef<HTMLTextAreaElement>(null)
  const changed = text !== base
  const dirty = changed || note?.quote !== savedNote?.quote || note?.body !== savedNote?.body
  const edit = (value: string) => {
    setText(value)
    setStored('')
  }
  const annotate = (next: 'note' | 'link') => {
    const area = input.current!
    setQuote(text.slice(area.selectionStart, area.selectionEnd).trim() || text.trim())
    setNoteText(note?.body ?? '')
    setPanel(next)
  }
  const locate = (quote: string) => {
    setPanel('draft')
    requestAnimationFrame(() => {
      const from = text.indexOf(quote)
      input.current?.focus()
      if (from >= 0) input.current?.setSelectionRange(from, from + quote.length)
    })
  }
  const store = (analyzed: boolean) => {
    setBase(text)
    setSavedNote(note)
    setStored(analyzed && includeBeat ? t('示例已入库 · 新增 1 拍', 'Sample saved · 1 beat added')
      : t('示例已入库 · 保留原编排', 'Sample saved · Arrangement kept'))
    setPanel('draft')
  }
  const back = <button className="quiet-button" onClick={() => setPanel('draft')}>{t('返回正文', 'Back to writing')}</button>
  return <>
    <div className="practice-heading">
      <b>{t('渡口 / 第 1 章　停摆', 'The Pier / Ch. 1　Standstill')}</b>
      <span role="status">{dirty ? t('M · 未整理入库', 'M · Local draft') : stored || t('已入库', 'Saved')}</span>
    </div>
    {panel === 'draft' ? <>
      <p className="coach">{stored ? t('再改一句，刚才保存的版本就会成为对比基准。', 'Edit again to compare against your new saved version.')
        : changed ? t('试试「查看对比改动」，再决定撤销还是整理入库。', 'Compare your draft, then restore it or save it to the sample.')
          : t('改写下面这句话，或用示例替换。选中文字还可以加批注、关联节点。', 'Edit the line or try the sample rewrite. Select words to add a note or link.')}</p>
      <textarea className={changed ? 'edited' : ''} ref={input} rows={3} maxLength={600}
        aria-label={t('练习正文', 'Practice draft')} value={text} onChange={(e) => edit(e.target.value)} />
      {note && <div className="margin-note">
        <button className="text-button" disabled={!text.includes(note.quote)} onClick={() => locate(note.quote)}>
          {text.includes(note.quote) ? '“' + note.quote + '”' : t('待重新定位', 'Locate again')}
        </button> · {note.body}
      </div>}
      {link && <button className="text-button" onClick={() => setPanel('target')}>“{link.quote}” → {link.target}</button>}
      <div className="tools">
        <button onClick={() => edit(text === revision(t) ? passage(t) : revision(t))}>{t('示例改写', 'Sample rewrite')}</button>
        <button disabled={!text.trim()} onClick={() => annotate('note')}>{t('批注', 'Note')}</button>
        <button disabled={!text.trim()} onClick={() => annotate('link')}>{t('关联', 'Link')}</button>
        <button onClick={() => setPanel('compare')}>{t('查看对比改动', 'Compare changes')}</button>
        <button disabled={!dirty || !text.trim()} onClick={() => setPanel('review')}>{t('整理入库', 'Save to library')}</button>
      </div>
    </> : panel === 'link' ? <>
      <blockquote>{quote}</blockquote>
      <p className="coach">{t('选一个节点，再从节点的反向引用跳回原文。关联只保存在本机。', 'Pick a record, then follow its backlink to your passage. Links stay local.')}</p>
      <div className="tools">{back}
        {[t('人物 · 程青', 'Character · Qing'), t('物件 · 怀表', 'Object · Watch')].map(target =>
          <button key={target} onClick={() => { setLink({ quote, target }); setPanel('target') }}>{target}</button>)}
      </div>
    </> : panel === 'target' && link ? <>
      <blockquote>{link.target}</blockquote>
      <p className="coach">{t('引用我的段落 · 1', 'Backlinks · 1')}</p>
      <button className="text-button" disabled={!text.includes(link.quote)} onClick={() => locate(link.quote)}>
        {text.includes(link.quote) ? '↩ ' + link.quote : t('待重新定位', 'Locate again')}
      </button>
      <div className="tools">{back}<button onClick={() => { setLink(undefined); setPanel('draft') }}>{t('解除关联', 'Unlink')}</button></div>
    </> : panel === 'note' ? <>
      <blockquote>{quote}</blockquote>
      <input autoFocus aria-label={t('输入批注', 'Add a note')} placeholder={t('例如，怀表为什么会响？', 'Why did the watch chime?')}
        value={noteText} onChange={e => setNoteText(e.target.value)} maxLength={100} />
      <div className="tools">{back}
        <button disabled={!noteText.trim()} onClick={() => {
          setNote({ quote, body: noteText.trim() })
          setStored('')
          setPanel('draft')
        }}>{t('保存批注', 'Save note')}</button>
      </div>
    </> : panel === 'compare' ? <>
      <p className="coach">{changed ? t('共 1 处改动 · 撤销只恢复正文。', '1 change · Restore affects the passage only.') : t('共 0 处改动', 'No changes')}</p>
      {changed ? <div className="diff"><del>− {base}</del><ins>+ {text}</ins></div> : <blockquote>{base}</blockquote>}
      <div className="tools">{back}<button disabled={!changed} onClick={() => { edit(base); setPanel('draft') }}>{t('撤销改动', 'Restore passage')}</button></div>
    </> : <>
      <p className="coach">{t('直接写入保留现有编排。分析还会建议更新故事节点。', 'Save directly to keep the arrangement. Analysis can also propose story records.')}</p>
      <blockquote>{text}</blockquote>
      {note && <p className="margin-note">{t('批注', 'Note')} · {note.body}</p>}
      {panel === 'analysis' && <label><input type="checkbox" checked={includeBeat} onChange={e => setIncludeBeat(e.target.checked)} />
        {t('新增拍 · ', 'Add beat · ')}{text.slice(0, 48)}</label>}
      <div className="tools">{back}
        <button onClick={() => store(false)}>{t('不分析直接写入', 'Save directly')}</button>
        {panel === 'analysis' ? <button onClick={() => store(true)}>{t('确认并写入', 'Confirm and save')}</button>
          : <button onClick={() => setPanel('analysis')}>{t('分析入库内容', 'Analyze changes')}</button>}
      </div>
    </>}
  </>
}

function Graph({ t }: Props) {
  const [selected, select] = useState(0)
  const [depth, setDepth] = useState(2)
  const [query, search] = useState('')
  const [jump, setJump] = useState(false)
  const nodes = [
    [t('程青', 'Qing'), t('人物', 'Character'), t('她是最后一位登船的乘客。她为什么突然折返？', 'The last passenger to board. Why did she turn back?')],
    [t('怀表响起', 'The chime'), t('拍', 'Beat'), t('响声让程青停下脚步。试着跳到对应段落。', 'The sound stops Qing in her tracks. Jump to the passage.')],
    [t('旧码头', 'Old pier'), t('场', 'Scene'), t('清晨，最后一班渡船即将离开。', 'At dawn, the last ferry is about to leave.')],
    [t('六点整', 'Six o’clock'), t('伏笔', 'Hint'), t('坏了十年的表，在渡船失事的时刻响了。', 'Silent for ten years, the watch chimes at the exact time of the wreck.')],
  ]
  const go = (i: number) => {
    select(i)
    setJump(false)
    if (i === 3) setDepth(2)
  }
  const matches = nodes.map(row => row.join(' ').toLowerCase().includes(query.toLowerCase().trim()))
  const first = matches.indexOf(true)
  return <>
    <div className="graph-toolbar">
      <input type="search" aria-label={t('搜索示例节点', 'Search sample records')} value={query}
        placeholder={t('搜「怀表」，按回车定位', 'Search “chime” and press Enter')}
        onChange={e => search(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && first >= 0 && !e.nativeEvent.isComposing) { go(first); search('') }
          if (e.key === 'Escape') search('')
        }} />
      <select value={depth} aria-label={t('关联范围', 'Relationship depth')} onChange={e => {
        setDepth(Number(e.target.value))
        if (selected === 3) go(0)
      }}>
        <option value="1">{t('直接关联', 'Direct links')}</option><option value="2">{t('两层关联', 'Two levels')}</option>
      </select>
    </div>
    <div className="story-map">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="M17 50 L49 27 M17 50 L49 77" />{depth === 2 && <path d="M49 27 L82 50" />}
      </svg>
      {nodes.slice(0, depth === 1 ? 3 : 4).map(([label, kind], i) =>
        <button key={label} className={'node n' + i} aria-pressed={selected === i}
          data-match={matches[i]} onClick={() => { go(i); search('') }}>
          <small>{kind}</small>{label}
        </button>)}
    </div>
    <div className="map-result" aria-live="polite">
      {query && <p>{first < 0 ? t('没有匹配的节点，试试「怀表」。', 'No matches. Try “chime”.')
        : <button className="text-button" onClick={() => { go(first); search('') }}>{t('定位', 'Locate')} → {nodes[first][0]}</button>}</p>}
      <b>{nodes[selected][0]} · </b>{jump ? revision(t) : nodes[selected][2]}
      {(selected === 1 || selected === 2) && <button className="text-button" onClick={() => setJump(!jump)}>
        {jump ? t('返回图谱', 'Back to graph') : t('跳转到正文', 'Jump to writing')} →</button>}
    </div>
  </>
}

function Assistant({ mode, t }: Props & { mode?: string }) {
  const [sent, send] = useState(false)
  const [accepted, accept] = useState(false)
  const [ignored, ignore] = useState(false)
  const [located, locate] = useState(false)
  const [beat, setBeat] = useState(true)
  const [hint, setHint] = useState(false)
  const inline = mode === 'inline'
  const reply = mode === 'reply'
  return <>
    <div className="practice-heading"><b>{inline ? t('正文 · 选中第 1 段', 'Writing · Paragraph 1') : t('侧栏 · 创作助手', 'Sidebar · Assistant')}</b>
      <span>{reply ? t('仅回答', 'Reply only') : t('自动', 'Automatic')}</span></div>
    {inline && <blockquote className={located ? 'located' : ''}>{accepted ? revision(t) : passage(t)}</blockquote>}
    <p className="prompt">{inline ? t('让怀表打断登船的动作，保留悬念。', 'Interrupt the boarding with the watch. Leave it unexplained.')
      : reply ? t('/程青　她为什么不愿上船？', '/Qing　Why does she hesitate to board?')
        : t('/怀表响起　让程青折返，留一个时间线索。', '/The chime　Make Qing turn back and leave a clue about the time.')}</p>
    {!sent ? <button className="quiet-button" onClick={() => send(true)}>{reply ? t('发送问题', 'Send question') : t('发送', 'Send')} <span aria-hidden="true">→</span></button>
      : <div className="assistant-output" aria-live="polite">
        {reply ? <p>{t('十年前，父亲搭这班船失踪了。让她握住船票，却迟迟不肯松手。这里只展示回答，故事库没有变化。', 'Her father vanished on this ferry ten years ago. Let her hold out her ticket but refuse to let go. This reply leaves the library unchanged.')}</p>
          : inline ? <>
            <p>{t('建议替换 · ', 'Replace · ')}{revision(t)}</p>
            <div className="tools">
              <button onClick={() => locate(!located)} aria-pressed={located}>{t('定位', 'Locate')}</button>
              <button disabled={ignored} onClick={() => accept(!accepted)}>{accepted ? t('取消采纳', 'Undo acceptance') : t('采纳', 'Accept')}</button>
              <button disabled={accepted} onClick={() => ignore(!ignored)}>{ignored ? t('取消忽略', 'Undo ignore') : t('忽略', 'Ignore')}</button>
            </div>
            <p className="coach">{accepted ? t('草稿已更新，尚未入库。', 'Draft updated. The library is unchanged.') : ignored ? t('已忽略，原句保留。', 'Ignored. The original remains.') : t('点「定位」核对原文，再决定是否采纳。', 'Locate the original before accepting.')}</p>
          </> : <>
            <label><input type="checkbox" checked={beat} disabled={accepted} onChange={e => setBeat(e.target.checked)} />{t('修改拍 · 程青转身走下跳板。', 'Edit beat · Qing walks back down the gangway.')}</label>
            <label><input type="checkbox" checked={hint} disabled={accepted} onChange={e => setHint(e.target.checked)} />{t('新增伏笔 · 表针停在六点。', 'Add hint · The hands stop at six.')}</label>
            {accepted ? <p>{t('示例已写入', 'Sample saved')} · {[beat && t('拍', 'Beat'), hint && t('伏笔', 'Hint')].filter(Boolean).join(' / ')}</p>
              : <button className="quiet-button" disabled={!beat && !hint} onClick={() => accept(true)}>{t('确认并写入', 'Confirm and save')} · {Number(beat) + Number(hint)}</button>}
          </>}
      </div>}
  </>
}
