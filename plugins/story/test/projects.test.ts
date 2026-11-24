import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const projects = require('../lib/projects.js') as {
  encodeProjectId: (dbPath: string) => string
  decodeProjectId: (projectId: string) => string
  projectName: (dbPath: string) => string
  addProject: (list: { path: string; name?: string }[], dbPath: string) => { path: string; name: string }[]
  removeProject: (list: { path: string }[], dbPath: string) => { path: string }[]
  findProject: (list: { path: string }[], dbPath: string) => { path: string; name?: string } | null
}

const DB = '/Users/me/wiki/example/秒速五厘米/秒速五厘米.db'

describe('project id', () => {
  it('base64url 往返，且不含 +/=', () => {
    const id = projects.encodeProjectId(DB)
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(projects.decodeProjectId(id)).toBe(DB)
  })

  it('坏 id 直接报 E_INVALID', () => {
    expect(() => projects.decodeProjectId('%%%')).toThrowError(/项目标识/)
  })
})

describe('项目列表', () => {
  it('项目名去掉 .db', () => {
    expect(projects.projectName(DB)).toBe('秒速五厘米')
  })

  it('重复添加置顶而不是追加，最多 20 条', () => {
    let list: { path: string; name: string }[] = []
    for (let index = 0; index < 22; index += 1) {
      list = projects.addProject(list, `/tmp/p${index}.db`)
    }
    expect(list).toHaveLength(20)
    expect(list[0].path).toBe('/tmp/p21.db')
    list = projects.addProject(list, '/tmp/p0.db')
    expect(list).toHaveLength(20)
    expect(list[0].path).toBe('/tmp/p0.db')
  })

  it('删除与查找按路径精确匹配', () => {
    const list = [{ path: DB, name: '秒速五厘米' }]
    expect(projects.findProject(list, DB)?.name).toBe('秒速五厘米')
    expect(projects.removeProject(list, DB)).toEqual([])
  })
})
