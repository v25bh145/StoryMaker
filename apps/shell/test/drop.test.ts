import { describe, expect, it } from 'vitest'
import { baseName, dropHint, ghostLabel, moveIsNoop, parentDir, rejectOpen, type EntryRef } from '../src/renderer/drop'

const file = (path: string): EntryRef => ({ path, name: baseName(path), kind: 'file' })
const dir = (path: string): EntryRef => ({ path, name: baseName(path), kind: 'dir' })

describe('drag payload helpers', () => {
  it('取文件名与父目录', () => {
    expect(baseName('/a/b/文件A.md')).toBe('文件A.md')
    expect(parentDir('/a/b/文件A.md')).toBe('/a/b')
    expect(parentDir('/')).toBe('/')
  })

  it('目标就是它现在的父目录时是一次空移动', () => {
    expect(moveIsNoop([file('/a/文件A')], '/a')).toBe(true)
    expect(moveIsNoop([file('/a/文件A')], '/b')).toBe(false)
    expect(moveIsNoop([file('/a/x/文件A'), file('/b/文件B')], '/c')).toBe(false)
  })

  it('拖影：一个显示名字，多个显示数量', () => {
    expect(ghostLabel([file('/a/文件A.md')])).toBe('文件A.md')
    expect(ghostLabel([file('/a/文件A.md'), file('/a/文件B.md'), dir('/a/文件夹A')])).toBe('3 项')
    expect(ghostLabel([])).toBe('')
  })

  it('落点提示说清松手会发生什么', () => {
    expect(dropHint({ kind: 'entries', tabId: 'w1', groupId: 'g1', targetPath: '/a', accept: true }, [])).toBe(
      '移动到「a」',
    )
    expect(dropHint({ kind: 'group', groupId: 'g1' }, [])).toBe('在这里打开')
    expect(dropHint({ kind: 'background' }, [])).toBe('在桌面上打开')
    expect(dropHint({ kind: 'agent-workspace', tabId: 'w1', groupId: 'g1', accept: true }, [])).toBe('加到工作区')
    expect(dropHint({ kind: 'agent-conversation', tabId: 'w1', groupId: 'g1', accept: true }, [])).toBe('加到对话附件')
    expect(dropHint({ kind: 'reject', reason: 'x' }, [])).toBe('x')
  })

  it('文件夹不能拿去「打开」', () => {
    expect(rejectOpen([file('/a/x')])).toBeNull()
    expect(rejectOpen([file('/a/x'), dir('/a/y')])).toBe('文件夹只能拖进文件夹里')
  })
})
