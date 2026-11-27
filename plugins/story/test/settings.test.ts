import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const settings = require('../lib/settings.js') as {
  normalizeSettings: (raw?: unknown) => Record<string, unknown>
  mergeSettings: (current: unknown, patch: unknown) => Record<string, unknown>
  buildEnv: (value: unknown, base?: Record<string, string>) => Record<string, string>
  describe: (value: unknown) => Record<string, string>
  publicView: (value: unknown) => Record<string, unknown>
  redact: (text: string, value: unknown) => string
}

const DEEPSEEK = 'sk-deepseek-1234567890'
const GLM = 'glm-secret-abcdef'

describe('normalizeSettings', () => {
  it('裁剪空白并在类型不对时回落到默认值', () => {
    expect(
      settings.normalizeSettings({ deepseekKey: '  x  ', port: 70000, maxWorkers: 99 }),
    ).toEqual({ llm: { key: 'x', baseUrl: '', model: '' }, vlm: { key: '', baseUrl: '', model: '' }, pythonPath: '', port: 0, maxWorkers: 2 })
    expect(settings.normalizeSettings(null)).toEqual({
      llm: { key: '', baseUrl: '', model: '' },
      vlm: { key: '', baseUrl: '', model: '' },
      pythonPath: '',
      port: 0,
      maxWorkers: 2,
    })
  })

  it('merge 时空串表示清掉，不传的字段保持原值', () => {
    const base = settings.normalizeSettings({ deepseekKey: DEEPSEEK, glmKey: GLM, maxWorkers: 3 })
    const merged = settings.mergeSettings(base, { glmKey: '', maxWorkers: 4 })
    expect(merged.llm).toMatchObject({ key: DEEPSEEK })
    expect(merged.vlm).toMatchObject({ key: '' })
    expect(merged.maxWorkers).toBe(4)
  })
})

describe('密钥卫生', () => {
  it('buildEnv 只在有值时注入，并带上并发上限', () => {
    const env = settings.buildEnv({ deepseekKey: DEEPSEEK, maxWorkers: 3 }, { PATH: '/bin' })
    expect(env.DEEPSEEK_API_KEY).toBe(DEEPSEEK)
    expect(env).not.toHaveProperty('GLM_API_KEY')
    expect(env.STORYDB_MAX_WORKERS).toBe('3')
    expect(env.PATH).toBe('/bin')

    const base = { DEEPSEEK_API_KEY: 'from-env', GLM_API_KEY: 'glm-from-env' }
    expect(settings.buildEnv({}, base)).toMatchObject(base)
    expect(settings.buildEnv({ deepseekKey: DEEPSEEK }, base)).toMatchObject({ ...base, DEEPSEEK_API_KEY: DEEPSEEK })
  })

  it('describe 只给「已配置/未配置」，publicView 只给布尔', () => {
    const value = { deepseekKey: DEEPSEEK, glmKey: GLM }
    const text = settings.describe(value)
    expect(text.llm).toBe('已配置')
    expect(JSON.stringify(text)).not.toContain(DEEPSEEK)
    const view = settings.publicView(value)
    expect(view.llm).toMatchObject({ hasKey: true })
    expect(JSON.stringify(view)).not.toContain(DEEPSEEK)
    expect(JSON.stringify(view)).not.toContain(GLM)
  })

  it('redact 抹掉已知密钥，短串不动', () => {
    expect(settings.redact(`key=${DEEPSEEK}`, { deepseekKey: DEEPSEEK })).toBe('key=***')
    expect(settings.redact('abc', { deepseekKey: 'ab' })).toBe('abc')
  })
})


it('更换模型地址时不会带上旧地址的密钥', () => {
  const next = settings.mergeSettings({ deepseekKey: DEEPSEEK, glmKey: GLM }, {
    llm: { baseUrl: 'https://vendor.example/v1/', model: 'story-model' },
  })
  expect(next.llm).toEqual({ baseUrl: 'https://vendor.example/v1', model: 'story-model', key: '' })
  const env = settings.buildEnv(next, { STORYDB_LLM_API_KEY: 'env-key' })
  expect(env.STORYDB_LLM_API_KEY).toBeUndefined()
  expect(env.STORYDB_LLM_BASE_URL).toBe('https://vendor.example/v1')
  expect(env.STORYDB_VLM_API_KEY).toBe(GLM)
})
