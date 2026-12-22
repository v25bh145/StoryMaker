'use strict'

/**
 * 插件里统一用的错误形状：`{ code, message, details }`。
 *
 * 跨总线传出去时 error 会被序列化成 `{code, message, details}`，UI 只认 code。
 */

function storyError(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** 把任意异常收敛成可序列化的形状，避免把 Error 实例丢进总线。 */
function toPayload(error) {
  if (error && typeof error === 'object') {
    return {
      code: typeof error.code === 'string' ? error.code : 'E_STORY',
      message: typeof error.message === 'string' ? error.message : String(error),
      details: error.details,
    }
  }
  return { code: 'E_STORY', message: String(error) }
}

module.exports = { storyError, toPayload }
