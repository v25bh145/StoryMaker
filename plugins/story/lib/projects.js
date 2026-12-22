'use strict'

/**
 * 项目（一个 .db 一个项目）的 id 编解码与列表维护。
 *
 * 服务端用 base64url(path) 当 projectId，UI 只拿 id，不自己拼路径。
 */

const path = require('node:path')
const { storyError } = require('./errors')

function encodeProjectId(dbPath) {
  return Buffer.from(path.resolve(String(dbPath)), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeProjectId(projectId) {
  const text = String(projectId ?? '')
  if (!text) throw storyError('E_INVALID', '项目标识不能为空')
  // base64url 之外的字符一律当坏 id：Buffer 自己很宽容，会把垃圾解成空串。
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw storyError('E_INVALID', `项目标识解不出来：${text}`)
  const padded = text.replace(/-/g, '+').replace(/_/g, '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  const decoded = Buffer.from(padded + pad, 'base64').toString('utf8')
  if (!path.isAbsolute(decoded) || decoded.includes('\uFFFD')) {
    throw storyError('E_INVALID', `项目标识解不出来：${text}`)
  }
  return decoded
}

function projectName(dbPath) {
  const base = path.basename(String(dbPath))
  return base.replace(/\.db$/i, '')
}

/** 去重、按最近打开排序；返回新数组。 */
function addProject(projects, dbPath, options = {}) {
  const now = options.now ?? Date.now()
  const resolved = path.resolve(String(dbPath))
  const list = Array.isArray(projects) ? projects.filter((item) => item && item.path !== resolved) : []
  return [{ path: resolved, name: projectName(resolved), addedAt: now }, ...list].slice(0, 20)
}

function removeProject(projects, dbPath) {
  const resolved = path.resolve(String(dbPath))
  return (Array.isArray(projects) ? projects : []).filter((item) => item && item.path !== resolved)
}

function findProject(projects, dbPath) {
  const resolved = path.resolve(String(dbPath))
  return (Array.isArray(projects) ? projects : []).find((item) => item && item.path === resolved) ?? null
}

module.exports = { encodeProjectId, decodeProjectId, projectName, addProject, removeProject, findProject }
