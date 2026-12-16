import { sdk } from './api'

export async function pickTaskOutput(_kind: 'render', dbPath: string): Promise<string | null> {
  const directory = dbPath.replace(/[^/\\]+$/, '')
  const folders = await sdk.request<string[]>('main', 'dialog.openFolder', {
    title: '选择渲染输出目录', defaultPath: directory, single: true,
  }, { timeoutMs: 300_000 })
  return folders?.[0] || null
}
