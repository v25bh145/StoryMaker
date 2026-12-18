import type { Keys } from '../../../settings/ui/commands'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useEditor } from '@tiptap/react'
import { markdownEngine } from '../../../markdown/ui/engine'
import { call, messageOf, sdk } from '../api'
import { useDeleteRecord } from '../DeleteRecord'
import type { GraphPayload } from '../graph/model'
import type { NodeTarget } from '../graph/Records'
import { type BodyLocation, type Source } from './Backlinks'
import { AnnotationManager, type BodyAnnotation } from '../Annotations'
import { RecordSummary } from '../graph/App'
import {
  type Chapter,
  type Library,
  type Workspace,
  type Anchor,
  type Work,
  readChapter,
  documentFor,
  edited,
  chapterName,
  restoreAnchors,
  baseFor,
} from './model'
import { updateWork, patchBlocks, type Patch } from './changes'
import { Page } from './Page'
import './writing.css'

export interface DraftAccess {
  lib: Library
  workspace: Workspace
  locked: Set<number>
  editor: import('@tiptap/core').Editor
  patch: (id: number, patches: Patch[], label: string) => boolean
  locate: (id: number, index: number) => void
}

interface Props {
  onDrafts?: (access: DraftAccess) => void
  dbPath: string
  data: GraphPayload
  keys: Keys
  active: boolean
  annotationsPage: boolean
  onSources: (sources: Source[]) => void
  writingTarget?: NodeTarget
  destination?: BodyLocation
  show: () => void
  open: (target: NodeTarget) => void
  locate: (target: NodeTarget, noteId?: number) => void
  reload: () => Promise<void>
}
type Destination = { id: number; anchor?: Anchor; block?: string; editNote?: boolean }
const empty = (): Workspace => ({ work: {}, scroll: {}, recent: {} })
const scope = (path: string, id: number) => JSON.stringify(['writing', path, id])

export function Writing({
  onDrafts,
  dbPath,
  data,
  keys,
  active,
  annotationsPage,
  onSources,
  writingTarget,
  destination,
  show,
  open,
  locate,
  reload,
}: Props) {
  const parser = useEditor({ extensions: markdownEngine(''), editable: false })
  const [lib, setLib] = useState<Library>()
  const [workspace, setWorkspace] = useState<Workspace>(empty)
  const current = useRef<Workspace>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [storageError, setStorageError] = useState('')
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<'book' | 'chapter' | 'newBook' | 'newChapter' | 'bookInfo' | 'chapterInfo' | 'renameBook' | 'renameChapter'>()
  useEffect(() => {
    if (!menu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element).closest('.crumbs'))
        setMenu(undefined)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', close)
    }
  }, [menu])
  const [target, setTarget] = useState<Destination>()
  const [locked, setLocked] = useState<Set<number>>(new Set())
  const [reloadKey, retry] = useState(0)
  const timer = useRef<number>()
  const pendingSave = useRef<Workspace>()
  const saved = useRef<Workspace>()
  const persist = useCallback(async () => {
    clearTimeout(timer.current)
    if (!current.current || current.current === saved.current) return true
    const snapshot = current.current
    pendingSave.current = snapshot
    try {
      await call('story.workspaceSave', { path: dbPath, workspace: snapshot }, 30000)
      saved.current = snapshot
      if (pendingSave.current === snapshot) {
        if (current.current === snapshot) setSaving(false)
        setStorageError('')
      }
      return true
    } catch (e) {
      if (pendingSave.current === snapshot) setStorageError(messageOf(e))
      return false
    }
  }, [dbPath])
  const update = useCallback(
    (next: Workspace) => {
      current.current = next
      setSaving(true)
      setWorkspace(next)
      clearTimeout(timer.current)
      timer.current = window.setTimeout(persist, 220)
    },
    [persist]
  )
  useEffect(() => sdk.onBeforeClose(persist), [persist])
  useEffect(() => {
    if (!active) void persist()
  }, [active, persist])
  useEffect(() => {
    if (!parser) return
    let cancelled = false
    void Promise.all([
      call<Library>('story.library', { path: dbPath }, 60000),
      current.current ?? call<Workspace | null>('story.workspaceRead', { path: dbPath }),
    ])
      .then(([library, stored]) => {
        if (cancelled) return
        const previous = current.current ?? stored ?? empty()
        const work: Workspace['work'] = {}
        for (const ep of library.episodes) work[ep.id] = readChapter(parser, library, ep.id, previous.work[ep.id])
        const id = library.episodes.find((ep) => ep.id === previous.current)?.id ?? library.episodes[0]?.id
        setLib(library)
        update({ ...previous, current: id, work })
        setError('')
      })
      .catch((e) => {
        if (!cancelled) setError(messageOf(e))
      })
    return () => {
      cancelled = true
    }
  }, [data, parser, reloadKey, dbPath, update])
  const id = workspace.current
  const episode = lib?.episodes.find((e) => e.id === id)
  const book = lib?.books.find((b) => b.id === episode?.manuscript_id) ?? lib?.books[0]
  const chapters = lib?.episodes.filter((e) => e.manuscript_id === book?.id) ?? []
  const work = id ? workspace.work[id] : undefined
  useEffect(() => {
    if (lib)
      onSources(
        lib.episodes.flatMap((ep) =>
          (workspace.work[ep.id]?.value.links ?? []).map((link) => ({
            episode: ep.id,
            title: chapterName(lib, ep),
            link,
          }))
        )
      )
  }, [lib, workspace.work, onSources])
  const jump = (dest: Destination) => {
    const next = lib?.episodes.find((e) => e.id === dest.id)
    if (!next) return
    if (storageError) void persist()
    setTarget({ ...dest })
    const ws = current.current!
    update({ ...ws, current: dest.id, recent: { ...ws.recent, [next.manuscript_id]: dest.id } })
    setMenu(undefined)
    show()
  }
  const handledLocation = useRef<BodyLocation>()
  useEffect(() => {
    if (!destination || !lib || handledLocation.current === destination) return
    handledLocation.current = destination
    const link = current.current?.work[destination.episode]?.value.links.find((item) => item.id === destination.linkId)
    if (!link) setError('这处正文关联已不存在')
    jump({ id: destination.episode, anchor: link })
  }, [destination, lib])

  const handled = useRef<NodeTarget>()
  useEffect(() => {
    if (!writingTarget || !lib || handled.current === writingTarget) return
    handled.current = writingTarget
    const { type, id } = writingTarget
    if (type === 'episode') {
      jump({ id })
      return
    }
    const scenes =
      type === 'beat'
        ? data.edges.filter((e) => e.type === 'scene_beat' && e.target === 'beat:' + id).map((e) => e.source)
        : ['scene:' + id]
    const owners = new Set(
      type === 'shot'
        ? ['shot:' + id]
        : [...scenes, ...lib.shots.filter((s) => scenes.includes('scene:' + s.scene_id)).map((s) => 'shot:' + s.id)]
    )
    for (const ep of [...lib.episodes].sort(
      (a, b) => Number(b.id === workspace.current) - Number(a.id === workspace.current)
    )) {
      const block = workspace.work[ep.id]?.value.blocks.find((b) => owners.has(b.owner))
      if (block) {
        setError('')
        jump({ id: ep.id, block: block.id })
        return
      }
    }
    setError('该节点尚未关联正文')
  }, [writingTarget, lib])
  const setWork = (key: number, entry: Work) => {
    const ws = current.current!
    update({ ...ws, work: { ...ws.work, [key]: entry } })
  }
  const write = (key: number, value: Chapter) => {
    const prior = current.current!.work[key]
    setWork(key, updateWork(prior, value, lib!.notes.filter((n) => n.episode_id === key)))
  }
  const change = (value: Chapter, label?: string, group?: string) => {
    if (id == null || locked.has(id)) return
    const entry = current.current!.work[id]
    if (label) sdk.recordHistory(label, scope(dbPath, id), entry.value, value, group)
    write(id, value)
  }
  // The sidebar edits the very same working copy. The parser can apply
  // transactions even while the chapter's visible editor is unmounted.
  useEffect(() => {
    if (!onDrafts || !lib || !parser) return
    onDrafts({
      lib, workspace, editor: parser, locked,
      locate: (key, index) => jump({ id: key, block: workspace.work[key]?.value.blocks[index]?.id }),
      patch: (key, patches, label) => {
        const chapter = current.current?.work[key]?.value
        if (!chapter || locked.has(key) || chapter !== workspace.work[key]?.value || parser.isDestroyed) return false
        parser.commands.setContent(documentFor(parser, chapter.blocks), { emitUpdate: false })
        return Boolean(patchBlocks(parser, chapter.blocks, patches, label, (tr) => {
          const next = edited(parser, tr, chapter)
          sdk.recordHistory(label, scope(dbPath, key), chapter, next)
          write(key, next)
        }))
      },
    })
  }, [onDrafts, lib, parser, locked, workspace, dbPath])
  useEffect(() => {
    if (!active || id == null || !parser || !work) return
    return sdk.onHistoryApply<Chapter>(scope(dbPath, id), (value, previous) => {
      const prior = current.current
      if (prior?.current !== id || !prior.work[id]) throw new Error('当前章节已切换')
      if (locked.has(id)) throw new Error('请先解锁正文')
      const chapter = prior.work[id].value
      const ownerById = new Map(chapter.blocks.map((block) => [block.id, block.owner]))
      const content = (chapter: Chapter) => JSON.stringify(chapter.blocks.map(({ id, md }) => [id, md]))
      const textChanged = content(value) !== content(previous)
      if (textChanged && content(chapter) !== content(previous))
        throw new Error('当前正文已变化，无法应用这次编辑')
      const blocks = textChanged
        ? value.blocks.map((block) => ({ ...block, owner: ownerById.get(block.id) ?? block.owner }))
        : chapter.blocks
      const replayAnchors = <T extends Anchor>(current: T[], next: T[], before: T[]) => {
        const desired = new Map(next.map((item) => [item.id, item]))
        const existing = new Set(current.map((item) => item.id))
        const beforeIds = new Set(before.map((item) => item.id))
        return [
          ...current.flatMap((item) => desired.get(item.id) ?? (beforeIds.has(item.id) ? [] : [item])),
          ...next.filter((item) => !beforeIds.has(item.id) && !existing.has(item.id)),
        ]
      }
      const next = restoreAnchors(parser, {
        blocks,
        notes: replayAnchors(chapter.notes, value.notes, previous.notes),
        links: replayAnchors(chapter.links, value.links, previous.links),
      })
      write(id, next)
      return next
    })
  }, [active, dbPath, id, lib, locked, parser, work])
  const create = async (form: HTMLFormElement, newBook: boolean) => {
    const fields = Object.fromEntries(new FormData(form))
    setBusy(true)
    try {
      const next = await call<{ episode: number }>('story.writeChapter', {
        path: dbPath,
        body: {
          action: 'create', book: newBook ? undefined : book?.id,
          title: fields.title, form: fields.form, chapter: fields.chapter,
          after: fields.after ? Number(fields.after) : undefined,
        },
      })
      const ws = current.current!
      update({ ...ws, current: next.episode, recent: book && !newBook ? { ...ws.recent, [book.id]: next.episode } : ws.recent })
      setMenu(undefined)
      await reload()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  const deleting = useRef<number[]>([])
  const removal = useDeleteRecord(
    dbPath,
    () => {
      const ws = current.current!
      const work = { ...ws.work }
      deleting.current.forEach((key) => {
        delete work[key]
        sdk.clearHistoryDraft(scope(dbPath, key), true)
      })
      const i = chapters.findIndex((c) => c.id === id)
      const next = deleting.current.length === 1 ? (chapters[i + 1] ?? chapters[i - 1])?.id : undefined
      update({ ...ws, work, current: next })
      void reload()
    },
    setError
  )
  const remove = (whole: boolean) => {
    if (!book || !lib) return
    const ids = whole ? chapters.map((c) => c.id) : [id!]
    deleting.current = ids
    const dirty = ids.filter((key) => workspace.work[key]?.dirty).length
    const scenes = lib.scenes.filter((s) => ids.includes(s.episode_id))
    const shots = lib.shots.filter((s) => scenes.some((sc) => sc.id === s.scene_id))
    const notes = ids.flatMap((key) => workspace.work[key]?.value.notes ?? [])
    const targets = new Set([
      ...ids.map((i) => 'episode:' + i),
      ...scenes.map((s) => 'scene:' + s.id),
      ...shots.map((s) => 'shot:' + s.id),
      ...notes.map((n) => 'note:' + n.id),
      ...(whole ? ['manuscript:' + book.id] : []),
    ])
    const broken = Object.entries(workspace.work)
      .filter(([key]) => !ids.includes(+key))
      .flatMap(([, w]) => w.value.links)
      .filter((l) => targets.has(l.target) || ids.some((key) => l.target.startsWith('p:' + key + ':'))).length
    const label = (whole ? book.title : episode?.title) || '未命名'
    setMenu(undefined)
    void removal.open({
      type: whole ? 'manuscript' : 'episode',
      id: whole ? book.id : id!,
      label,
      warning: `将删除 ${ids.length} 章、${scenes.length} 场、${shots.length} 个镜头及其正文、${notes.length} 条正文批注。另有 ${broken} 处引用将失效。${dirty ? `其中 ${dirty} 章仍有未入库修改！` : ''}`,
    })
  }
  if (annotationsPage) {
    const bodyNotes: BodyAnnotation[] = lib?.episodes.flatMap((ep) =>
      (workspace.work[ep.id]?.value.notes ?? []).map((note) => ({
        episode: ep.id, title: chapterName(lib, ep), note, locked: locked.has(ep.id),
      }))) ?? []
    const removeBody = (entries: BodyAnnotation[]) => {
      const ws = current.current
      if (!ws || !lib) return
      const removed = new Map<number, Set<string>>()
      for (const { episode, note } of entries) {
        if (locked.has(episode)) continue
        const ids = removed.get(episode) ?? new Set<string>()
        ids.add(note.id)
        removed.set(episode, ids)
      }
      const work = { ...ws.work }
      for (const [episode, ids] of removed) {
        const entry = work[episode]
        if (entry) work[episode] = updateWork(entry, { ...entry.value, notes: entry.value.notes.filter((note) => !ids.has(note.id)) },
          lib.notes.filter((note) => note.episode_id === episode))
      }
      update({ ...ws, work })
    }
    return <AnnotationManager nodes={data.nodes} locate={locate} open={open} bodyNotes={bodyNotes}
      openBody={({ episode, note }, editNote) => jump({ id: episode, anchor: note, editNote })}
      removeBody={removeBody} />
  }
  if (!active) return null
  const newBook = !book || menu === 'newBook'
  const showForm = menu === 'newBook' || menu === 'newChapter'
  const infoTarget = menu === 'bookInfo' || menu === 'renameBook'
    ? book && { type: 'manuscript', id: book.id, title: book.title }
    : episode && { type: 'episode', id: episode.id, title: episode.title }
  const showInfo = menu === 'bookInfo' || menu === 'chapterInfo'
  const showRename = menu === 'renameBook' || menu === 'renameChapter'
  const chapterIndex = chapters.findIndex((chapter) => chapter.id === id)
  const previous = chapterIndex > 0 ? chapters[chapterIndex - 1] : undefined
  const next = chapterIndex >= 0 ? chapters[chapterIndex + 1] : undefined
  const rename = async (title: string) => {
    if (!infoTarget || busy) return
    setBusy(true)
    try {
      await call('story.saveRecord', {
        path: dbPath, type: infoTarget.type, id: infoTarget.id,
        fields: { title: title.trim() }, base: { title: infoTarget.title ?? null },
      })
      setMenu(undefined)
      await reload()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }
  const form = (
    <form
      className="writing-form"
      onSubmit={(e) => {
        e.preventDefault()
        void create(e.currentTarget, newBook)
      }}
    >
      {menu && (
        <button
          className="writing-close"
          type="button"
          title="关闭 Esc"
          aria-label="关闭"
          onClick={() => setMenu(undefined)}
        >
          ×
        </button>
      )}
      <h2>{newBook ? '新建稿件' : '新建章节'}</h2>
      {newBook && (
        <>
          <input name="title" autoFocus required placeholder="稿件标题" maxLength={2000} />
          <select name="form" aria-label="体裁">
            {['长篇小说', '短篇小说', '剧本', '梗概', '简介', '大纲'].map((label, i) => (
              <option key={i} value={['novel', 'short_story', 'script', 'treatment', 'synopsis', 'outline'][i]}>
                {label}
              </option>
            ))}
          </select>
        </>
      )}
      <input name="chapter" required autoFocus={!newBook} placeholder="章节标题" maxLength={2000} />
      {!newBook && chapters.length > 0 && <label className="writing-position">
        插入位置
        <select name="after" defaultValue="">
          <option value="">放在末尾</option>
          {chapters.map((chapter) => <option key={chapter.id} value={chapter.id}>在「{chapter.no} {chapter.title}」之后</option>)}
        </select>
      </label>}
      <div>
        {menu && (
          <button type="button" onClick={() => setMenu(undefined)}>
            取消
          </button>
        )}
        <button className="primary" disabled={busy}>
          创建并开始写作
        </button>
      </div>
    </form>
  )
  const bar = book && lib && (
    <div className="crumbs">
      <button className="crumb-title" title={book.title} aria-expanded={menu === 'bookInfo'} onClick={() => setMenu(menu === 'bookInfo' ? undefined : 'bookInfo')}>
        {book.title || '稿件 ' + book.id}
      </button>
      <button aria-label="切换稿件" onClick={() => setMenu(menu === 'book' ? undefined : 'book')}>
        ⌄
      </button>
      <span>/</span>
      <button
        className={'crumb-title' + (work?.dirty ? ' modified' : '')}
        title={episode?.title}
        disabled={!episode}
        aria-expanded={menu === 'chapterInfo'}
        onClick={() => setMenu(menu === 'chapterInfo' ? undefined : 'chapterInfo')}
      >
        {episode ? '第 ' + episode.no + (book.form === 'script' ? ' 集 ' : ' 章 ') + (episode.title || '') : '尚无章节'}
      </button>
      {work?.dirty && (
        <b className="modified" title="未整理入库">
          M
        </b>
      )}
      <button aria-label="切换章节" onClick={() => setMenu(menu === 'chapter' ? undefined : 'chapter')}>
        ⌄
      </button>
      <nav className="chapter-neighbors" aria-label="相邻章节">
        <button disabled={!previous} onClick={() => previous && jump({ id: previous.id })}>上一章</button>
        <button disabled={!next} onClick={() => next && jump({ id: next.id })}>下一章</button>
      </nav>
      {showInfo && infoTarget && (() => {
        const nodeId = infoTarget.type + ':' + infoTarget.id
        const node = data.nodes.find((entry) => entry.id === nodeId)
          ?? { id: nodeId, type: infoTarget.type, label: infoTarget.title || '未命名' }
        return <div className={'crumb-drop ' + (menu === 'chapterInfo' ? 'chapter' : 'book')}>
          <section className="graph-selection crumb-summary" role="dialog" aria-label="节点简介">
            <RecordSummary node={node} connections={data.edges.filter((edge) => edge.source === nodeId || edge.target === nodeId).length}>
              <button onClick={() => { setMenu(undefined); locate(infoTarget) }}>在图谱上显示</button>
              <button onClick={() => { setMenu(undefined); open(infoTarget) }}>打开详情</button>
              <button onClick={() => setMenu(menu === 'bookInfo' ? 'renameBook' : 'renameChapter')}>重命名</button>
            </RecordSummary>
          </section>
        </div>
      })()}
      {showRename && infoTarget && <div className="writing-shade" onMouseDown={(e) => {
        if (e.target === e.currentTarget) setMenu(undefined)
      }}>
        <form className="writing-form" onSubmit={(e) => {
          e.preventDefault()
          const title = String(new FormData(e.currentTarget).get('title') ?? '')
          if (title.trim()) void rename(title)
        }}>
          <h2>重命名{menu === 'renameBook' ? '稿件' : '章节'}</h2>
          <input name="title" aria-label="标题" autoFocus required maxLength={2000} defaultValue={infoTarget.title ?? ''}
            onFocus={(e) => e.currentTarget.select()} />
          <div><button type="button" onClick={() => setMenu(undefined)}>取消</button><button className="primary" disabled={busy}>保存</button></div>
        </form>
      </div>}
      {(menu === 'book' || menu === 'chapter' || showForm) && (
        <div
          className={showForm ? 'writing-shade' : 'crumb-drop ' + menu}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setMenu(undefined)
          }}
        >
          {menu === 'book' || menu === 'chapter' ? (
            <div className="writing-switch">
              {menu === 'book'
                ? lib.books.map((b) => (
                    <button
                      key={b.id}
                      onClick={() => {
                        const ep =
                          lib.episodes.find((e) => e.manuscript_id === b.id && e.id === workspace.recent[b.id]) ??
                          lib.episodes.find((e) => e.manuscript_id === b.id)
                        if (ep) jump({ id: ep.id })
                        else {
                          setLib({ ...lib, books: [b, ...lib.books.filter((x) => x !== b)] })
                          update({ ...workspace, current: undefined })
                          setMenu(undefined)
                        }
                      }}
                    >
                      {b.title || '稿件 ' + b.id}
                    </button>
                  ))
                : chapters.map((c) => (
                    <button key={c.id} onClick={() => jump({ id: c.id })}>
                      {c.no} {c.title}
                    </button>
                  ))}
              <hr />
              <button onClick={() => setMenu(menu === 'book' ? 'newBook' : 'newChapter')}>
                ＋ 新建{menu === 'book' ? '稿件' : '章节'}
              </button>
              <button
                className="danger"
                disabled={menu === 'chapter' && !episode}
                onClick={() => remove(menu === 'book')}
              >
                删除当前{menu === 'book' ? '稿件' : '章节'}…
              </button>
            </div>
          ) : (
            form
          )}
        </div>
      )}
    </div>
  )
  return (
    <section className="writing">
      {(error || storageError) && (
        <div role="alert" className="banner error">
          {error || storageError}
          <button onClick={() => (storageError ? void persist() : retry((n) => n + 1))}>重试</button>
        </div>
      )}
      {lib ? (
        id && episode && work ? (
          <Page
            key={id}
            {...{ lib, dbPath, workspace, work, id, change, jump, bar, open, target, persist, keys }}
            saving={saving}
            nodes={data.nodes}
            locked={locked.has(id)}
            toggleLock={() =>
              setLocked((old) => {
                const next = new Set(old)
                if (next.has(id)) next.delete(id)
                else next.add(id)
                return next
              })
            }
            scroll={(top) => {
              const ws = current.current!
              if (ws.scroll[id] === top) return
              current.current = { ...ws, scroll: { ...ws.scroll, [id]: top } }
              clearTimeout(timer.current)
              timer.current = window.setTimeout(persist, 450)
            }}
            committed={async (value) => {
              setWork(id, { ...work, times: {}, base: '', original: value.blocks, value, dirty: false })
              await persist()
              await reload()
            }}
            reset={() => {
              const fresh = readChapter(parser!, lib, id, { ...work, dirty: false })
              sdk.clearHistoryDraft(scope(dbPath, id), true)
              setWork(id, fresh)
              setTarget(undefined)
            }}
            stale={work.dirty && work.base !== baseFor(lib, id)}
          />
        ) : (
          <>
            {bar}
            {(!bar || !showForm) && form}
          </>
        )
      ) : (
        !error && <p className="page-loading">正在读取正文…</p>
      )}
      {removal.dialog}
    </section>
  )
}
