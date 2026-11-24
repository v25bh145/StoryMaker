import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { describe, expect, test } from 'vitest'

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname)
const MANIFEST = path.join(ROOT, 'resources', 'python', 'RELEASE.json')
const hasRuntime = fs.existsSync(MANIFEST)

function run(script: string, args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

describe('prepare-python 默认不联网', () => {
  test('dry-run 打印五步并在 0 退出', () => {
    const result = run('prepare-python.mjs')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('RELEASE.json')
    expect(result.stdout).toContain('ffmpeg')
  })

  test('--download 但 sha256 没固定、又没 --allow-unpinned 时立刻拒绝', () => {
    const result = run('prepare-python.mjs', ['--download'])
    expect(result.status).toBe(1)
    expect(result.stderr + result.stdout).toMatch(/sha256/)
  })

  test('不认识的参数直接报错，不静默忽略', () => {
    const result = run('prepare-python.mjs', ['--nope'])
    expect(result.status).toBe(1)
    expect(result.stderr + result.stdout).toMatch(/不认识的参数/)
  })
})

describe('verify-python 的两副面孔', () => {
  test('没有产物时默认跳过（开发机常态）', () => {
    if (hasRuntime) return // 有人跑过 prepare 就不测这条分支
    const result = run('verify-python.mjs')
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/跳过/)
  })

  test('--strict 时没有产物就算失败', () => {
    if (hasRuntime) return
    const result = run('verify-python.mjs', ['--strict'])
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toMatch(/prepare:python/)
  })
})

describe('打包配置', () => {
  const config = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8')

  test('python 运行时进 extraResources，afterSign 指到真脚本', () => {
    expect(config).toMatch(/from: resources\/python/)
    expect(config).toMatch(/afterSign: scripts\/sign-macos\.mjs/)
    expect(fs.existsSync(path.join(ROOT, 'scripts', 'sign-macos.mjs'))).toBe(true)
  })

  test('entitlements 文件存在且含网络权限', () => {
    const plist = fs.readFileSync(path.join(ROOT, 'build', 'entitlements.mac.plist'), 'utf8')
    expect(plist).toContain('com.apple.security.network.server')
    expect(plist).toContain('com.apple.security.cs.allow-jit')
  })

  test('package.json 挂了三个入口，verify 带 verify:python', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(pkg.scripts['prepare:python']).toContain('prepare-python.mjs')
    expect(pkg.scripts['verify:python']).toContain('verify-python.mjs')
    expect(pkg.scripts.dist).toContain('dist.mjs')
    expect(pkg.scripts.verify).toContain('verify:python')
  })

  test('dist 在缺 RELEASE.json 时给出可操作的提示', () => {
    if (hasRuntime) return
    const result = run('dist.mjs')
    expect(result.status).toBe(1)
    expect(result.stdout).toMatch(/prepare:python/)
  })
})

describe('三处文档与 ADR-0016 一致', () => {
  test('不再把签名写成 v1 非目标，都提到 M6', () => {
    const spec = fs.readFileSync(path.join(ROOT, 'docs', 'specs', 'SPEC.md'), 'utf8')
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const adr5 = fs.readFileSync(path.join(ROOT, 'docs', 'adr', '0005-runtime-plugins-trust-on-install.md'), 'utf8')
    const adr16 = fs.readFileSync(path.join(ROOT, 'docs', 'adr', '0016-storydb-service-and-dual-entry.md'), 'utf8')
    expect(spec).not.toContain('签名校验、自动更新')
    expect(spec).toMatch(/M6 交付/)
    expect(readme).not.toMatch(/插件沙箱、代码签名/)
    expect(readme).toMatch(/M6 交付/)
    expect(adr5).not.toMatch(/也不做代码签名/)
    expect(adr5).toMatch(/M6 交付/)
    expect(adr16).toMatch(/notarize/)
  })
})
