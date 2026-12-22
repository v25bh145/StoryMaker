import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { resolvePython, parseVersion, splitCommandLine, HINT } = require('../lib/python.js') as {
  resolvePython: (options?: Record<string, unknown>) => {
    ok: boolean
    command: string
    args: string[]
    version: string
    source: string
    tried: string[]
  }
  parseVersion: (text: string) => [number, number, number] | null
  splitCommandLine: (input: string) => string[]
  HINT: string
}

const RESOURCES = '/Applications/StoryMaker.app/Contents/Resources'
const BUNDLED = `${RESOURCES}/python/bin/python3`

function world(overrides: Record<string, unknown> = {}) {
  const files = new Set<string>([BUNDLED])
  return {
    files,
    options: {
      env: {} as Record<string, string>,
      platform: 'darwin',
      existsSync: (target: string) => files.has(target),
      accessSync: () => undefined,
      probeVersion: () => '3.12.4',
      resourcesPath: RESOURCES,
      ...overrides,
    },
  }
}

describe('parseVersion / splitCommandLine', () => {
  it('解析常见版本串', () => {
    expect(parseVersion('3.13.3')).toEqual([3, 13, 3])
    expect(parseVersion('Python 3.11.9')).toEqual([3, 11, 9])
    expect(parseVersion('nope')).toBeNull()
  })

  it('保留引号里的空格', () => {
    expect(splitCommandLine('"/opt/my venv/bin/python" -u')).toEqual(['/opt/my venv/bin/python', '-u'])
  })
})

describe('resolvePython', () => {
  it('STORYMAKER_STORY_PYTHON 优先于内置运行时', () => {
    const { files, options } = world()
    files.add('/Users/me/storyDB/.venv/bin/python')
    const result = resolvePython({
      ...options,
      env: { STORYMAKER_STORY_PYTHON: '/Users/me/storyDB/.venv/bin/python -u' },
      probeVersion: () => '3.13.3',
    })
    expect(result.source).toBe('env')
    expect(result.command).toBe('/Users/me/storyDB/.venv/bin/python')
    expect(result.args).toEqual(['-u'])
    expect(result.version).toBe('3.13.3')
  })

  it('env 指向不存在的路径时退到内置运行时', () => {
    const { options } = world()
    const result = resolvePython({
      ...options,
      env: { STORYMAKER_STORY_PYTHON: '/nope/python' },
    })
    expect(result.source).toBe('bundled')
    expect(result.command).toBe(BUNDLED)
    expect(result.args).toEqual(['-B'])
    expect(result.tried).toEqual(['/nope/python', BUNDLED])
  })

  it('接受带空格的 Windows 虚拟环境绝对路径', () => {
    const { files, options } = world()
    const command = String.raw`C:\Story Maker\plugins\story\storydb\.venv\Scripts\python.exe`
    files.add(command)
    const result = resolvePython({ ...options, platform: 'win32', env: { STORYMAKER_STORY_PYTHON: command } })
    expect(result.command).toBe(command)
    expect(result.args).toEqual([])
  })

  it('多个资源根按顺序试：打包目录没有就退到开发态的 resources', () => {
    const devResources = '/Users/me/storyMaker/resources'
    const devBundled = `${devResources}/python/bin/python3`
    const files = new Set<string>([devBundled])
    const result = resolvePython({
      env: {},
      platform: 'darwin',
      existsSync: (target: string) => files.has(target),
      accessSync: () => undefined,
      probeVersion: () => '3.13.3',
      resourcesPaths: [RESOURCES, devResources],
    })
    expect(result.source).toBe('bundled')
    expect(result.command).toBe(devBundled)
    expect(result.tried).toEqual([BUNDLED, devBundled])
  })

  it('Windows 内置 Python 使用 UTF-8 管道输出', () => {
    const bundled = path.join(RESOURCES, 'python', 'bin', 'python.exe')
    const { options } = world({ platform: 'win32', existsSync: (target: string) => target === bundled })
    expect(resolvePython(options)).toMatchObject({ command: bundled, args: ['-B', '-X', 'utf8'] })
  })

  it('两处都没有 → E_STORY_PYTHON_NOT_FOUND，并带上提示与尝试过的路径', () => {
    const { files, options } = world()
    files.clear()
    let caught: { code?: string; message?: string; details?: { hint?: string; tried?: string[] } } = {}
    try {
      resolvePython(options)
    } catch (error) {
      caught = error as typeof caught
    }
    expect(caught.code).toBe('E_STORY_PYTHON_NOT_FOUND')
    expect(caught.details?.hint).toBe(HINT)
    expect(caught.details?.tried).toContain(BUNDLED)
  })

  it('版本太旧单独报错', () => {
    const { options } = world()
    let caught: { code?: string; details?: { version?: string } } = {}
    try {
      resolvePython({ ...options, probeVersion: () => '3.9.18' })
    } catch (error) {
      caught = error as typeof caught
    }
    expect(caught.code).toBe('E_STORY_PYTHON_TOO_OLD')
    expect(caught.details?.version).toBe('3.9.18')
  })

  it('不可执行的候选会被跳过', () => {
    const { options } = world({
      accessSync: () => {
        throw new Error('EACCES')
      },
    })
    expect(() => resolvePython(options)).toThrowError(/没有找到可用的 Python/)
  })

  it('checkStorydb 打开时会验证 import storydb', () => {
    const { options } = world()
    expect(() =>
      resolvePython({
        ...options,
        checkStorydb: true,
        verifyStorydb: () => {
          throw Object.assign(new Error('boom'), { stderr: 'ModuleNotFoundError: No module named storydb' })
        },
      }),
    ).toThrowError(/import 不到 storydb/)

    const ok = resolvePython({ ...options, checkStorydb: true, verifyStorydb: () => undefined })
    expect(ok.ok).toBe(true)
  })
})
