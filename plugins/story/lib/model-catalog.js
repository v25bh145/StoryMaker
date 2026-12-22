'use strict'

const LEGACY_PROVIDER = { llm: 'deepseek', vlm: 'glm' }
const think = (...efforts) => ['', ...efforts]
// Values are the context window and maximum output from the providers' model documentation.
const limits = {
  // https://api-docs.deepseek.com/api/list-models/
  'deepseek-flash': [1048576, 393216],
  'deepseek-v4-pro': [1048576, 393216],
  // https://developers.openai.com/api/docs/models/gpt-5.4-mini
  'gpt-5.4-mini': [400000, 128000],
  // https://docs.bigmodel.cn/cn/guide/start/concept-param
  'glm-4.6v': [131072, 32768],
  'glm-4.6v-flash': [131072, 32768],
  // https://help.aliyun.com/zh/model-studio/text-generation-model/
  'qwen3.8-max': [1000000, 131072],
  'qwen-plus': [1000000, 32768],
  'qwen3-vl-plus': [262144, 32768],
}

function modelLimits(id) {
  const name = id.split('/').at(-1).toLowerCase()
  const known = Object.hasOwn(limits, name) ? limits[name] : null
  return known ? { contextTokens: known[0], maxOutputTokens: known[1] } : {}
}

const model = (id, thinking = []) => ({ id, thinking, ...modelLimits(id) })
const catalog = {
  deepseek: {
    label: 'DeepSeek', baseUrl: 'https://api.deepseek.com',
    llm: [model('deepseek-flash', think('none', 'low', 'high', 'max')), model('deepseek-v4-pro', think('none', 'low', 'high', 'max'))],
    vlm: [model('deepseek-flash', think('none', 'low', 'high', 'max'))],
  },
  openai: {
    label: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    llm: [model('gpt-5.4-mini', think('none', 'low', 'medium', 'high', 'xhigh'))],
    vlm: [model('gpt-5.4-mini', think('none', 'low', 'medium', 'high', 'xhigh'))],
  },
  glm: {
    label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    vlm: [model('glm-4.6v-flash', think('none', 'enabled')), model('glm-4.6v', think('none', 'enabled'))],
  },
  qwen: {
    label: '阿里云百炼（中国内地）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    llm: [model('qwen3.8-max', think('none', 'low', 'medium', 'xhigh')), model('qwen-plus', think('none', 'enabled'))],
    vlm: [model('qwen3-vl-plus', think('none', 'enabled'))],
  },
}

function providerChoices() {
  return Object.fromEntries(['llm', 'vlm'].map((kind) => [kind,
    Object.entries(catalog).filter(([, entry]) => entry[kind]).map(([id, entry]) => ({
      id, label: entry.label, models: entry[kind],
    })),
  ]))
}

module.exports = { catalog, modelLimits, providerChoices, LEGACY_PROVIDER }
