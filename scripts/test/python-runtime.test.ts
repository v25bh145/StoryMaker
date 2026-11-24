import { createHash } from 'node:crypto'

import { describe, expect, test } from 'vitest'

import {
  FFMPEG_SOURCE,
  PINNED,
  RUNTIME_LAYOUT,
  buildRelease,
  codesignArgs,
  describePlan,
  isMachO,
  pinnedProblem,
  notarytoolArgs,
  selfChecks,
  sha256,
  spctlArgs,
  validateRelease,
  verifyCodesignArgs,
} from '../lib/python-runtime.mjs'

const macho64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
const macho32 = Buffer.from([0xce, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
const universal = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2])

function file(path, size = 10): { path: string; sha256: string; size: number } {
  return { path, sha256: 'a'.repeat(64), size }
}

describe('Mach-O 探测', () => {
  test('64/32 位与 universal 都认', () => {
    expect(isMachO(macho64)).toBe(true)
    expect(isMachO(macho32)).toBe(true)
    expect(isMachO(universal)).toBe(true)
  })

  test('短缓冲与普通文本不算', () => {
    expect(isMachO(Buffer.from([0xcf, 0xfa]))).toBe(false)
    expect(isMachO(Buffer.from('#!/bin/sh\n'))).toBe(false)
  })
})

describe('未固定 sha256 的处置', () => {
  const pinned = { sha256: '' } as { sha256: string }
  test('默认拒绝，并指向要改的文件', () => {
    expect(pinnedProblem(pinned, 'python')).toMatch(/sha256/)
    expect(pinnedProblem(pinned, 'python')).toMatch(/python-runtime\.mjs/)
  })

  test('--allow-unpinned 放行；已固定时永远放行', () => {
    expect(pinnedProblem(pinned, 'python', { allowUnpinned: true })).toBeNull()
    expect(pinnedProblem({ sha256: 'a'.repeat(64) }, 'python')).toBeNull()
  })
})

describe('sha256', () => {
  test('与 node:crypto 一致', () => {
    const buffer = Buffer.from('storydb\n')
    expect(sha256(buffer)).toBe(createHash('sha256').update(buffer).digest('hex'))
  })
})

describe('签名与公证参数', () => {
  test('默认开 hardened runtime、带 timestamp', () => {
    expect(codesignArgs('/x/python3')).toEqual([
      '--force',
      '--timestamp',
      '--sign',
      '-',
      '--options',
      'runtime',
      '/x/python3',
    ])
  })

  test('指定证书与 entitlements', () => {
    const args = codesignArgs('/x/ffmpeg', { identity: 'Developer ID Application: X', entitlements: '/x/e.plist' })
    expect(args).toContain('Developer ID Application: X')
    expect(args).toContain('--entitlements')
    expect(args[args.indexOf('--entitlements') + 1]).toBe('/x/e.plist')
    expect(args.at(-1)).toBe('/x/ffmpeg')
  })

  test('可以关掉 hardened runtime', () => {
    expect(codesignArgs('/x/a', { hardenedRuntime: false })).not.toContain('runtime')
  })

  test('校验与 spctl 用不同的子命令', () => {
    expect(verifyCodesignArgs('/x/a', { deep: true })).toContain('--deep')
    expect(spctlArgs('/x/StoryMaker.app')).toEqual(['-a', '-vv', '--type', 'execute', '/x/StoryMaker.app'])
  })

  test('notarytool 用 --wait 且输出 json', () => {
    const args = notarytoolArgs({ appleId: 'a@b', teamId: 'T', password: 'p', file: '/x/a.zip' })
    expect(args[0]).toBe('notarytool')
    expect(args).toContain('--wait')
    expect(args).toContain('--output-format')
  })
})

describe('RELEASE.json', () => {
  const good = buildRelease({
    pythonVersion: '3.13.3',
    components: { ffmpeg: '7.1', ffprobe: '7.1', storydb: '0.3.0' },
    files: [file('bin/python3', 20), file('bin/ffmpeg')],
    generatedAt: '2026-11-24T00:00:00.000Z',
  })

  test('生成时按 path 排序，校验通过', () => {
    expect(good.schema).toBe(1)
    expect(good.files.map((entry) => entry.path)).toEqual(['bin/ffmpeg', 'bin/python3'])
    expect(validateRelease(good)).toEqual({ ok: true, errors: [] })
  })

  test('缺组件、空文件列表、重复路径、坏哈希、坏大小都能报出来', () => {
    const bad = {
      schema: 2,
      generatedAt: 'not-a-time',
      python: {},
      components: { ffmpeg: '' },
      files: [
        { path: 'a', sha256: 'zz', size: 0 },
        { path: 'a', sha256: 'a'.repeat(64), size: 1 },
      ],
    }
    const result = validateRelease(bad) as { ok: boolean; errors: string[] }
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/schema/)
    expect(result.errors.join('\n')).toMatch(/generatedAt/)
    expect(result.errors.join('\n')).toMatch(/python\.version/)
    expect(result.errors.join('\n')).toMatch(/ffmpeg/)
    expect(result.errors.join('\n')).toMatch(/sha256/)
    expect(result.errors.join('\n')).toMatch(/size/)
    expect(result.errors.join('\n')).toMatch(/重复/)
  })

  test('ffprobe 允许缺席（OpenCV 兜底），ffmpeg 仍然必填', () => {
    const noProbe = { ...good, components: { ffmpeg: '7.1' } }
    expect(validateRelease(noProbe)).toEqual({ ok: true, errors: [] })
    const noFfmpeg = { ...good, components: { ffprobe: '7.1' } }
    expect(validateRelease(noFfmpeg).ok).toBe(false)
    expect(validateRelease({ ...good, components: { ffmpeg: '7.1', ffprobe: 5 } }).ok).toBe(false)
  })

  test('不是对象也能兜住', () => {
    expect(validateRelease(null).ok).toBe(false)
  })
})

describe('清单与自检', () => {
  test('dry-run 计划覆盖五步，且提到 RELEASE.json', () => {
    const plan = describePlan()
    expect(plan).toHaveLength(5)
    expect(plan.join('\n')).toContain('RELEASE.json')
    expect(plan.join('\n')).toContain('python 3.13.3')
  })

  test('自检包含 import、ffmpeg、ffprobe 与 selftest，且只有 ffprobe 是可选的', () => {
    const checks = selfChecks('/x/python3')
    expect(checks.map((check) => check.name)).toEqual([
      'import storydb, mcp',
      'ffmpeg -version',
      'ffprobe -version',
      'python -m storydb.serve --selftest',
    ])
    expect(checks.filter((check) => check.optional).map((check) => check.name)).toEqual(['ffprobe -version'])
  })

  test('运行时布局与清单文件名一致', () => {
    expect(RUNTIME_LAYOUT.manifest).toBe('RELEASE.json')
    expect(RUNTIME_LAYOUT.python).toBe('bin/python3')
    expect(PINNED.python.archiveRoot).toBe('python')
    expect(PINNED.python.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(FFMPEG_SOURCE.module).toBe('imageio_ffmpeg')
    expect(FFMPEG_SOURCE.target).toBe('bin/ffmpeg')
  })
})
