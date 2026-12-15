import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { firstMarkdown, compare } = require('../lib/artifacts.js') as {
  firstMarkdown: (
    root: string,
    options?: { readdir?: (dir: string, options: { withFileTypes: true }) => Promise<FakeEntry[]>; sort?: (a: string, b: string) => number },
  ) => Promise<string | null>
  compare: (a: string, b: string) => number
}

interface FakeEntry {
  name: string
  isDirectory: () => boolean
}

function tree(files: Record<string, string[]>) {
  return async (dir: string): Promise<FakeEntry[]> => {
    const entries = files[dir]
    if (!entries) throw new Error(`没有这个目录：${dir}`)
    return entries.map((entry) => {
      const name = entry.replace(/\/$/, '')
      return { name, isDirectory: () => entry.endsWith('/') }
    })
  }
}

describe('compare', () => {
  it('按自然序排集号', () => {
    const files = ['/o/第10集.md', '/o/第2集.md', '/o/第1集.md']
    expect(files.sort(compare)).toEqual(['/o/第1集.md', '/o/第2集.md', '/o/第10集.md'])
  })
})

describe('firstMarkdown', () => {
  it('递归找第一个 .md，跳过别的扩展名', async () => {
    const readdir = tree({
      '/out': ['稿件A/', 'README.txt', 'notes.json'],
      '/out/稿件A': ['第02集.md', '第01集.md', 'info.yaml'],
    })
    await expect(firstMarkdown('/out', { readdir })).resolves.toBe('/out/稿件A/第01集.md')
  })

  it('目录里没有 Markdown 时返回 null', async () => {
    const readdir = tree({ '/out': ['a.txt'] })
    await expect(firstMarkdown('/out', { readdir })).resolves.toBeNull()
  })

  it('多份稿件时取路径自然序的第一个', async () => {
    const readdir = tree({
      '/out': ['稿件B/', '稿件A/'],
      '/out/稿件A': ['第01集.md'],
      '/out/稿件B': ['第01集.md'],
    })
    await expect(firstMarkdown('/out', { readdir })).resolves.toBe('/out/稿件A/第01集.md')
  })
})
