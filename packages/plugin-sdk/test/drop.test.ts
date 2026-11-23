import { describe, expect, it } from 'vitest'
import { parentDir, resolveTreeDropTarget, type TreeRowRect } from '../src/drop'

const row = (path: string, kind: 'dir' | 'file', top: number): TreeRowRect => ({
  path,
  kind,
  top,
  bottom: top + 20,
  left: 0,
  right: 300,
})

// 树：文件夹A（第 1 行）、文件夹A/文件A（第 2 行）、文件夹B（第 3 行）
const rows: TreeRowRect[] = [
  row('/root/文件夹A', 'dir', 0),
  row('/root/文件夹A/文件A', 'file', 20),
  row('/root/文件夹B', 'dir', 40),
]

describe('resolveTreeDropTarget', () => {
  it('压在文件夹行上就是它自己', () => {
    expect(resolveTreeDropTarget(rows, 10, 10, null)).toBe('/root/文件夹A')
    expect(resolveTreeDropTarget(rows, 10, 50, null)).toBe('/root/文件夹B')
  })

  it('压在文件行上取父目录', () => {
    expect(resolveTreeDropTarget(rows, 10, 30, null)).toBe('/root/文件夹A')
  })

  it('压在空白处取上方最近的一行', () => {
    // 文件夹B 下面：最近的一行就是文件夹B（文件夹取它自己）
    expect(resolveTreeDropTarget(rows, 10, 75, null)).toBe('/root/文件夹B')
    // 整个列表下面：最后一行是文件夹B
    expect(resolveTreeDropTarget(rows, 10, 500, null)).toBe('/root/文件夹B')
  })

  it('第一行之上没有「上方」时用兜底的第一个位置', () => {
    expect(resolveTreeDropTarget(rows, 10, -10, '/root/文件夹A')).toBe('/root/文件夹A')
  })

  it('空树返回兜底；没有兜底就返回 null', () => {
    expect(resolveTreeDropTarget([], 10, 10, '/root/文件夹A')).toBe('/root/文件夹A')
    expect(resolveTreeDropTarget([], 10, 10, null)).toBeNull()
  })

  it('横向出了行框不算压在上面', () => {
    expect(resolveTreeDropTarget(rows, 999, 10, null)).toBeNull()
  })
})

describe('parentDir', () => {
  it('取上一级，根目录返回自己', () => {
    expect(parentDir('/a/b/c.txt')).toBe('/a/b')
    expect(parentDir('/')).toBe('/')
  })
})
