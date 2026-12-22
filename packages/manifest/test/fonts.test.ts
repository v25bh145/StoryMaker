import { describe, expect, it } from 'vitest'
import { defaultFonts, groupFontFaces, parseFonts } from '../src/fonts'

describe('Font preferences', () => {
  it('migrates a legacy family without replacing the individual editor sizes', () => {
    expect(parseFonts(' Georgia ')).toEqual({
      ui: { family: 'Georgia', size: null },
      editor: { family: 'Georgia', size: null },
    })
    expect(parseFonts('')).toEqual(defaultFonts)
  })

  it('accepts independent sizes and removes unrelated properties', () => {
    const fonts = { ui: { family: '', size: 11 }, editor: { family: '宋体', size: 48 } }
    expect(parseFonts({ ...fonts, extra: true })).toEqual(fonts)
  })

  it('groups localized faces without listing Windows vertical aliases or invalid family names', () => {
    const base = { family: 'Microsoft YaHei', fullName: '微软雅黑', postscriptName: 'MicrosoftYaHei' }
    expect(groupFontFaces([
      base, base, { ...base, family: '@Microsoft YaHei' }, { ...base, family: '' },
      { family: 'microsoft yahei', fullName: '微软雅黑 粗体', postscriptName: 'MicrosoftYaHei-Bold' },
      { family: 'Noto Sans CJK SC', fullName: 'Noto Sans CJK SC', postscriptName: 'NotoSansCJKsc-Regular' },
    ])).toEqual([
      { family: 'Microsoft YaHei', aliases: ['微软雅黑', 'MicrosoftYaHei', '微软雅黑 粗体', 'MicrosoftYaHei-Bold'] },
      { family: 'Noto Sans CJK SC', aliases: ['NotoSansCJKsc-Regular'] },
    ])
  })

  it('rejects invalid IPC values even if the form is bypassed', () => {
    for (const value of [null, 5, {}, 'a\nb', 'a'.repeat(129),
      { ...defaultFonts, ui: { family: '', size: 21 } },
      { ...defaultFonts, editor: { family: '', size: '18' } },
      { ...defaultFonts, editor: { family: '', size: 16.5 } },
      { ...defaultFonts, editor: { family: '', size: 0 } }]) {
      expect(parseFonts(value)).toBeUndefined()
    }
  })
})
