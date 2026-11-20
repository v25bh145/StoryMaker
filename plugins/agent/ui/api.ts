import { bridge } from '@storymaker/plugin-sdk'

export const sdk = bridge()
export const PLUGIN = 'plugin:agent'

export function call<T>(topic: string, payload?: unknown): Promise<T> {
  return sdk.request<T>(PLUGIN, topic, payload)
}

export function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}
