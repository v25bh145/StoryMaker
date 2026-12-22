/**
 * 树形投放区的纯逻辑：给一排行的包围盒和指针位置，算出松手会放进哪个目录。
 *
 * 这是「文件夹窗口」里那条容易出错的规则，单独拎出来是为了能逐格测：压在
 * 文件夹行上就是它自己，压在文件行上就是它的父目录，压在空白处则是往上找
 * 最近的那一行（第一行之上等于落在第一个位置上）。
 */

export interface TreeRowRect {
  path: string
  kind: 'dir' | 'file'
  top: number
  bottom: number
  left: number
  right: number
}

/** 父目录；根目录的父目录还是它自己。 */
export function parentDir(target: string): string {
  const index = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'))
  return index > 0 ? target.slice(0, index) : target
}

export function resolveTreeDropTarget(
  rows: TreeRowRect[],
  x: number,
  y: number,
  fallback: string | null = null,
): string | null {
  const targetOf = (row: TreeRowRect): string => (row.kind === 'dir' ? row.path : parentDir(row.path))
  for (const row of rows) {
    if (y >= row.top && y <= row.bottom && x >= row.left && x <= row.right) return targetOf(row)
  }
  let above: TreeRowRect | null = null
  for (const row of rows) {
    if (row.bottom <= y && (!above || row.bottom > above.bottom)) above = row
  }
  if (above) return targetOf(above)
  return fallback
}
