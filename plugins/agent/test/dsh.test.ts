import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { detectDsh, splitCommandLine } = require('../lib/dsh.js') as {
  detectDsh: (options?: Record<string, unknown>) => {
    ok: boolean
    source?: string
    command?: string
    args?: string[]
    env?: Record<string, string>
    tried?: string[]
  }
  splitCommandLine: (input: string) => string[]
}

const baseDeps = {
  env: {} as Record<string, string>,
  platform: 'linux',
  homedir: '/Users/me',
  existsSync: () => false,
  accessSync: () => {
    throw new Error('not executable')
  },
}

describe('splitCommandLine', () => {
  it('按空白切分并保留引号里的空格', () => {
    expect(splitCommandLine('/usr/local/bin/dsh --profile acp')).toEqual([
      '/usr/local/bin/dsh',
      '--profile',
      'acp',
    ])
    expect(splitCommandLine('"/Applications/A B/bin" \'/opt/c d/run\'')).toEqual([
      '/Applications/A B/bin',
      '/opt/c d/run',
    ])
  })

  it('空串返回空数组', () => {
    expect(splitCommandLine('   ')).toEqual([])
  })
})

describe('detectDsh', () => {
  it('优先使用 STORYMAKER_AGENT_DSH，并追加 --profile acp', () => {
    const result = detectDsh({ ...baseDeps, env: { STORYMAKER_AGENT_DSH: '/opt/dsh --debug' } })
    expect(result.ok).toBe(true)
    expect(result.source).toBe('env')
    expect(result.command).toBe('/opt/dsh')
    expect(result.args).toEqual(['--debug', '--profile', 'acp'])
  })

  it('其次使用代理配置里的命令', () => {
    const result = detectDsh({ ...baseDeps, configured: '"/opt/my dsh" --verbose' })
    expect(result.source).toBe('config')
    expect(result.command).toBe('/opt/my dsh')
    expect(result.args).toEqual(['--verbose', '--profile', 'acp'])
  })

  it('从 PATH 里找到 dsh', () => {
    const result = detectDsh({
      ...baseDeps,
      env: { PATH: '/usr/local/bin:/usr/bin' },
      accessSync: (target: string) => {
        if (target === '/usr/local/bin/dsh') return
        throw new Error('nope')
      },
    })
    expect(result.source).toBe('path')
    expect(result.command).toBe('/usr/local/bin/dsh')
    expect(result.args).toEqual(['--profile', 'acp'])
  })

  it('macOS 上回退到 DeepSeek Harness.app 内置运行时', () => {
    const result = detectDsh({
      ...baseDeps,
      platform: 'darwin',
      homedir: '/Users/me',
      existsSync: (target: string) =>
        target === '/Applications/DeepSeek Harness.app' ||
        target === '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' ||
        target ===
          '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    })
    expect(result.source).toBe('app')
    expect(result.command).toBe('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness')
    expect(result.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(result.args?.[0]).toContain('app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
    expect(result.args?.slice(-2)).toEqual(['--profile', 'acp'])
  })

  it('都找不到时给出 tried 列表', () => {
    const result = detectDsh({ ...baseDeps, platform: 'darwin' })
    expect(result.ok).toBe(false)
    expect(result.tried).toContain('PATH 上的 dsh')
    expect(result.tried).toContain('/Applications/DeepSeek Harness.app 内置运行时')
  })
})
