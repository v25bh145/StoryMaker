import { useCallback, useEffect, useState } from 'react'
import { call, messageOf, sdk } from './api'
import type { AgentEvent, ApprovalRequest, ChatMessage, Conversation, Snapshot } from './types'

const patchMessage = (
  conversation: Conversation,
  messageId: string,
  patch: (message: ChatMessage) => ChatMessage,
): Conversation => ({
  ...conversation,
  updatedAt: Date.now(),
  messages: conversation.messages.map((message) => (message.id === messageId ? patch(message) : message)),
})

const upsertConversation = (list: Conversation[], conversation: Conversation): Conversation[] => {
  const index = list.findIndex((item) => item.id === conversation.id)
  if (index === -1) return [...list, conversation]
  const next = list.slice()
  next[index] = conversation
  return next
}

export interface AgentStateHandle {
  ready: boolean
  fatal: string | null
  data: Snapshot | null
  approvals: Record<string, ApprovalRequest>
  refresh: () => Promise<Snapshot>
  clearApproval: (conversationId: string) => void
}

/** 两个 agent 窗口共用的启动 + 事件归并逻辑。 */
export function useAgentState(): AgentStateHandle {
  const [ready, setReady] = useState(false)
  const [fatal, setFatal] = useState<string | null>(null)
  const [data, setData] = useState<Snapshot | null>(null)
  const [approvals, setApprovals] = useState<Record<string, ApprovalRequest>>({})

  const refresh = useCallback(async (): Promise<Snapshot> => {
    const next = await call<Snapshot>('agent.state.get')
    setData(next)
    return next
  }, [])

  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        await sdk.whenReady
        const snapshot = await call<Snapshot>('agent.state.get')
        if (disposed) return
        setData(snapshot)
        setReady(true)
      } catch (error) {
        if (!disposed) setFatal(messageOf(error))
      }
    })()
    return () => {
      disposed = true
    }
  }, [])

  const clearApproval = useCallback((conversationId: string) => {
    setApprovals((current) => {
      if (!current[conversationId]) return current
      const next = { ...current }
      delete next[conversationId]
      return next
    })
  }, [])

  useEffect(() => {
    if (!ready) return
    const off = sdk.onEvent('agent.event', (payload) => {
      const event = payload as AgentEvent
      if (!event || typeof event.type !== 'string') return
      setData((current) => {
        if (!current) return current
        const list = current.state.conversations
        switch (event.type) {
          case 'conversation':
            return { ...current, state: { ...current.state, conversations: upsertConversation(list, event.conversation) } }
          case 'conversation-removed':
            return {
              ...current,
              state: { ...current.state, conversations: list.filter((item) => item.id !== event.conversationId) },
            }
          case 'agents':
            return { ...current, state: { ...current.state, agents: event.agents, selectedAgentId: event.selectedAgentId } }
          case 'folders':
            return { ...current, state: { ...current.state, folders: event.folders, lastFolderPath: event.lastFolderPath } }
          case 'message':
          case 'message-start':
          case 'message-end': {
            const conversation = list.find((item) => item.id === event.conversationId)
            if (!conversation) return current
            const index = conversation.messages.findIndex((item) => item.id === event.message.id)
            const messages =
              index === -1
                ? [...conversation.messages, event.message]
                : conversation.messages.map((item) => (item.id === event.message.id ? event.message : item))
            return {
              ...current,
              state: {
                ...current.state,
                conversations: list.map((item) =>
                  item.id === conversation.id ? { ...item, messages, updatedAt: Date.now() } : item,
                ),
              },
            }
          }
          case 'message-delta': {
            const conversation = list.find((item) => item.id === event.conversationId)
            if (!conversation) return current
            return {
              ...current,
              state: {
                ...current.state,
                conversations: list.map((item) =>
                  item.id === conversation.id
                    ? patchMessage(item, event.messageId, (message) => ({ ...message, text: message.text + event.text }))
                    : item,
                ),
              },
            }
          }
          case 'thought-delta': {
            const conversation = list.find((item) => item.id === event.conversationId)
            if (!conversation) return current
            return {
              ...current,
              state: {
                ...current.state,
                conversations: list.map((item) =>
                  item.id === conversation.id
                    ? patchMessage(item, event.messageId, (message) => ({ ...message, thoughts: event.thoughts }))
                    : item,
                ),
              },
            }
          }
          case 'tool': {
            const conversation = list.find((item) => item.id === event.conversationId)
            if (!conversation) return current
            return {
              ...current,
              state: {
                ...current.state,
                conversations: list.map((item) =>
                  item.id === conversation.id
                    ? patchMessage(item, event.messageId, (message) => ({
                        ...message,
                        tools: [...message.tools.filter((tool) => tool.id !== event.tool.id), event.tool],
                      }))
                    : item,
                ),
              },
            }
          }
          case 'usage': {
            const conversation = list.find((item) => item.id === event.conversationId)
            if (!conversation) return current
            return {
              ...current,
              state: {
                ...current.state,
                conversations: list.map((item) => (item.id === conversation.id ? { ...item, usage: event.usage } : item)),
              },
            }
          }
          case 'approval': {
            setApprovals((current) => ({
              ...current,
              [event.conversationId]: {
                requestId: event.requestId,
                conversationId: event.conversationId,
                toolCall: event.toolCall,
                options: event.options,
              },
            }))
            return current
          }
          case 'active':
            return {
              ...current,
              state: { ...current.state, activeConversationId: event.conversationId },
            }
          default:
            return current
        }
      })
    })
    return off
  }, [ready])

  return { ready, fatal, data, approvals, refresh, clearApproval }
}
