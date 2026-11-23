/**
 * 文件拖拽里纯逻辑的那一半：载荷形状、落点形状，以及几个不碰 DOM 的判断。
 *
 * 这里只放「给什么输入、必然得出什么输出」的东西，好让它能脱离 Electron 单测。
 * 真正要问 DOM 的地方（指针下面是哪一行、哪个窗口）留在 shell.ts 与插件里。
 */

/** 拖拽载荷里的一条：一个文件或一个文件夹。 */
export interface EntryRef {
  path: string
  name: string
  kind: 'file' | 'dir'
}

/**
 * 落点。
 *
 * - `entries`：落在某个文件夹窗口的树里，松手会把文件移动过去。
 * - `group`：落在某个组的标题栏/标签条上，松手会在那个组里打开。
 * - `background`：落在桌面空白处，松手就是打开（需要新组时新组落在松手点）。
 * - `agent-*`：落在 agent 窗口上，交给插件自己收下。
 * - `reject`：这块地方不收，但要在松手前就告诉用户为什么。
 */
export type DropTarget =
  | {
      kind: 'entries'
      tabId: string
      groupId: string
      targetPath: string
      accept: boolean
      hint?: string
    }
  | { kind: 'group'; groupId: string }
  | { kind: 'background' }
  /** 委托落点：shell 只负责把条目交给插件，收不收由插件答。 */
  | {
      kind: 'agent-workspace' | 'agent-conversation'
      tabId: string
      groupId: string
      accept: boolean
      hint?: string
    }
  | { kind: 'reject'; reason: string; hint?: string }

/** 路径里最后一段。跨平台，`/` 与 `\` 都认。 */
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return cut === -1 ? trimmed : trimmed.slice(cut + 1)
}

/** 路径的父目录；根目录的父目录还是它自己。 */
export function parentDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut <= 0) return trimmed.slice(0, cut + 1) || '/'
  return trimmed.slice(0, cut)
}

/**
 * 目标就是条目现在所在的目录：什么都别做。
 *
 * 这一条决定了「拖回原处」是 no-op 而不是一次空移动，也决定了确认框不该弹。
 */
export function moveIsNoop(entries: EntryRef[], targetPath: string): boolean {
  if (entries.length === 0) return false
  const normalized = targetPath.replace(/[\\/]+$/, '')
  return entries.every((entry) => parentDir(entry.path) === normalized)
}

/** 拖影上的文字：单个显示名字，多个显示「N 项」。 */
export function ghostLabel(entries: EntryRef[]): string {
  if (entries.length === 0) return ''
  if (entries.length === 1) return entries[0]!.name
  return `${entries.length} 项`
}

/**
 * 拖影/提示上的一句话：这个落点接下来会发生什么。
 *
 * 只描述动作，不承诺成功——真正做不做还要过确认框。
 */
export function dropHint(target: DropTarget | null, entries: EntryRef[]): string | null {
  if (!target) return null
  switch (target.kind) {
    case 'group':
      return entries.some((entry) => entry.kind === 'dir') ? '文件夹不能在这里打开' : '在这里打开'
    case 'background':
      return entries.some((entry) => entry.kind === 'dir') ? '文件夹不能在这里打开' : '在桌面上打开'
    case 'agent-workspace':
      return target.accept ? '加到工作区' : target.hint ?? '这里只接受文件夹'
    case 'agent-conversation':
      return target.accept ? '加到对话附件' : target.hint ?? '这里只接受文件'
    case 'entries':
      return target.accept ? `移动到「${baseName(target.targetPath)}」` : target.hint ?? '不能放在这里'
    case 'reject':
      return target.hint ?? target.reason
  }
}

/**
 * 落在组/背景上时，这批条目到底能不能「打开」。
 *
 * 打开只对文件成立：文件夹没有对应的窗口类型，拖过去只能是无效动作。
 * 返回 null 表示可以继续，返回字符串表示拒绝的理由。
 */
export function rejectOpen(entries: EntryRef[]): string | null {
  if (entries.length === 0) return '没有可打开的文件'
  if (entries.some((entry) => entry.kind === 'dir')) return '文件夹只能拖进文件夹里'
  return null
}

/**
 * 从建窗参数里解析「这个窗口携带的文件」。
 *
 * 只在窗口类型声明过 `files` 时才做：声明的每一个键可以是字符串，也可以是
 * 字符串数组（diff 这种开两个文件的窗口）。别的键一概不看——shell 不认识
 * 任何 typeId，只认识声明。
 */
export function tabFilesFromParams(
  keys: readonly string[] | undefined,
  params: unknown,
): Array<{ path: string; name: string }> {
  if (!keys || keys.length === 0 || !params || typeof params !== 'object') return []
  const source = params as Record<string, unknown>
  const files: Array<{ path: string; name: string }> = []
  for (const key of keys) {
    const value = source[key]
    const list = Array.isArray(value) ? value : [value]
    for (const item of list) {
      if (typeof item !== 'string' || item.length === 0) continue
      files.push({ path: item, name: baseName(item) })
    }
  }
  return files
}
