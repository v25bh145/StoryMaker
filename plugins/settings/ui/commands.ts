export type Keys = Record<string, string>
export const defaults: Keys = {
  find: 'Mod+F',
  replace: 'Mod+H',
  copy: 'Mod+C',
  cut: 'Mod+X',
  paste: 'Mod+V',
  selectAll: 'Mod+A',
  bold: 'Mod+B',
  italic: 'Mod+I',
  undo: 'Mod+Z',
  redo: 'Mod+Shift+Z',
  save: 'Mod+S',
  link: 'Mod+Shift+K',
  note: 'Mod+Shift+M',
  assistant: 'Mod+Shift+J',
  review: 'Mod+Shift+Enter',
  lock: 'Mod+Shift+L',
  compare: 'Mod+Shift+D',
  sidebar: 'Mod+Alt+B',
}
export const labels: Keys = {
  find: '查找',
  replace: '替换',
  copy: '复制',
  cut: '剪切',
  paste: '粘贴',
  selectAll: '全选',
  bold: '加粗',
  italic: '斜体',
  undo: '撤销',
  redo: '重做',
  save: '保存到工作空间',
  link: '关联',
  note: '批注',
  assistant: '创作助手',
  review: '整理入库预览',
  lock: '锁定编辑',
  compare: '对比正文改动',
  sidebar: '展开或收起故事侧边栏',
}
export function combo(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'code'>) {
  if (
    !/^(Key[A-Z]|Digit[0-9]|Enter|F\d+)$/.test(e.code) ||
    (!e.metaKey && !e.ctrlKey && !e.altKey && !e.code.startsWith('F'))
  )
    return ''
  return [
    e.metaKey || e.ctrlKey ? 'Mod' : '',
    e.shiftKey ? 'Shift' : '',
    e.altKey ? 'Alt' : '',
    e.code.replace(/^(Key|Digit)/, ''),
  ]
    .filter(Boolean)
    .join('+')
}

export function shortcutText(chord: string) {
  return chord.replace('Mod', /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl')
}
