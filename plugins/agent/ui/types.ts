export type Permission = 'read-only' | 'workspace-write' | 'danger-full-access'

export const PERMISSION_LABEL: Record<Permission, string> = {
  'read-only': '只读',
  'workspace-write': '工作区写入',
  'danger-full-access': '完全访问',
}

export const PERMISSION_HINT: Record<Permission, string> = {
  'read-only': '只能读文件，不能改',
  'workspace-write': '能改工作区里的文件（对话开始后锁定）',
  'danger-full-access': '能执行任意命令、改任意位置（对话开始后锁定）',
}

export interface AgentConfig {
  id: string
  name: string
  command: string
  permission: Permission
  model: string
  effort: string
  options?: ConfigOption[]
  defaults?: { model?: string; effort?: string; permission?: Permission }
  createdAt: number
  updatedAt: number
}

export interface FolderEntry {
  path: string
  name: string
  addedAt: number
}

export interface Usage {
  used: number
  size: number
}

export interface ToolCall {
  id: string
  title: string
  kind: string
  status: string
  input: unknown
  output: string
}

export interface Thought {
  id: string
  text: string
  at: number
}

export type MessageStatus = 'streaming' | 'done' | 'cancelled' | 'error'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  thoughts: Thought[]
  tools: ToolCall[]
  usageAtEnd: Usage | null
  status: MessageStatus
  error?: string
  createdAt: number
  finishedAt?: number
}

export interface Conversation {
  id: string
  agentId: string
  folderPath: string
  title: string
  customTitle: string | null
  permission: Permission
  model: string
  effort: string
  sessionId: string | null
  pinned: boolean
  createdAt: number
  updatedAt: number
  usage: Usage | null
  messages: ChatMessage[]
}

export interface AgentStateShape {
  version: number
  selectedAgentId: string | null
  activeConversationId: string | null
  lastFolderPath: string | null
  folders: FolderEntry[]
  agents: AgentConfig[]
  conversations: Conversation[]
}

export interface Detection {
  ok: boolean
  source?: string
  detail?: string
  error?: string
  tried?: string[]
}

export interface Snapshot {
  state: AgentStateShape
  detection: Detection
}

export interface ConfigOptionValue {
  value: string
  name: string
  description?: string
}

export interface ConfigOption {
  id: string
  name: string
  currentValue: string
  description?: string
  options: ConfigOptionValue[]
}

export interface ConfigResult {
  conversationId: string
  configOptions: ConfigOption[]
  modelLabel: string
}

export interface ApprovalOption {
  optionId: string
  name: string
  kind: string
}

export interface ApprovalRequest {
  requestId: string
  conversationId: string
  toolCall: { title?: string; kind?: string; rawInput?: unknown } | null
  options: ApprovalOption[]
}

export interface Draft {
  agentId: string
  folderPath: string | null
  model: string
  effort: string
  permission: Permission
}

export interface ActiveState {
  conversationId: string | null
  draft: Draft | null
}

export type AgentEvent =
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'conversation-removed'; conversationId: string }
  | { type: 'agents'; agents: AgentConfig[]; selectedAgentId: string | null }
  | { type: 'folders'; folders: FolderEntry[]; lastFolderPath: string | null }
  | { type: 'message'; conversationId: string; message: ChatMessage }
  | { type: 'message-start'; conversationId: string; message: ChatMessage }
  | { type: 'message-delta'; conversationId: string; messageId: string; text: string }
  | { type: 'thought-delta'; conversationId: string; messageId: string; thoughts: Thought[] }
  | { type: 'tool'; conversationId: string; messageId: string; tool: ToolCall }
  | { type: 'message-end'; conversationId: string; message: ChatMessage }
  | { type: 'usage'; conversationId: string; usage: Usage }
  | { type: 'approval'; requestId: string; conversationId: string; toolCall: ApprovalRequest['toolCall']; options: ApprovalOption[] }
  | { type: 'active'; conversationId: string | null; draft: Draft | null }

export interface Attachment {
  path: string
  name: string
  mimeType?: string
  /** 技能附件的芯片显示成「技能：…」，发给 dsh 时仍是文件引用。 */
  kind?: 'skill'
}

export interface SkillItem {
  id: string
  name: string
  description?: string
  path: string
  dir: string
  source: 'dsh' | 'profile' | 'workspace'
}

export interface FileItem {
  name: string
  path: string
}

export function formatTime(ts: number): string {
  const date = new Date(ts)
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

export function formatRelative(ts: number): string {
  const delta = Date.now() - ts
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

/** 模型值是 JSON 数组字符串，取最后一段当显示名。 */
export function modelLabel(value: string): string {
  if (!value) return ''
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length > 0) return String(parsed[parsed.length - 1])
  } catch {
    // 不是 JSON 就用原值。
  }
  return value
}

export function formatTokens(usage: Usage | null): string {
  if (!usage || !usage.used) return ''
  const used = usage.used >= 1000 ? `${(usage.used / 1000).toFixed(1)}k` : String(usage.used)
  const size = usage.size ? `${(usage.size / 1000).toFixed(0)}k` : ''
  return size ? `${used} / ${size}` : used
}
