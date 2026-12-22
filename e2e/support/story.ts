import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test as base } from './fixtures'
import { hasStoryTestPython, storyTestPython, storydbSource } from './story-runtime'

interface StoryFixtures {
  current: string
  legacy: string
  pagination: string
}

export const test = base.extend<{}, { storyDbs: StoryFixtures | null }>({
  storyDbs: [async ({}, use) => {
    if (!hasStoryTestPython) {
      await use(null)
      return
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-fixtures-'))
    try {
      const fixtures = fileURLToPath(new URL('./story-fixtures.py', import.meta.url))
      execFileSync(storyTestPython, [fixtures, dir], { cwd: storydbSource })
      await use({
        current: path.join(dir, 'story.db'),
        legacy: path.join(dir, 'story-v20.db'),
        pagination: path.join(dir, 'story-shots.db'),
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, { scope: 'worker' }],
})
