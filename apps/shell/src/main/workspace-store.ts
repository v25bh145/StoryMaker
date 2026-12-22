import fs from 'node:fs'
import path from 'node:path'
import type { WorkspaceSnapshot } from '@storymaker/manifest'
import { parseWorkspace, serializeWorkspace } from '@storymaker/framework'

export interface WorkspaceReadResult {
  workspace: WorkspaceSnapshot | null
  warnings: string[]
}

export interface WorkspaceWriteResult {
  ok: boolean
  error?: string
}

/** `<userData>/workspace.json` 的读写；解析失败时备份原文件并以空会话启动。 */
export class WorkspaceStore {
  readonly file: string

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'workspace.json')
  }

  read(): WorkspaceReadResult {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { workspace: null, warnings: [] }
      return { workspace: null, warnings: [`读取 workspace.json 失败：${(error as Error).message}`] }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return { workspace: null, warnings: [this.#backup(`JSON 解析失败：${(error as Error).message}`)] }
    }

    const result = parseWorkspace(parsed)
    if (!result.ok || !result.workspace) {
      return { workspace: null, warnings: [this.#backup(`schema 校验失败：${result.error ?? '未知错误'}`)] }
    }
    return { workspace: result.workspace, warnings: [] }
  }

  write(snapshot: WorkspaceSnapshot): WorkspaceWriteResult {
    const check = parseWorkspace(snapshot)
    if (!check.ok || !check.workspace) return { ok: false, error: check.error ?? 'workspace 不合法' }

    const tmp = `${this.file}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(tmp, serializeWorkspace(check.workspace), 'utf8')
      fs.renameSync(tmp, this.file)
      return { ok: true }
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // 清理失败不覆盖原始错误。
      }
      return { ok: false, error: (error as Error).message }
    }
  }

  #backup(reason: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = `${this.file}.${stamp}.bak`
    try {
      fs.renameSync(this.file, target)
      return `workspace.json 无法解析（${reason}），已备份为 ${path.basename(target)}，以空会话启动。`
    } catch (error) {
      return `workspace.json 无法解析（${reason}），备份失败：${(error as Error).message}`
    }
  }
}
