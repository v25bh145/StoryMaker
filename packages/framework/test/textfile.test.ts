import { describe, expect, it } from 'vitest'
import { decideTextFile, isProbablyText, isTextExtension, MAX_TEXT_FILE_BYTES } from '@storymaker/framework'

const cleanHead = new TextEncoder().encode('hello world\nsecond line\n')
const binaryHead = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13])

describe('文本文件判定', () => {
  it('扩展名白名单直接算文本', () => {
    expect(isTextExtension('/tmp/a.md')).toBe(true)
    expect(isTextExtension('notes.txt')).toBe(true)
    expect(isTextExtension('Dockerfile')).toBe(true)
    expect(isTextExtension('photo.png')).toBe(false)
  })

  it('白名单内的文件只看大小', () => {
    expect(decideTextFile({ name: 'a.md', size: 100, isFile: true })).toEqual({
      ok: true,
      engine: 'whitelist',
    })
    expect(decideTextFile({ name: 'a.md', size: MAX_TEXT_FILE_BYTES + 1, isFile: true })).toEqual({
      ok: false,
      reason: 'too-large',
    })
  })

  it('未知扩展名靠 NUL 字节嗅探', () => {
    expect(decideTextFile({ name: 'weird', size: 100, isFile: true, head: cleanHead })).toEqual({
      ok: true,
      engine: 'sniff',
    })
    expect(decideTextFile({ name: 'weird', size: 100, isFile: true, head: binaryHead })).toEqual({
      ok: false,
      reason: 'binary',
    })
    expect(decideTextFile({ name: 'weird', size: 100, isFile: true })).toEqual({
      ok: false,
      reason: 'binary',
    })
  })

  it('目录不按文本打开', () => {
    expect(decideTextFile({ name: 'src', size: 0, isFile: false })).toEqual({
      ok: false,
      reason: 'not-file',
    })
  })

  it('只在文件头范围内找 NUL', () => {
    const head = new Uint8Array(1024)
    head.fill(65)
    expect(isProbablyText(head)).toBe(true)
    head[1023] = 0
    expect(isProbablyText(head)).toBe(false)
  })
})
