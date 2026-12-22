import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const storydbSource = fileURLToPath(new URL('../../plugins/story/storydb/', import.meta.url))
const venvPython = path.join(storydbSource, '.venv', ...(process.platform === 'win32'
  ? ['Scripts', 'python.exe'] : ['bin', 'python']))

export const storyTestPython = process.env.STORYMAKER_TEST_STORY_PYTHON || venvPython
export const hasStoryTestPython = existsSync(storyTestPython)
