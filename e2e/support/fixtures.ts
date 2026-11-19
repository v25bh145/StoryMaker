import { test as base, expect } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StoryMakerApp } from './driver'

export { expect }
export { StoryMakerApp, BusRequestError, folderWorkspace, repoRoot } from './driver'
export type {
  CreateWindowInput,
  LaunchOptions,
  Rect,
  SeedFolderOptions,
  WindowGroupInfo,
  WindowInfo,
  WindowQuery,
  WindowTabInfo,
  WorkspaceSnapshot,
} from './driver'

interface Fixtures {
  /** 已启动、已就绪的应用；用例结束后关掉并删掉临时 userData。 */
  sm: StoryMakerApp
  /** 用例私有的临时目录（放被读写的文件），结束后删除。 */
  tmpDir: string
}

export const test = base.extend<Fixtures>({
  tmpDir: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-e2e-files-'))
    try {
      await use(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },

  sm: async ({}, use) => {
    const sm = await StoryMakerApp.launch()
    try {
      await use(sm)
    } finally {
      await sm.dispose()
    }
  },
})
