import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const settings = require('../lib/settings.js') as {
  normalizeSettings: (raw?: unknown) => Record<string, unknown>
  mergeSettings: (current: unknown, patch: unknown) => Record<string, unknown>
  buildEnv: (value: unknown, base?: Record<string, string>) => Record<string, string>
  jobModels: (value: unknown) => Record<string, unknown>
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
    ).toEqual({ llm: { key: 'x', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', provider: 'deepseek', reasoning: '' }, vlm: { key: '', baseUrl: '', model: '' }, pythonPath: '', port: 0, maxWorkers: 2 })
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
  it('守护进程环境仅接收并发设置，已保存的模型随作业提交', () => {
    const saved = { deepseekKey: DEEPSEEK, maxWorkers: 3 }
    expect(settings.buildEnv(saved, { PATH: '/bin' })).toEqual({ PATH: '/bin', STORYDB_MAX_WORKERS: '3' })
    expect(settings.jobModels(saved)).toMatchObject({
      llm: { apiKey: DEEPSEEK, baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
    })
    expect(settings.jobModels({})).toEqual({})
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
  expect(settings.jobModels(next)).not.toHaveProperty('llm')
  expect(settings.jobModels(next)).toMatchObject({ vlm: { apiKey: GLM } })
})

it('目录模型使用对应提供商的地址、密钥和思考强度', () => {
  const next = settings.mergeSettings({ deepseekKey: DEEPSEEK, glmKey: GLM }, {
    llm: { provider: 'openai', model: 'gpt-5.4-mini', reasoning: 'high' },
    vlm: { provider: 'glm', model: 'glm-4.6v-flash', reasoning: 'none' },
  })
  expect(next.llm).toMatchObject({ key: '' })
  const configured = settings.mergeSettings(next, { llm: { key: 'openai-key' } })
  expect(settings.jobModels(configured)).toEqual({
    llm: { baseUrl: 'https://api.openai.com/v1', apiKey: 'openai-key', model: 'gpt-5.4-mini', provider: 'openai', reasoning: 'high',
      contextTokens: 400000, maxOutputTokens: 128000 },
    vlm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: GLM, model: 'glm-4.6v-flash', provider: 'glm', reasoning: 'none',
      contextTokens: 131072, maxOutputTokens: 32768 },
  })
  expect(() => settings.mergeSettings(next, { vlm: { reasoning: 'high' } })).toThrow('所选提供商不支持')
})
