import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { sdk, call, messageOf } from './api'
import { ConversationPane } from './ConversationPane'
import { useAgentState } from './useAgentState'
import { useExternalDragArmed } from './externalDrag'
import {
  PERMISSION_HINT,
  PERMISSION_LABEL,
  formatTokens,
  modelLabel,
  type ActiveState,
  type Attachment,
  type ChatMessage,
  type ConfigOption,
  type ConfigResult,
  type Conversation,
  type FileItem,
  type SkillItem,
  type Draft,
  type Permission,
} from './types'

const baseName = (target: string): string => target.split(/[\\/]/).filter(Boolean).pop() ?? target

const MIME_BY_EXT: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  jsx: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  csv: 'text/csv',
  py: 'text/x-python',
  sh: 'text/x-shellscript',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
}

const mimeOf = (target: string): string => {
  const ext = target.split('.').pop()?.toLowerCase() ?? ''
  return MIME_BY_EXT[ext] ?? 'text/plain'
}

export function ConversationApp(): ReactElement {
  const { ready, fatal, data, approvals, refresh, clearApproval } = useAgentState()
  useExternalDragArmed()
  const [active, setActive] = useState<ActiveState | null>(null)
  const [activeLoaded, setActiveLoaded] = useState(false)
  const [agentOptions, setAgentOptions] = useState<ConfigOption[]>([])
  const [configOptions, setConfigOptions] = useState<ConfigOption[]>([])
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | null>(null)

  const state = data?.state ?? null
  const selectedAgent = useMemo(
    () => state?.agents.find((item) => item.id === state.selectedAgentId) ?? null,
    [state],
  )
  const conversation = useMemo(
    () => state?.conversations.find((item) => item.id === active?.conversationId) ?? null,
    [state, active],
  )
  const draft = active?.draft ?? null
  const isDraft = Boolean(draft) || !conversation
  const streaming = !isDraft && conversation ? conversation.messages.some((message) => message.status === 'streaming') : false
  const approval = conversation && !draft ? approvals[conversation.id] ?? null : null

  const activeRef = useRef(active)
  activeRef.current = active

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
    let disposed = false
    void (async () => {
      try {
        const current = await call<ActiveState>('agent.active.get')
        if (disposed) return
        setActive(current)
        setActiveLoaded(true)
      } catch (error) {
        if (!disposed) showToast(messageOf(error))
      }
    })()
    return () => {
      disposed = true
    }
    // 只在启动时定义一次；后续 agent 切换由 active 事件带回默认值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])

  useEffect(() => {
    if (!ready) return
    return sdk.onEvent('agent.event', (payload) => {
      const event = payload as { type?: string; conversationId?: string | null; draft?: Draft | null }
      if (event?.type !== 'active') return
      setActive({
        conversationId: typeof event.conversationId === 'string' ? event.conversationId : null,
        draft: event.draft ?? null,
      })
    })
  }, [ready])

  // 没有选中对话也没有草稿时（例如刚删掉正在看的对话），自动开一张新对话。
  // 否则右侧会停在「没有工作区可选、发不出去」的空壳上。
  const startingDraft = useRef(false)
  useEffect(() => {
    if (!ready || !activeLoaded || !selectedAgent) return
    if (active?.conversationId || active?.draft) return
    if (startingDraft.current) return
    startingDraft.current = true
    void call<ActiveState>('agent.draft.start', {})
      .then((next) => setActive(next))
      .catch((error) => showToast(messageOf(error)))
      .finally(() => {
        startingDraft.current = false
      })
  }, [ready, activeLoaded, selectedAgent, active?.conversationId, active?.draft, showToast])

  // 代理的模型/力度选项（新对话用），探测一次后缓存。
  useEffect(() => {
    if (!ready || !selectedAgent || agentOptions.length > 0) return
    let disposed = false
    void call<{ options: ConfigOption[] }>('agent.agent.config', {})
      .then((config) => {
        if (!disposed) setAgentOptions(config.options ?? [])
      })
      .catch((error) => {
        if (!disposed) showToast(messageOf(error))
      })
    return () => {
      disposed = true
    }
  }, [ready, selectedAgent, agentOptions.length, showToast])

  // 斜杠菜单里的技能：来自 dsh 配置目录与工作区 skills/。
  const loadSkills = useCallback(async (): Promise<void> => {
    const result = await call<{ skills: SkillItem[] }>('agent.skills.list', {})
    setSkills(result.skills ?? [])
  }, [])

  useEffect(() => {
    if (!ready) return
    let disposed = false
    void loadSkills().catch(() => {
      if (!disposed) setSkills([])
    })
    return () => {
      disposed = true
    }
  }, [ready, loadSkills])

  const loadFiles = useCallback(async (folderPath: string): Promise<FileItem[]> => {
    if (!folderPath) return []
    try {
      const result = await call<{ files: FileItem[] }>('agent.files.list', { folderPath })
      return result.files ?? []
    } catch {
      return []
    }
  }, [])

  // 打开对话时补一份完整的 configOptions（模型/力度按会话里的实际值给）。
  useEffect(() => {
    const conversationId = active?.conversationId
    if (!conversationId || draft) {
      setConfigOptions([])
      return
    }
    let disposed = false
    void call<ConfigResult>('agent.conversations.config', { id: conversationId })
      .then((result) => {
        if (!disposed) setConfigOptions(result.configOptions)
      })
      .catch(() => {
        if (!disposed) setConfigOptions([])
      })
    return () => {
      disposed = true
    }
  }, [active?.conversationId, draft])

  // ---- 操作 -------------------------------------------------------------

  const updateDraft = useCallback(
    async (patch: { model?: string; effort?: string; permission?: Permission; folderPath?: string | null }): Promise<void> => {
      try {
        const next = await call<ActiveState>('agent.draft.update', patch)
        setActive(next)
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [showToast],
  )

  const changeConfig = useCallback(
    async (patch: { model?: string; effort?: string; permission?: Permission }): Promise<void> => {
      if (draft) {
        await updateDraft(patch)
        return
      }
      const id = activeRef.current?.conversationId
      if (!id) return
      try {
        if (patch.permission) await call('agent.conversations.setPermission', { id, permission: patch.permission })
        else await call('agent.conversations.setConfig', { id, ...patch })
        await refresh()
      } catch (error) {
        showToast(messageOf(error))
      }
    },
    [draft, refresh, showToast, updateDraft],
  )

  const send = useCallback(
    async (text: string, attachments: Attachment[]): Promise<void> => {
      const current = activeRef.current
      if (current?.draft) {
        const result = await call<{ conversation: Conversation; active: ActiveState }>('agent.draft.send', {
          text,
          attachments,
        })
        setActive(result.active)
        await refresh()
        return
      }
      const id = current?.conversationId
      if (!id) throw new Error('先在工作区里选一个对话')
      await call('agent.messages.send', { conversationId: id, text, attachments })
    },
    [refresh],
  )

  const steer = useCallback(async (text: string, attachments: Attachment[]): Promise<void> => {
    const current = activeRef.current
    if (current?.draft) {
      await send(text, attachments)
      return
    }
    const id = current?.conversationId
    if (!id) throw new Error('先在工作区里选一个对话')
    await call('agent.messages.steer', { conversationId: id, text, attachments })
  }, [send])

  const cancel = useCallback(async (): Promise<void> => {
    const id = activeRef.current?.conversationId
    if (!id) return
    try {
      await call('agent.messages.cancel', { conversationId: id })
    } catch (error) {
      showToast(messageOf(error))
    }
  }, [showToast])

  const approve = useCallback(
    (requestId: string, optionId: string) => {
      const id = activeRef.current?.conversationId
      if (id) clearApproval(id)
      void call('agent.messages.approval', { requestId, optionId }).catch((error) => showToast(messageOf(error)))
    },
    [clearApproval, showToast],
  )

  const pickAttachments = useCallback(async (): Promise<Attachment[]> => {
    const paths = await sdk.request<string[]>('main', 'dialog.openFile', { title: '选择附件' })
    return (paths ?? []).map((target) => ({ path: target, name: baseName(target), mimeType: mimeOf(target) }))
  }, [])

  const addFolder = useCallback(async (): Promise<void> => {
    try {
      const result = await call<{ paths: string[] }>('agent.folders.add')
      await refresh()
      const created = result.paths?.[0]
      if (created && activeRef.current?.draft) await updateDraft({ folderPath: created })
    } catch (error) {
      showToast(messageOf(error))
    }
  }, [refresh, showToast, updateDraft])

  // ---- 菜单命令 ---------------------------------------------------------

  useEffect(() => {
    if (!ready) return
    const messageOfArgs = (args: Record<string, unknown> | undefined): ChatMessage | null => {
      const messageId = typeof args?.messageId === 'string' ? args.messageId : ''
      const current = state
      const thread = current?.conversations.find((item) => item.id === activeRef.current?.conversationId) ?? null
      return thread?.messages.find((item) => item.id === messageId) ?? null
    }
    const off = sdk.onRequest('window.command', async (payload) => {
      const { commandId, args } = (payload ?? {}) as { commandId?: string; args?: Record<string, unknown> }
      try {
        switch (commandId) {
          case 'agent.message.copy': {
            await copyText(messageOfArgs(args)?.text)
            return { ok: true }
          }
          case 'agent.message.usage': {
            const message = messageOfArgs(args)
            if (!message) return { ok: false }
            const usage = message.usageAtEnd ? formatTokens(message.usageAtEnd) : '未知'
            showToast(`上下文 ${usage} · ${message.status} · ${message.tools.length} 次工具调用`)
            return { ok: true }
          }
          default:
            return { ok: false }
        }
      } catch (error) {
        showToast(messageOf(error))
        return { ok: false }
      }
    })
    return off
  }, [ready, copyText, showToast, state])

  // ---- 显示 -------------------------------------------------------------

  const thread = isDraft
    ? null
    : conversation

  const title = draft ? '新对话' : conversation?.customTitle ?? conversation?.title ?? '新对话'
  const folderPath = draft?.folderPath ?? conversation?.folderPath ?? ''
  const model = draft?.model ?? conversation?.model ?? ''
  const effort = draft?.effort ?? conversation?.effort ?? ''
  const permission: Permission = draft?.permission ?? conversation?.permission ?? 'workspace-write'
  const usage = conversation?.usage ?? null

  const options = draft ? agentOptions : configOptions
  const modelOption = options.find((option) => option.id === 'model')
  const effortOption = options.find((option) => option.id === 'reasoning_effort')
  const modelValues = useMemo(() => {
    const values = [...(modelOption?.options ?? [])]
    const current = modelLabel(model)
    if (model && !values.some((item) => item.value === model)) {
      values.unshift({ value: model, name: current || model })
    }
    return values
  }, [modelOption, model])
  const effortValues = effortOption?.options ?? []

  const messageMenu = (event: React.MouseEvent, message: ChatMessage): void => {
    event.preventDefault()
    sdk.openContextMenu(
      'agent.message',
      { conversationId: conversation?.id ?? null, messageId: message.id },
      { x: event.clientX, y: event.clientY },
    )
  }

  if (fatal) {
    return (
      <div className="agent-app agent-fatal">
        <h1>代理agent 对话起不来</h1>
        <p>{fatal}</p>
      </div>
    )
  }

  if (!ready || !state) {
    return <div className="agent-app agent-loading">正在读取代理配置…</div>
  }

  if (!selectedAgent) {
    return (
      <div className="agent-app agent-fatal">
        <h1>还没有选择代理</h1>
        <p>先在「代理agent 工作区」窗口里选择或新增一个 dsh 代理。</p>
      </div>
    )
  }

  const folderSelect = draft ? (
    <div className="composer-folder">
      <span className="composer-label">工作区</span>
      <select
        value={draft.folderPath ?? ''}
        onChange={(event) => {
          const value = event.target.value
          if (value === '__add__') {
            void addFolder()
            return
          }
          void updateDraft({ folderPath: value || null })
        }}
      >
        {state.folders.length === 0 ? <option value="">先添加文件夹</option> : null}
        {state.folders.map((folder) => (
          <option key={folder.path} value={folder.path}>
            {folder.name || baseName(folder.path)}
          </option>
        ))}
        <option value="__add__">＋ 新建文件夹…</option>
      </select>
    </div>
  ) : null

  const composerControls = (
    <div className="composer-config">
      <label className="mini-control" title="模型">
        <span>模型</span>
        <select
          value={model}
          disabled={draft ? modelValues.length === 0 : streaming || modelValues.length === 0}
          onChange={(event) => void changeConfig({ model: event.target.value })}
        >
          {modelValues.length === 0 ? (
            <option value={model}>{modelLabel(model) || '默认'}</option>
          ) : (
            modelValues.map((item) => (
              <option key={item.value} value={item.value}>
                {item.name}
              </option>
            ))
          )}
        </select>
      </label>

      <label className="mini-control" title="推理力度">
        <span>力度</span>
        <select
          value={effort}
          disabled={draft ? effortValues.length === 0 : streaming || effortValues.length === 0}
          onChange={(event) => void changeConfig({ effort: event.target.value })}
        >
          {effortValues.length === 0 ? (
            <option value={effort}>{effort || '默认'}</option>
          ) : (
            effortValues.map((item) => (
              <option key={item.value} value={item.value}>
                {item.name}
              </option>
            ))
          )}
        </select>
      </label>

      <label className="mini-control" title={PERMISSION_HINT[permission]}>
        <span>权限</span>
        <select
          value={permission}
          disabled={streaming}
          onChange={(event) => void changeConfig({ permission: event.target.value as Permission })}
        >
          {(['read-only', 'workspace-write', 'danger-full-access'] as const).map((value) => (
            <option key={value} value={value}>
              {PERMISSION_LABEL[value]}
            </option>
          ))}
        </select>
      </label>
    </div>
  )

  return (
    <div className="agent-app conversation-app">
      <header className="conversation-head">
        <div className="conversation-title-block">
          <h1 title={title}>{title}</h1>
          <span className="conversation-folder" title={folderPath}>
            {folderPath ? (draft ? `新对话 · ${folderPath}` : folderPath) : '还没有选工作区文件夹'}
          </span>
        </div>
        <div className="conversation-meta">
          {usage ? (
            <span className="meta-chip" title="上下文占用">
              {formatTokens(usage)}
            </span>
          ) : null}
          {!isDraft && conversation?.sessionId ? (
            <button
              type="button"
              className="meta-chip"
              title={conversation.sessionId}
              onClick={() => void copyText(conversation.sessionId)}
            >
              session {conversation.sessionId.slice(0, 8)}
            </button>
          ) : (
            <span className="meta-chip muted-chip">未开始</span>
          )}
        </div>
      </header>

      <ConversationPane
        conversation={thread}
        streaming={streaming}
        approval={approval}
        onSend={send}
        onSteer={steer}
        onCancel={cancel}
        onApproval={approve}
        onPickAttachments={pickAttachments}
        onMessageContextMenu={messageMenu}
        composerTop={folderSelect}
        composerControls={composerControls}
        skills={skills}
        onLoadFiles={loadFiles}
        folderPath={thread?.folderPath ?? draft?.folderPath ?? ''}
      />

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  )
}
