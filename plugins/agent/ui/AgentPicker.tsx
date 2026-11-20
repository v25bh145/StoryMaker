import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { Modal } from './dialogs'
import { messageOf } from './api'
import {
  PERMISSION_HINT,
  PERMISSION_LABEL,
  type AgentConfig,
  type Detection,
  type Permission,
} from './types'

interface Draft {
  name: string
  command: string
  permission: Permission
}

const emptyDraft = (): Draft => ({
  name: 'dsh',
  command: '',
  permission: 'workspace-write',
})

const draftOf = (agent: AgentConfig): Draft => ({
  name: agent.name,
  command: agent.command,
  permission: agent.permission,
})

export function AgentPicker(props: {
  agents: AgentConfig[]
  selectedId: string | null
  detection: Detection
  firstRun: boolean
  initialMode: 'select' | 'create' | 'edit'
  editAgentId: string | null
  onSelect: (id: string) => Promise<void>
  onCreate: (draft: Draft) => Promise<void>
  onUpdate: (id: string, draft: Draft) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onClose: () => void
}): ReactElement {
  const { agents, selectedId, detection, firstRun } = props
  const editing = props.editAgentId ? agents.find((agent) => agent.id === props.editAgentId) ?? null : null
  const [mode, setMode] = useState<'select' | 'form'>(() =>
    props.initialMode === 'create' || props.initialMode === 'edit' || agents.length === 0 ? 'form' : 'select',
  )
  const [editingId, setEditingId] = useState<string | null>(editing?.id ?? null)
  const [draft, setDraft] = useState<Draft>(() => (editing ? draftOf(editing) : emptyDraft()))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (agents.length === 0 && mode === 'select') setMode('form')
  }, [agents.length, mode])

  const detectionText = useMemo(() => {
    if (detection.ok) return detection.detail ? `已就绪：${detection.detail}` : '已就绪'
    const tried = detection.tried?.length ? `（试过：${detection.tried.join('、')}）` : ''
    return `未找到 dsh：${detection.error ?? '未知原因'}${tried}`
  }, [detection])

  const startCreate = (): void => {
    setEditingId(null)
    setDraft(emptyDraft())
    setMode('form')
    setError('')
  }

  const startEdit = (agent: AgentConfig): void => {
    setEditingId(agent.id)
    setDraft(draftOf(agent))
    setMode('form')
    setError('')
  }

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await task()
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  const save = (): void => {
    void run(async () => {
      const trimmed = { ...draft, name: draft.name.trim() || 'dsh', command: draft.command.trim() }
      if (editingId) await props.onUpdate(editingId, trimmed)
      else await props.onCreate(trimmed)
      if (firstRun) return
      setMode('select')
    })
  }

  const use = (): void => {
    if (!selectedId) return
    void run(() => props.onSelect(selectedId))
  }

  const remove = (id: string): void => {
    void run(async () => {
      await props.onDelete(id)
      setMode(agents.length > 1 ? 'select' : 'form')
      if (agents.length <= 1) setDraft(emptyDraft())
    })
  }

  return (
    <Modal
      title={firstRun ? '选择代理agent' : '代理'}
      wide
      onClose={firstRun ? undefined : props.onClose}
      footer={
        mode === 'form' ? (
          <>
            {editingId ? (
              <button
                type="button"
                className="button button-danger"
                disabled={busy}
                onClick={() => void remove(editingId)}
              >
                删除
              </button>
            ) : null}
            <span className="spacer" />
            {!firstRun ? (
              <button type="button" className="button" onClick={() => setMode('select')} disabled={busy}>
                返回
              </button>
            ) : null}
            <button type="button" className="button button-primary" onClick={save} disabled={busy}>
              {editingId ? '保存' : '创建并使用'}
            </button>
          </>
        ) : (
          <>
            <span className="spacer" />
            <button type="button" className="button" onClick={props.onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="button button-primary" onClick={use} disabled={busy || !selectedId}>
              使用
            </button>
          </>
        )
      }
    >
      <p className={`detect-line${detection.ok ? '' : ' detect-line-bad'}`}>{detectionText}</p>

      {mode === 'select' ? (
        <div className="agent-list">
          {agents.map((agent) => (
            <button
              key={agent.id}
              type="button"
              className={`agent-row${agent.id === selectedId ? ' is-selected' : ''}`}
              onClick={() => void run(() => props.onSelect(agent.id))}
              onDoubleClick={() => void props.onSelect(agent.id)}
            >
              <span className="agent-dot" aria-hidden />
              <span className="agent-main">
                <span className="agent-name">{agent.name}</span>
                <span className="agent-sub">
                  {agent.command || '自动检测 dsh'} · {PERMISSION_LABEL[agent.permission]}
                </span>
              </span>
              <span
                className="agent-edit"
                role="button"
                tabIndex={0}
                onClick={(event) => {
                  event.stopPropagation()
                  startEdit(agent)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') startEdit(agent)
                }}
              >
                编辑
              </span>
            </button>
          ))}
          <button type="button" className="button button-ghost" onClick={startCreate} disabled={busy}>
            ＋ 新增代理
          </button>
        </div>
      ) : (
        <div className="agent-form">
          <label className="field">
            <span>名称</span>
            <input
              value={draft.name}
              placeholder="例如：本机 dsh"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <label className="field">
            <span>命令（可选）</span>
            <input
              value={draft.command}
              placeholder="留空自动检测：PATH 上的 dsh，或 DeepSeek Harness.app 内置运行时"
              onChange={(event) => setDraft({ ...draft, command: event.target.value })}
            />
            <small>需要自己带 --profile acp 之外的参数时也写在这里，会自动补 --profile acp。</small>
          </label>
          <label className="field">
            <span>默认权限</span>
            <select
              value={draft.permission}
              onChange={(event) => setDraft({ ...draft, permission: event.target.value as Permission })}
            >
              {(['read-only', 'workspace-write', 'danger-full-access'] as const).map((permission) => (
                <option key={permission} value={permission}>
                  {PERMISSION_LABEL[permission]} — {PERMISSION_HINT[permission]}
                </option>
              ))}
            </select>
            <small>对话里的权限以对话为准，这里只是新对话的初始值。</small>
          </label>
        </div>
      )}

      {error ? <p className="form-error">{error}</p> : null}
      {!detection.ok ? (
        <p className="hint">
          安装 DeepSeek Harness 桌面端即可自动使用内置运行时；也可以在命令里写死路径。
        </p>
      ) : null}
    </Modal>
  )
}
