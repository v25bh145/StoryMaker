'use strict'

const LEGACY_PROVIDER = { llm: 'deepseek', vlm: 'glm' }
const think = (...efforts) => ['', ...efforts]
const model = (id, thinking = []) => ({ id, thinking })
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

module.exports = { catalog, providerChoices, LEGACY_PROVIDER }
