import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { messageOf, sdk } from './api'
import { Markdown } from './Markdown'
import {
  formatClock,
  formatTokens,
  type ApprovalRequest,
  type Attachment,
  type ChatMessage,
  type Conversation,
  type FileItem,
  type SkillItem,
  type ToolCall,
} from './types'

const MIME: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  js: 'text/javascript',
  jsx: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  py: 'text/x-python',
  yml: 'text/yaml',
  yaml: 'text/yaml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const mimeOf = (file: string): string => {
  const ext = file.split('.').pop()?.toLowerCase() ?? ''
  return MIME[ext] ?? 'text/plain'
}

const statusText = (message: ChatMessage): string => {
  if (message.status === 'streaming') return '正在回复'
  if (message.status === 'cancelled') return '已暂停'
  if (message.status === 'error') return '出错了'
  return ''
}

function ToolRow({ tool }: { tool: ToolCall }): ReactElement {
  const [open, setOpen] = useState(false)
  const command =
    tool.input && typeof tool.input === 'object' && 'command' in tool.input
      ? String((tool.input as { command?: unknown }).command ?? '')
      : ''
  const running = tool.status === 'in_progress'
  return (
    <div className={`tool-row${open ? ' is-open' : ''}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((value) => !value)}>
        <span className={`tool-status tool-status-${tool.status}`}>{running ? '·' : tool.status === 'failed' ? '✕' : '✓'}</span>
        <span className="tool-title">{tool.title}</span>
        {command ? <code className="tool-command">{command}</code> : null}
        <span className="tool-caret">{open ? '▾' : '▸'}</span>
      </button>
      {open ? (
        <div className="tool-detail">
          {tool.input ? <pre className="tool-input">{JSON.stringify(tool.input, null, 2)}</pre> : null}
          {tool.output ? <pre className="tool-output">{tool.output}</pre> : null}
        </div>
      ) : null}
    </div>
  )
}

function AssistantMessage({
  message,
  onContextMenu,
}: {
  message: ChatMessage
  onContextMenu?: (event: React.MouseEvent, message: ChatMessage) => void
}): ReactElement {
  const streaming = message.status === 'streaming'
  return (
    <article
      className={`message message-assistant${streaming ? ' is-streaming' : ''}`}
      data-message-id={message.id}
      onContextMenu={(event) => onContextMenu?.(event, message)}
    >
      <header className="message-head">
        <span className="message-author">dsh</span>
        <span className="message-time">{formatClock(message.createdAt)}</span>
        {statusText(message) ? <span className={`message-status status-${message.status}`}>{statusText(message)}</span> : null}
      </header>

      {message.thoughts.length > 0 ? (
        <details className="thoughts">
          <summary>思考过程（{message.thoughts.length} 段）</summary>
          {message.thoughts.map((thought) => (
            <p key={thought.id} className="thought">
              {thought.text}
            </p>
          ))}
        </details>
      ) : null}

      {message.tools.length > 0 ? (
        <details className="tool-list" open={streaming}>
          <summary>工具调用（{message.tools.length}）</summary>
          {message.tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} />
          ))}
        </details>
      ) : null}

      {message.text ? (
        <div className="message-text">
          <Markdown text={message.text} />
        </div>
      ) : null}
      {streaming && !message.text ? <div className="message-text muted">等待第一条回复…</div> : null}
      {!streaming && !message.text && message.tools.length === 0 && message.thoughts.length === 0 ? (
        <div className="message-text muted">（这一轮没有文字输出）</div>
      ) : null}

      {message.error ? <div className="message-error">{message.error}</div> : null}

      <footer className="message-foot">
        {message.usageAtEnd ? <span>上下文 {formatTokens(message.usageAtEnd)}</span> : null}
        {message.finishedAt ? <span>耗时 {Math.max(1, Math.round((message.finishedAt - message.createdAt) / 1000))}s</span> : null}
      </footer>
    </article>
  )
}

function UserMessage({
  message,
  onContextMenu,
}: {
  message: ChatMessage
  onContextMenu?: (event: React.MouseEvent, message: ChatMessage) => void
}): ReactElement {
  return (
    <article
      className="message message-user"
      data-message-id={message.id}
      onContextMenu={(event) => onContextMenu?.(event, message)}
    >
      <div className="message-text">{message.text}</div>
      <header className="message-head">
        <span className="message-time">{formatClock(message.createdAt)}</span>
        <span className="message-author">你</span>
      </header>
    </article>
  )
}

export interface ConversationPaneProps {
  conversation: Conversation | null
  streaming: boolean
  approval: ApprovalRequest | null
  onSend: (text: string, attachments: Attachment[]) => Promise<void>
  onSteer: (text: string, attachments: Attachment[]) => Promise<void>
  onCancel: () => Promise<void>
  onApproval: (requestId: string, optionId: string) => void
  onPickAttachments: () => Promise<Attachment[]>
  onMessageContextMenu: (event: React.MouseEvent, message: ChatMessage) => void
  /** 斜杠菜单里的技能与当前工作区文件。 */
  skills?: SkillItem[]
  onLoadSkills?: () => Promise<void>
  onLoadFiles?: (folderPath: string) => Promise<FileItem[]>
  /** 当前对话/草稿所在的工作区文件夹，斜杠菜单用它列文件。 */
  folderPath?: string
  /** 输入框上方的附加控件（新对话的工作区选择）。 */
  composerTop?: ReactNode
  /** 输入框内、附件按钮之后的控件（模型 / 力度 / 权限）。 */
  composerControls?: ReactNode
}

type SlashEntry =
  | { kind: 'skill'; skill: SkillItem }
  | { kind: 'file'; file: FileItem }
  | { kind: 'pick' }

export function ConversationPane(props: ConversationPaneProps): ReactElement {
  const { conversation, streaming, approval, skills = [] } = props
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [slash, setSlash] = useState<{ query: string; start: number; index: number } | null>(null)
  const [slashFiles, setSlashFiles] = useState<FileItem[]>([])
  const filesFor = useRef<string | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const messages = conversation?.messages ?? []
  const last = messages[messages.length - 1]

  useEffect(() => {
    setError('')
    setAttachments([])
  }, [conversation?.id])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [conversation?.id, messages.length, last?.text.length, last?.tools.length, last?.status])

  const submit = useCallback(
    async (steer: boolean): Promise<void> => {
      const value = text.trim()
      if (!value) return
      setBusy(true)
      setError('')
      try {
        if (steer) await props.onSteer(value, attachments)
        else await props.onSend(value, attachments)
        setText('')
        setAttachments([])
      } catch (caught) {
        setError(messageOf(caught))
      } finally {
        setBusy(false)
        textareaRef.current?.focus()
      }
    },
    [attachments, props, text],
  )

  // 拖进来的文件变成输入框上方的引用 chip；工作区/对话各收各的类型。
  useEffect(() => {
    const offHit = sdk.onDropHit((query) => {
      if (query.entries.length === 0) return { zone: 'agent-conversation', accept: false, hint: '对话只收文件' }
      if (query.entries.some((entry) => entry.kind === 'dir')) {
        return { zone: 'agent-conversation', accept: false, hint: '文件夹请拖到工作区' }
      }
      return { zone: 'agent-conversation', accept: true, hint: '松开添加引用' }
    })
    const offAccept = sdk.onDropAccept(({ entries }) => {
      const files = entries.filter((entry) => entry.kind === 'file')
      if (files.length === 0) return { ok: false, reason: '对话只收文件' }
      setAttachments((current) => {
        const seen = new Set(current.map((item) => item.path))
        const added: Attachment[] = files
          .filter((entry) => !seen.has(entry.path))
          .map((entry) => ({ path: entry.path, name: entry.name, mimeType: mimeOf(entry.path) }))
        return added.length === 0 ? current : [...current, ...added]
      })
      return { ok: true }
    })
    return () => {
      offHit()
      offAccept()
    }
  }, [])

  const addAttachments = async (): Promise<void> => {
    try {
      const picked = await props.onPickAttachments()
      if (picked.length === 0) return
      setAttachments((current) => {
        const seen = new Set(current.map((item) => item.path))
        return [...current, ...picked.filter((item) => !seen.has(item.path))]
      })
    } catch (caught) {
      setError(messageOf(caught))
    }
  }

  // ---- 斜杠菜单 ---------------------------------------------------------

  useEffect(() => {
    filesFor.current = null
    setSlashFiles([])
  }, [props.folderPath])

  const openFiles = useCallback(async (): Promise<void> => {
    const folderPath = props.folderPath ?? ''
    if (!folderPath || filesFor.current === folderPath) return
    filesFor.current = folderPath
    const files = (await props.onLoadFiles?.(folderPath)) ?? []
    setSlashFiles(files)
  }, [props.folderPath, props.onLoadFiles])

  const syncSlash = useCallback(
    (value: string, caret: number): void => {
      const before = value.slice(0, caret)
      const match = /(?:^|\s)\/([^\s/]*)$/.exec(before)
      if (!match) {
        setSlash(null)
        return
      }
      const query = match[1] ?? ''
      const start = caret - query.length - 1
      setSlash((current) => ({ query, start, index: current && current.query === query ? current.index : 0 }))
      if (skills.length === 0 && props.onLoadSkills) void props.onLoadSkills().catch(() => undefined)
      void openFiles()
    },
    [openFiles, props.onLoadSkills, skills.length],
  )

  const entries = useMemo<SlashEntry[]>(() => {
    if (!slash) return []
    const query = slash.query.toLowerCase()
    const skillHits = skills
      .filter(
        (skill) =>
          !query ||
          skill.name.toLowerCase().includes(query) ||
          (skill.description ?? '').toLowerCase().includes(query),
      )
      .slice(0, 8)
      .map((skill): SlashEntry => ({ kind: 'skill', skill }))
    const fileHits = slashFiles
      .filter((file) => !query || file.name.toLowerCase().includes(query))
      .slice(0, 6)
      .map((file): SlashEntry => ({ kind: 'file', file }))
    return [...skillHits, ...fileHits, { kind: 'pick' }]
  }, [slash, skills, slashFiles])

  const closeSlash = useCallback((): void => {
    setSlash(null)
  }, [])

  const pickSlash = useCallback(
    async (entry: SlashEntry): Promise<void> => {
      if (!slash) return
      const caret = textareaRef.current?.selectionStart ?? text.length
      setText((current) => current.slice(0, slash.start) + current.slice(caret))
      setSlash(null)
      if (entry.kind === 'pick') {
        await addAttachments()
        return
      }
      const attachment: Attachment =
        entry.kind === 'skill'
          ? {
              path: entry.skill.path,
              name: entry.skill.name,
              mimeType: 'text/markdown',
              kind: 'skill',
            }
          : { path: entry.file.path, name: entry.file.name, mimeType: mimeOf(entry.file.path) }
      setAttachments((current) =>
        current.some((item) => item.path === attachment.path) ? current : [...current, attachment],
      )
      textareaRef.current?.focus()
    },
    [addAttachments, slash, text.length],
  )

  const handleSlashKey = (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!slash) return false
    if (event.key === 'Escape') {
      event.preventDefault()
      closeSlash()
      return true
    }
    if (entries.length === 0) return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setSlash((current) =>
        current ? { ...current, index: (current.index + delta + entries.length) % entries.length } : current,
      )
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      void pickSlash(entries[Math.min(slash.index, entries.length - 1)]!)
      return true
    }
    return false
  }

  const empty = messages.length === 0
  return (
    <div className={`chat${empty ? ' chat-empty' : ''}`}>
      {empty ? null : (
        <div className="messages">
          {messages.map((message) =>
            message.role === 'user' ? (
              <UserMessage key={message.id} message={message} onContextMenu={props.onMessageContextMenu} />
            ) : message.role === 'system' ? (
              <div key={message.id} className="system-notice">
                {message.text}
              </div>
            ) : (
              <AssistantMessage key={message.id} message={message} onContextMenu={props.onMessageContextMenu} />
            ),
          )}
          <div ref={bottomRef} />
        </div>
      )}

      {approval ? (
        <div className="approval">
          <div className="approval-text">
            <strong>dsh 请求权限</strong>
            <span>{approval.toolCall?.title ?? '工具调用'}</span>
          </div>
          <div className="approval-actions">
            {approval.options.map((option) => (
              <button
                key={option.optionId}
                type="button"
                className={`button${option.kind?.startsWith('allow') ? ' button-primary' : ''}`}
                onClick={() => props.onApproval(approval.requestId, option.optionId)}
              >
                {option.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="composer">
        {props.composerTop}
        {attachments.length > 0 ? (
          <div className="attachment-list">
            {attachments.map((attachment) => (
              <span key={attachment.path} className="attachment" data-attachment title={attachment.path}>
                {attachment.kind === 'skill' ? <span className="attachment-kind">技能</span> : null}
                {attachment.name}
                <button
                  type="button"
                  className="attachment-remove"
                  onClick={() => setAttachments((current) => current.filter((item) => item.path !== attachment.path))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {slash ? (
          <div className="slash-menu" role="listbox" aria-label="技能与文件">
            {entries.map((entry, index) => {
              const active = index === slash.index
              const label =
                entry.kind === 'skill'
                  ? entry.skill.name
                  : entry.kind === 'file'
                    ? entry.file.name
                    : '选择文件…'
              const detail =
                entry.kind === 'skill'
                  ? entry.skill.description || entry.skill.dir
                  : entry.kind === 'file'
                    ? entry.file.path
                    : '从磁盘选一个文件作为附件'
              return (
                <button
                  key={`${entry.kind}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`slash-item${active ? ' is-active' : ''}`}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    void pickSlash(entry)
                  }}
                >
                  <span className={`slash-kind kind-${entry.kind}`}>
                    {entry.kind === 'skill' ? '技能' : entry.kind === 'file' ? '文件' : '附件'}
                  </span>
                  <span className="slash-name">{label}</span>
                  <span className="slash-detail">{detail}</span>
                </button>
              )
            })}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          className="composer-input"
          value={text}
          rows={3}
          placeholder={streaming ? '正在回复…可以等它回完，或写一句引导再按「插入引导」' : '输入消息，Enter 发送，Shift+Enter 换行'}
          onChange={(event) => {
            const value = event.target.value
            setText(value)
            syncSlash(value, event.target.selectionStart ?? value.length)
          }}
          onKeyDown={(event) => {
            if (handleSlashKey(event)) return
            if (event.key !== 'Enter' || event.shiftKey) return
            if (event.nativeEvent.isComposing) return
            event.preventDefault()
            if (busy) return
            void submit(streaming)
          }}
        />
        <div className="composer-foot">
          <div className="composer-left">
            <button type="button" className="attach-button" title="添加附件" onClick={() => void addAttachments()}>
              <span className="attach-icon" aria-hidden>
                ＋
              </span>
              附件
            </button>
            {props.composerControls}
            {error ? <span className="composer-error">{error}</span> : null}
          </div>
          <div className="composer-actions">
            {streaming ? (
              <>
                <button type="button" className="button" disabled={busy} onClick={() => void props.onCancel()}>
                  暂停
                </button>
                <button
                  type="button"
                  className="button button-primary"
                  disabled={busy || !text.trim()}
                  onClick={() => void submit(true)}
                >
                  插入引导
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button button-primary"
                disabled={busy || !text.trim()}
                onClick={() => void submit(false)}
              >
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
