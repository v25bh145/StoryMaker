import fs from 'node:fs'
import path from 'node:path'
import { BusRequestError, expect, test } from '../support/fixtures'

interface FolderEntry {
  name: string
  path: string
  kind: 'directory' | 'file' | 'broken' | 'other'
  size?: number
  mtimeMs?: number
  text?: boolean
}

test.describe('folder 插件', () => {
  test('folder.readDir 经插件端点返回目录项（目录在前、跳过隐藏项、标记文本文件）', async ({ sm, tmpDir }) => {
    fs.mkdirSync(path.join(tmpDir, 'zeta'))
    fs.writeFileSync(path.join(tmpDir, 'alpha.txt'), 'a')
    fs.writeFileSync(path.join(tmpDir, '.hidden'), 'nope')

    const entries = await sm.request<FolderEntry[]>('plugin:folder', 'folder.readDir', { path: tmpDir })
    expect(entries.map((entry) => entry.name)).toEqual(['zeta', 'alpha.txt'])

    const [directory, file] = entries
    expect(directory.kind).toBe('directory')
    expect(file.kind).toBe('file')
    expect(file.size).toBe(1)
    expect(file.text).toBe(true)
    expect(file.path).toBe(path.join(tmpDir, 'alpha.txt'))
  })

  test('插件的错误码原样穿过插件桥回到渲染层', async ({ sm }) => {
    const error = await sm.request('plugin:folder', 'folder.readDir', {}).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(BusRequestError)
    expect((error as BusRequestError).code).toBe('E_INVALID')
  })
})
