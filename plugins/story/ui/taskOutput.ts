import { sdk } from './api'

export async function pickTaskOutput(kind: 'render' | 'template', dbPath: string): Promise<string | null> {
  const directory = dbPath.replace(/[^/\\]+$/, '')
  if (kind === 'render') {
    const folders = await sdk.request<string[]>('main', 'dialog.openFolder', {
      title: '选择渲染输出目录', defaultPath: directory, single: true,
    }, { timeoutMs: 300_000 })
    return folders?.[0] || null
  }
  const defaultName = dbPath.split(/[\\/]/).at(-1)?.replace(/\.db$/i, '') + '.template.db'
  const file = await sdk.saveFile({ title: '保存故事模板', defaultPath: directory, defaultName })
  return file ? (/\.db$/i.test(file) ? file : `${file}.db`) : null
}
