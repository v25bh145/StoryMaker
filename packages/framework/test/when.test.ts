import { describe, expect, it } from 'vitest'
import { checkWhen, evaluateWhen, parseWhen, WhenParseError } from '@storymaker/framework'

describe('when 求值', () => {
  const facts = {
    'window.focused': true,
    'window.type': 'folder',
    'editor.dirty': false,
    'tree.selectionEmpty': true,
    'selection.kind': 'file',
    'file.readonly': false,
    count: 3,
  }

  it('比较标识符与字面量', () => {
    expect(evaluateWhen("window.type == 'folder'", facts)).toBe(true)
    expect(evaluateWhen('window.type == "editor"', facts)).toBe(false)
    expect(evaluateWhen('window.focused == true', facts)).toBe(true)
    expect(evaluateWhen('window.focused', facts)).toBe(true)
    expect(evaluateWhen('count > 2', facts)).toBe(true)
    expect(evaluateWhen('count >= 3 && count < 10', facts)).toBe(true)
  })

  it('支持 &&、||、! 与括号', () => {
    expect(evaluateWhen('window.focused && !editor.dirty', facts)).toBe(true)
    expect(evaluateWhen('editor.dirty || window.focused', facts)).toBe(true)
    expect(evaluateWhen('!(window.focused && editor.dirty)', facts)).toBe(true)
    expect(evaluateWhen("window.focused && (selection.kind == 'file' || editor.dirty)", facts)).toBe(true)
    expect(evaluateWhen('window.focused && (selection.kind != "file" || editor.dirty)', facts)).toBe(false)
  })

  it('未知键视为 undefined', () => {
    expect(evaluateWhen('nope', facts)).toBe(false)
    expect(evaluateWhen('nope == true', facts)).toBe(false)
    expect(evaluateWhen('!nope', facts)).toBe(true)
    expect(evaluateWhen('nope != true', facts)).toBe(true)
  })

  it('空条件视为通过', () => {
    expect(evaluateWhen(undefined, facts)).toBe(true)
    expect(evaluateWhen('', facts)).toBe(true)
  })

  it('非法表达式会报解析错误', () => {
    expect(() => parseWhen('window.focused &&')).toThrow(WhenParseError)
    expect(checkWhen('window.focused &&')).toEqual({ ok: false, error: expect.any(String) })
    expect(checkWhen("window.type == 'folder'")).toEqual({ ok: true })
  })

  it('负数与转义字符串', () => {
    expect(evaluateWhen('count > -1', facts)).toBe(true)
    expect(evaluateWhen("window.type == 'fol\\u0064er'", facts)).toBe(true)
  })
})
