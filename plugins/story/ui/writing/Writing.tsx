import { useCallback, useEffect, useRef, useState } from 'react'
import { useEditor } from '@tiptap/react'
import { markdownEngine } from '../../../markdown/ui/engine'
import { call, messageOf, sdk } from '../api'
import { useDeleteRecord } from '../DeleteRecord'
import type { GraphPayload } from '../graph/model'
import type { NodeTarget } from '../graph/Records'
import { Backlinks, type Source } from './Backlinks'
import {
  type Chapter,
  type Library,
  type Workspace,
  type Anchor,
  type Work,
  readChapter,
  chapterName,
  baseFor,
} from './model'
import { updateWork } from './changes'
import { Page } from './Page'
import './writing.css'

interface Props {
  dbPath: string
  data: GraphPayload
  active: boolean
  annotationsPage: boolean
  onSources: (sources: Source[]) => void
  writingTarget?: NodeTarget
  destination?: Source
  show: () => void
  open: (target: NodeTarget) => void
  reload: () => Promise<void>
}
type Destination = { id: number; anchor?: Anchor; block?: string }
const empty = (): Workspace => ({ work: {}, scroll: {}, recent: {} })
const scope = (path: string, id: number) => JSON.stringify(['writing', path, id])

export function Writing({
  dbPath,
  data,
  active,
  annotationsPage,
  onSources,
  writingTarget,
  destination,
  show,
  open,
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
  const [menu, setMenu] = useState<'book' | 'chapter' | 'newBook' | 'newChapter'>()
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
  const [query, setQuery] = useState('')
  const [locked, setLocked] = useState<Set<number>>(new Set())
  const [reloadKey, retry] = useState(0)
  const timer = useRef<number>()
  const persist = useCallback(async () => {
    clearTimeout(timer.current)
    if (!current.current) return true
    const snapshot = current.current
    try {
      await call('story.workspaceSave', { path: dbPath, workspace: snapshot }, 30000)
      if (current.current === snapshot) setSaving(false)
      setStorageError('')
      return true
    } catch (e) {
      setStorageError(messageOf(e))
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
    if (storageError) {
      void persist()
      return
    }
    setTarget({ ...dest })
    const ws = current.current!
    update({ ...ws, current: dest.id, recent: { ...ws.recent, [next.manuscript_id]: dest.id } })
    setMenu(undefined)
    show()
  }
  useEffect(() => {
    if (destination) jump({ id: destination.episode, anchor: destination.link })
  }, [destination])

  const handled = useRef<NodeTarget>()
  useEffect(() => {
    if (!writingTarget || !lib || handled.current === writingTarget) return
    handled.current = writingTarget
    const { type, id } = writingTarget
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
  const change = (value: Chapter, label: string, group?: string) => {
    if (!id || locked.has(id)) return
    const entry = current.current!.work[id]
    sdk.recordHistory(label, scope(dbPath, id), entry.value, value, group)
    setWork(
      id,
      updateWork(
        entry,
        value,
        lib!.notes.filter((n) => n.episode_id === id)
      )
    )
  }
  useEffect(
    () =>
      sdk.onRequest('window.history.apply', (payload) => {
        const entry = payload as { scope: string; value: Chapter }
        const [kind, path, key] = JSON.parse(entry.scope)
        if (kind !== 'writing' || path !== dbPath) return
        const prior = current.current?.work[key]
        if (!prior || locked.has(key)) throw new Error('请先解锁正文并确认章节仍存在')
        setWork(
          key,
          updateWork(
            prior,
            entry.value,
            lib!.notes.filter((n) => n.episode_id === key)
          )
        )
        jump({ id: key })
        return { applied: true }
      }),
    [dbPath, lib, locked]
  )
  const create = async (form: HTMLFormElement, newBook: boolean) => {
    const fields = Object.fromEntries(new FormData(form))
    setBusy(true)
    try {
      const next = await call<{ episode: number }>('story.writeChapter', {
        path: dbPath,
        body: { action: 'create', book: newBook ? undefined : book?.id, ...fields },
      })
      update({ ...current.current!, current: next.episode })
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
        sdk.clearHistoryDraft(scope(dbPath, key))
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
  if (annotationsPage && lib)
    return (
      <section className="body-index">
        <h3>正文批注</h3>
        <input type="search" placeholder="搜索正文批注" value={query} onChange={(e) => setQuery(e.target.value)} />
        {lib.episodes.flatMap((ep) =>
          workspace.work[ep.id]?.value.notes.map((note) => {
            const name = chapterName(lib, ep)
            return (name + note.quote + note.body).includes(query) ? (
              <div key={note.id}>
                <button onClick={() => jump({ id: ep.id, anchor: note })}>
                  {name} · {note.quote.slice(0, 60)} — {note.body}
                </button>
                <Backlinks target={'note:' + note.id} />
              </div>
            ) : null
          })
        )}
      </section>
    )
  if (!active) return null
  const newBook = !book || menu === 'newBook'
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
          title="关闭 · Esc"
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
      <button className="crumb-title" title={book.title} onClick={() => open({ type: 'manuscript', id: book.id })}>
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
        onClick={() => episode && open({ type: 'episode', id: episode.id })}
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
      {menu && (
        <div
          className={menu === 'book' || menu === 'chapter' ? 'crumb-drop ' + menu : 'writing-shade'}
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
                      {c.no} · {c.title}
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
            {...{ lib, dbPath, workspace, work, id, change, jump, bar, open, target, persist }}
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
              current.current!.scroll[id] = top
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
              setWork(id, fresh)
              setTarget(undefined)
            }}
            stale={work.dirty && work.base !== baseFor(lib, id)}
          />
        ) : (
          <>
            {bar}
            {form}
          </>
        )
      ) : (
        !error && <p className="page-loading">正在读取正文…</p>
      )}
      {removal.dialog}
    </section>
  )
}
