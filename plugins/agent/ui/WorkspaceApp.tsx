import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react'
import { sdk, call, messageOf } from './api'
import { AgentPicker } from './AgentPicker'
import { PromptDialog } from './dialogs'
import { useAgentState } from './useAgentState'
import { useExternalDragArmed } from './externalDrag'
import {
  PERMISSION_LABEL,
  formatRelative,
  type ActiveState,
  type AgentConfig,
  type Conversation,
  type Detection,
  type Permission,
} from './types'

const baseName = (target: string): string => target.split(/[\\/]/).filter(Boolean).pop() ?? target

export function WorkspaceApp(): ReactElement {
  const { ready, fatal, data, refresh } = useAgentState()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [activeId, setActiveId] = useState<string | null>(null)
  const [draftOpen, setDraftOpen] = useState(false)
  const [picker, setPicker] = useState<{ mode: 'select' | 'create' | 'edit'; firstRun: boolean; editAgentId: string | null } | null>(null)
  const [renaming, setRenaming] = useState<Conversation | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | null>(null)

  useExternalDragArmed()

  const state = data?.state ?? null
  const detection: Detection = data?.detection ?? { ok: false, error: '正在检测…' }
  const selectedAgent = useMemo(
    () => state?.agents.find((item) => item.id === state.selectedAgentId) ?? null,
    [state],
  )

  const stateRef = useRef({ data, activeId })
  stateRef.current = { data, activeId }

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2600)
  }, [])

  const copyText = useCallback(
    async (text: string | null | undefined) => {
      if (!text) {
        showToast('没有可复制的内容')
        return
      }
      try {
        await call('agent.clipboard.write', { text })
        showToast('已复制')
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [showToast],
  )

  // ---- 启动 -------------------------------------------------------------

  useEffect(() => {
    if (!ready) return
    void call<ActiveState>('agent.active.get')
      .then((active) => {
        setActiveId(active.conversationId)
        setDraftOpen(Boolean(active.draft))
      })
      .catch((error) => showToast(messageOf(error)))
  }, [ready, showToast])

  useEffect(() => {
    if (!state) return
    if (!state.selectedAgentId) {
      setPicker({ mode: 'select', firstRun: true, editAgentId: null })
    } else if (!detection.ok) {
      const selected = state.agents.find((item) => item.id === state.selectedAgentId) ?? null
      setPicker({ mode: 'select', firstRun: false, editAgentId: selected?.id ?? null })
    }
  }, [state, detection.ok])

  // 新加进来的文件夹默认展开。
  useEffect(() => {
    if (!state) return
    setExpanded((current) => {
      const next = { ...current }
      let changed = false
      for (const folder of state.folders) {
        if (next[folder.path] === undefined) {
          next[folder.path] = true
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [state])

  // ---- 事件 -------------------------------------------------------------

  useEffect(() => {
    if (!ready) return
    return sdk.onEvent('agent.event', (payload) => {
      const event = payload as { type?: string; conversationId?: string | null; draft?: unknown }
      if (event?.type !== 'active') return
      setActiveId(typeof event.conversationId === 'string' ? event.conversationId : null)
      setDraftOpen(Boolean(event.draft))
    })
  }, [ready])

  // ---- 操作 -------------------------------------------------------------

  const addFolder = useCallback(async (): Promise<string | null> => {
    try {
      const result = await call<{ added: number; paths: string[] }>('agent.folders.add')
      await refresh()
      return result.paths[0] ?? null
    } catch (error) {
      showToast(messageOf(error))
      return null
    }
  }, [refresh, showToast])

  /** 拖进来的文件夹直接加进工作区（不弹选择器）。 */
  const addFolders = useCallback(
    async (paths: string[]): Promise<void> => {
      try {
        await call('agent.folders.add', { paths })
        await refresh()
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [refresh, showToast],
  )

  useEffect(() => {
    const offHit = sdk.onDropHit((query) => {
      if (query.entries.length === 0) return { zone: 'agent-workspace', accept: false, hint: '工作区只收文件夹' }
      if (query.entries.some((entry) => entry.kind === 'file')) {
        return { zone: 'agent-workspace', accept: false, hint: '工作区只收文件夹，文件请拖到对话' }
      }
      return { zone: 'agent-workspace', accept: true, hint: '松开加入工作区' }
    })
    const offAccept = sdk.onDropAccept(({ entries }) => {
      const paths = entries.filter((entry) => entry.kind === 'dir').map((entry) => entry.path)
      if (paths.length === 0) return { ok: false, reason: '工作区只收文件夹' }
      void addFolders(paths)
      return { ok: true }
    })
    return () => {
      offHit()
      offAccept()
    }
  }, [addFolders])

  const openConversation = useCallback(
    async (conversation: Conversation): Promise<void> => {
      try {
        await call('agent.conversations.activate', { id: conversation.id })
        setActiveId(conversation.id)
        setDraftOpen(false)
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [showToast],
  )

  const startDraft = useCallback(
    async (folderPath: string): Promise<void> => {
      try {
        await call('agent.draft.start', { folderPath })
        setDraftOpen(true)
        setActiveId(null)
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [showToast],
  )

  const deleteConversation = useCallback(
    async (conversation: Conversation): Promise<void> => {
      const index = await sdk.confirm({
        title: '删除对话',
        message: `删除「${conversation.customTitle ?? conversation.title}」？`,
        detail: '本地对话记录会删掉；dsh 那边的会话也会关闭。',
        buttons: ['删除', '取消'],
        cancelId: 1,
        defaultId: 1,
      })
      if (index !== 0) return
      try {
        await call('agent.conversations.delete', { id: conversation.id })
        if (stateRef.current.activeId === conversation.id) setActiveId(null)
        await refresh()
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [refresh, showToast],
  )

  const deleteFolder = useCallback(
    async (folderPath: string): Promise<void> => {
      const count = stateRef.current.data?.state.conversations.filter((item) => item.folderPath === folderPath).length ?? 0
      const name = baseName(folderPath)
      const index = await sdk.confirm({
        title: '将文件夹从工作区移除',
        message: `把「${name}」从工作区移除？`,
        detail:
          count > 0
            ? `这个文件夹下的 ${count} 个对话也会一起从工作区移除，dsh 那边正在跑的会话会关闭；磁盘上的文件不受影响。`
            : '这个文件夹下还没有对话；磁盘上的文件不受影响。',
        buttons: ['移除', '取消'],
        cancelId: 1,
        defaultId: 1,
      })
      if (index !== 0) return
      try {
        await call('agent.folders.remove', { path: folderPath })
        await refresh()
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [refresh, showToast],
  )

  const pickerHandlers = {
    onSelect: async (id: string) => {
      await call('agent.agents.select', { id })
      await refresh()
      setPicker(null)
    },
    onCreate: async (draft: { name: string; command: string; permission: Permission }) => {
      try {
        await call<{ agent: AgentConfig }>('agent.agents.create', draft)
        await refresh()
        setPicker(null)
        showToast('已新增代理')
      } catch (error) {
        throw new Error(messageOf(error))
      }
    },
    onUpdate: async (id: string, draft: { name: string; command: string; permission: Permission }) => {
      try {
        await call('agent.agents.update', { id, ...draft })
        await refresh()
        setPicker(null)
        showToast('已保存')
      } catch (error) {
        throw new Error(messageOf(error))
      }
    },
    onDelete: async (id: string) => {
      try {
        await call('agent.agents.delete', { id })
        const snapshot = await refresh()
        if (!snapshot.state.selectedAgentId) setPicker({ mode: 'select', firstRun: true, editAgentId: null })
        showToast('已删除代理')
      } catch (error) {
        throw new Error(messageOf(error))
      }
    },
  }

  // ---- 菜单命令 ---------------------------------------------------------

  useEffect(() => {
    if (!ready) return
    const current = (): Conversation | null => {
      const snapshot = stateRef.current.data
      return snapshot?.state.conversations.find((item) => item.id === stateRef.current.activeId) ?? null
    }
    const off = sdk.onRequest('window.command', async (payload) => {
      const { commandId, args } = (payload ?? {}) as { commandId?: string; args?: Record<string, unknown> }
      const conversationId = typeof args?.conversationId === 'string' ? args.conversationId : ''
      const conversation =
        stateRef.current.data?.state.conversations.find((item) => item.id === conversationId) ?? current()
      try {
        switch (commandId) {
          case 'agent.folder.remove': {
            const folderPath = typeof args?.folderPath === 'string' ? args.folderPath : ''
            if (folderPath) await deleteFolder(folderPath)
            return { ok: true }
          }
          case 'agent.conversation.pin':
            if (conversation) await call('agent.conversations.pin', { id: conversation.id, pinned: true })
            return { ok: true }
          case 'agent.conversation.unpin':
            if (conversation) await call('agent.conversations.pin', { id: conversation.id, pinned: false })
            return { ok: true }
          case 'agent.conversation.rename':
            if (conversation) setRenaming(conversation)
            return { ok: true }
          case 'agent.conversation.copySession':
            if (conversation?.sessionId) await copyText(conversation.sessionId)
            else showToast('这个对话还没有 session')
            return { ok: true }
          case 'agent.conversation.delete':
            if (conversation) await deleteConversation(conversation)
            return { ok: true }
          default:
            return { ok: false }
        }
      } catch (error) {
        showToast(messageOf(error))
        return { ok: false }
      }
    })
    return off
  }, [ready, copyText, deleteConversation, deleteFolder, showToast])

  // ---- 右键菜单 ---------------------------------------------------------

  const folderMenu = (event: ReactMouseEvent, folderPath: string): void => {
    event.preventDefault()
    sdk.openContextMenu('agent.folder', { folderPath }, { x: event.clientX, y: event.clientY })
  }

  const conversationMenu = (event: ReactMouseEvent, conversation: Conversation): void => {
    event.preventDefault()
    sdk.openContextMenu(
      'agent.conversation',
      {
        conversationId: conversation.id,
        conversationPinned: conversation.pinned,
        conversationHasSession: Boolean(conversation.sessionId),
      },
      { x: event.clientX, y: event.clientY },
    )
  }

  if (fatal) {
    return (
      <div className="agent-app agent-fatal">
        <h1>代理agent 工作区起不来</h1>
        <p>{fatal}</p>
      </div>
    )
  }

  if (!ready || !state) {
    return <div className="agent-app agent-loading">正在读取代理配置…</div>
  }

  return (
    <div className="agent-app workspace-app">
      <header className="workspace-head">
        <div className="workspace-title">
          <h1>工作区</h1>
          <span className="workspace-sub">{state.folders.length} 个文件夹 · {state.conversations.length} 个对话</span>
        </div>
        <button type="button" className="icon-button" title="添加工作区文件夹" onClick={() => void addFolder()}>
          ＋
        </button>
      </header>

      <div className="tree">
        {state.folders.length === 0 ? (
          <div className="tree-empty">
            <p>还没有工作区文件夹。</p>
            <p className="muted">添加一个文件夹，然后在文件夹右侧点 ＋ 开始新对话。</p>
            <button type="button" className="button button-primary" onClick={() => void addFolder()}>
              添加文件夹…
            </button>
          </div>
        ) : (
          state.folders.map((folder) => {
            const items = state.conversations
              .filter((item) => item.folderPath === folder.path)
              .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
            const open = expanded[folder.path] !== false
            return (
              <section key={folder.path} className="tree-folder" data-folder-path={folder.path}>
                <div
                  className="folder-row"
                  onContextMenu={(event) => folderMenu(event, folder.path)}
                  onClick={() => setExpanded((current) => ({ ...current, [folder.path]: !open }))}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setExpanded((current) => ({ ...current, [folder.path]: !open }))
                    }
                  }}
                >
                  <span className={`folder-caret${open ? ' is-open' : ''}`} aria-hidden />
                  <span className="folder-name" title={folder.path}>
                    {folder.name || baseName(folder.path)}
                  </span>
                  <span className="folder-count">{items.length}</span>
                  <button
                    type="button"
                    className="folder-add"
                    title="在这个文件夹里新建对话"
                    onClick={(event) => {
                      event.stopPropagation()
                      void startDraft(folder.path)
                    }}
                  >
                    ＋
                  </button>
                </div>

                {open ? (
                  <div className="folder-children">
                    {items.length === 0 ? (
                      <p className="folder-empty">还没有对话，点右侧 ＋ 新建</p>
                    ) : (
                      items.map((item) => {
                        const streaming = item.messages.some((message) => message.status === 'streaming')
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`conversation-row${item.id === activeId && !draftOpen ? ' is-active' : ''}`}
                            onClick={() => void openConversation(item)}
                            onContextMenu={(event) => conversationMenu(event, item)}
                          >
                            <span className="conversation-title">
                              {item.pinned ? <span className="pin" title="已置顶">📌</span> : null}
                              {item.customTitle ?? item.title}
                            </span>
                            <span className="conversation-sub">
                              {item.sessionId ? '有 session' : '未开始'} · {formatRelative(item.updatedAt)}
                              {streaming ? ' · 回复中' : ''}
                            </span>
                            <span className="conversation-badge">{PERMISSION_LABEL[item.permission].slice(0, 2)}</span>
                          </button>
                        )
                      })
                    )}
                  </div>
                ) : null}
              </section>
            )
          })
        )}
      </div>

      <footer className="workspace-foot">
        <button
          type="button"
          className="agent-chip"
          title="切换代理"
          onClick={() => setPicker({ mode: 'select', firstRun: false, editAgentId: null })}
        >
          <span className={`agent-dot${detection.ok ? ' is-ok' : ' is-bad'}`} aria-hidden />
          {selectedAgent?.name ?? '未选择代理'}
          <span className="agent-chip-caret">⌄</span>
        </button>
      </footer>

      {picker ? (
        <AgentPicker
          agents={state.agents}
          selectedId={state.selectedAgentId}
          detection={detection}
          firstRun={picker.firstRun}
          initialMode={picker.mode}
          editAgentId={picker.editAgentId}
          onSelect={pickerHandlers.onSelect}
          onCreate={pickerHandlers.onCreate}
          onUpdate={pickerHandlers.onUpdate}
          onDelete={pickerHandlers.onDelete}
          onClose={() => setPicker(null)}
        />
      ) : null}

      {renaming ? (
        <PromptDialog
          title="重命名对话"
          label="标题"
          value={renaming.customTitle ?? renaming.title}
          onSubmit={(value) => {
            const target = renaming
            setRenaming(null)
            if (value) {
              void call('agent.conversations.rename', { id: target.id, title: value })
                .then(() => refresh())
                .catch((error) => showToast(messageOf(error)))
            }
          }}
          onCancel={() => setRenaming(null)}
        />
      ) : null}

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  )
}
