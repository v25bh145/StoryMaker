import { bridge } from '@storymaker/plugin-sdk'

export const sdk = bridge()
sdk.enableHistoryShortcuts('[data-history-edit]', '.writing')
export const PLUGIN = 'plugin:story'

export function call<T>(topic: string, payload?: unknown, timeoutMs?: number): Promise<T> {
  return sdk.request<T>(PLUGIN, topic, payload, timeoutMs ? { timeoutMs } : undefined)
}

export function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

export function codeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code: unknown }).code)
  }
  return 'E_STORY'
}

export function detailsOf(error: unknown): Record<string, unknown> | null {
  if (error && typeof error === 'object' && 'details' in error) {
    const details = (error as { details?: unknown }).details
    if (details && typeof details === 'object') return details as Record<string, unknown>
  }
  return null
}

export function hintOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const details = (error as { details?: unknown }).details
    if (details && typeof details === 'object' && typeof (details as { hint?: unknown }).hint === 'string') {
      return String((details as { hint: string }).hint)
    }
  }
  return ''
}
