import { MIN_WINDOW_SIZE, SNAP_THRESHOLD, type Rect, type Size } from '@storymaker/manifest'

export interface DesktopBounds {
  width: number
  height: number
}

export interface Guide {
  axis: 'x' | 'y'
  position: number
}

export interface SnapResult {
  rect: Rect
  guides: Guide[]
}

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

/** 新窗口相对焦点窗口的偏移量。 */
export const CASCADE_OFFSET = 28
/** 级联越界后的回绕起点。 */
export const WRAP_ORIGIN = 24
/** 最大化时距桌面边缘的留白。0 = 铺满整个桌面。 */
export const MAXIMIZE_INSET = 0

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), Math.max(min, max))

const normalizeNumber = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback

export function fitSize(size: Size, desktop: DesktopBounds, minSize: Size = MIN_WINDOW_SIZE): Size {
  const maxWidth = Math.max(desktop.width, minSize.width)
  const maxHeight = Math.max(desktop.height, minSize.height)
  return {
    width: Math.round(clamp(normalizeNumber(size.width, minSize.width), minSize.width, maxWidth)),
    height: Math.round(clamp(normalizeNumber(size.height, minSize.height), minSize.height, maxHeight)),
  }
}

/** 把矩形修正到桌面内，并保证不小于最小尺寸。 */
export function clampRect(
  rect: Rect,
  desktop: DesktopBounds,
  minSize: Size = MIN_WINDOW_SIZE,
): Rect {
  const size = fitSize(rect, desktop, minSize)
  return {
    x: Math.round(clamp(normalizeNumber(rect.x, 0), 0, desktop.width - size.width)),
    y: Math.round(clamp(normalizeNumber(rect.y, 0), 0, desktop.height - size.height)),
    ...size,
  }
}

export function rectForNewWindow(
  desktop: DesktopBounds,
  desired: Size,
  focused: Rect | null,
  minSize: Size = MIN_WINDOW_SIZE,
): Rect {
  const size = fitSize(desired, desktop, minSize)
  if (!focused) {
    return {
      x: Math.round((desktop.width - size.width) / 2),
      y: Math.round((desktop.height - size.height) / 2),
      ...size,
    }
  }
  const cascaded: Rect = {
    x: Math.round(focused.x + CASCADE_OFFSET),
    y: Math.round(focused.y + CASCADE_OFFSET),
    ...size,
  }
  if (cascaded.x + size.width > desktop.width || cascaded.y + size.height > desktop.height) {
    return { x: WRAP_ORIGIN, y: WRAP_ORIGIN, ...size }
  }
  return cascaded
}

/** 每条边是否贴着桌面边缘或别的窗口：贴边的那侧不画阴影。 */
export interface TouchEdges {
  top: boolean
  right: boolean
  bottom: boolean
  left: boolean
}

export function touchingEdges(
  rect: Rect,
  others: readonly Rect[],
  desktop: DesktopBounds,
  tolerance = 1,
): TouchEdges {
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= tolerance
  const edges: TouchEdges = {
    top: rect.y <= tolerance,
    right: rect.x + rect.width >= desktop.width - tolerance,
    bottom: rect.y + rect.height >= desktop.height - tolerance,
    left: rect.x <= tolerance,
  }
  for (const other of others) {
    if (near(rect.y, other.y + other.height)) edges.top = true
    if (near(rect.y + rect.height, other.y)) edges.bottom = true
    if (near(rect.x, other.x + other.width)) edges.left = true
    if (near(rect.x + rect.width, other.x)) edges.right = true
  }
  return edges
}

export function maximizedRect(desktop: DesktopBounds, inset = MAXIMIZE_INSET): Rect {
  return {
    x: inset,
    y: inset,
    width: Math.max(0, desktop.width - inset * 2),
    height: Math.max(0, desktop.height - inset * 2),
  }
}

/** 缩放布局时的一块：`rect` 是缩放前的几何。 */
export interface LayoutRect {
  id: string
  rect: Rect
}

/**
 * 桌面尺寸变了以后重排窗口：整体按比例缩放，但贴边关系不破。
 *
 * 把每个窗口的左/右、上/下边看成约束点：原来贴在一起的边（窗口之间、
 * 窗口与桌面之间）缩放后仍然相等，贴桌面的那条边直接落到新边界上。
 * 于是「贴右的窗口把右边撑到新边界、它的邻居跟着把右边对齐」这类联动
 * 自然成立，而没贴边的窗口只是等比缩放。
 */
export function rescaleLayout(
  items: readonly LayoutRect[],
  from: DesktopBounds,
  to: DesktopBounds,
  tolerance = 1,
): LayoutRect[] {
  if (from.width <= 0 || from.height <= 0) {
    return items.map(({ id, rect }) => ({ id, rect: { ...rect } }))
  }
  const sx = to.width / from.width
  const sy = to.height / from.height

  // 每条边一个节点：0..n-1 是各行（左/右）边，n..2n-1 是竖（上/下）边。
  const n = items.length
  const parent = Array.from({ length: n * 4 }, (_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) {
      parent[root] = parent[parent[root]!]!
      root = parent[root]!
    }
    return root
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const horizontalEdge = (index: number, kind: 'left' | 'right'): number =>
    (kind === 'left' ? 0 : 1) * n + index
  const verticalEdge = (index: number, kind: 'top' | 'bottom'): number =>
    (kind === 'top' ? 2 : 3) * n + index

  const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean =>
    Math.min(aEnd, bEnd) - Math.max(aStart, bStart) > tolerance

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const a = items[i]!.rect
      const b = items[j]!.rect
      if (overlaps(a.y, a.y + a.height, b.y, b.y + b.height)) {
        if (Math.abs(a.x + a.width - b.x) <= tolerance) union(horizontalEdge(i, 'right'), horizontalEdge(j, 'left'))
        if (Math.abs(b.x + b.width - a.x) <= tolerance) union(horizontalEdge(j, 'right'), horizontalEdge(i, 'left'))
      }
      if (overlaps(a.x, a.x + a.width, b.x, b.x + b.width)) {
        if (Math.abs(a.y + a.height - b.y) <= tolerance) union(verticalEdge(i, 'bottom'), verticalEdge(j, 'top'))
        if (Math.abs(b.y + b.height - a.y) <= tolerance) union(verticalEdge(j, 'bottom'), verticalEdge(i, 'top'))
      }
    }
  }

  // 每个节点组的落点：贴桌面就用新边界，否则延用等比缩放后的位置。
  const anchored = new Map<number, number>()
  const scaled = new Map<number, number>()
  for (let i = 0; i < n; i += 1) {
    const rect = items[i]!.rect
    const horizontal = [
      { node: horizontalEdge(i, 'left'), value: rect.x * sx },
      { node: horizontalEdge(i, 'right'), value: (rect.x + rect.width) * sx },
    ]
    const vertical = [
      { node: verticalEdge(i, 'top'), value: rect.y * sy },
      { node: verticalEdge(i, 'bottom'), value: (rect.y + rect.height) * sy },
    ]
    for (const edge of horizontal) {
      const root = find(edge.node)
      scaled.set(root, scaled.get(root) ?? 0)
      scaled.set(root, scaled.get(root)! + edge.value)
      if (rect.x <= tolerance) anchored.set(find(horizontalEdge(i, 'left')), 0)
      if (rect.x + rect.width >= from.width - tolerance) anchored.set(find(horizontalEdge(i, 'right')), to.width)
    }
    for (const edge of vertical) {
      const root = find(edge.node)
      scaled.set(root, scaled.get(root) ?? 0)
      scaled.set(root, scaled.get(root)! + edge.value)
      if (rect.y <= tolerance) anchored.set(find(verticalEdge(i, 'top')), 0)
      if (rect.y + rect.height >= from.height - tolerance) anchored.set(find(verticalEdge(i, 'bottom')), to.height)
    }
  }
  const counts = new Map<number, number>()
  for (let node = 0; node < n * 4; node += 1) {
    const root = find(node)
    counts.set(root, (counts.get(root) ?? 0) + 1)
  }
  const positionOf = (node: number): number => {
    const root = find(node)
    const fixed = anchored.get(root)
    if (fixed !== undefined) return fixed
    const total = scaled.get(root) ?? 0
    return total / (counts.get(root) ?? 1)
  }
  const round = (value: number): number => Math.round(value)
  return items.map(({ id, rect }, index) => {
    const left = round(positionOf(horizontalEdge(index, 'left')))
    const right = round(positionOf(horizontalEdge(index, 'right')))
    const top = round(positionOf(verticalEdge(index, 'top')))
    const bottom = round(positionOf(verticalEdge(index, 'bottom')))
    return {
      id,
      rect: {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
      },
    }
  })
}

/** 两个矩形是否相交（贴边不算）。 */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/** 点是否落在矩形内（含边界）。 */
export function rectContains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height
}

/**
 * 双击标题栏（第 1 档）：把窗口铺进它周围的空白。
 * 四边各自向外扩到最近的障碍（别的窗口或桌面边缘）。横向扩开之后纵向能抵达的边界可能变化，
 * 所以迭代几轮直到稳定；调用方要保证 rect 与 others 不重叠，否则四边会被交错约束。
 */
export function expandToFit(rect: Rect, others: readonly Rect[], desktop: DesktopBounds): Rect {
  let current: Rect = { ...rect }
  for (let pass = 0; pass < 4; pass += 1) {
    const right = current.x + current.width
    const bottom = current.y + current.height
    let left = 0
    let top = 0
    let rightLimit = desktop.width
    let bottomLimit = desktop.height
    for (const other of others) {
      const otherRight = other.x + other.width
      const otherBottom = other.y + other.height
      const sharesRow = other.y < bottom && otherBottom > current.y
      const sharesColumn = other.x < right && otherRight > current.x
      if (sharesRow) {
        if (otherRight <= current.x) left = Math.max(left, otherRight)
        if (other.x >= right) rightLimit = Math.min(rightLimit, other.x)
      }
      if (sharesColumn) {
        if (otherBottom <= current.y) top = Math.max(top, otherBottom)
        if (other.y >= bottom) bottomLimit = Math.min(bottomLimit, other.y)
      }
    }
    const next: Rect = {
      x: Math.round(left),
      y: Math.round(top),
      width: Math.round(Math.max(0, rightLimit - left)),
      height: Math.round(Math.max(0, bottomLimit - top)),
    }
    if (
      next.x === current.x &&
      next.y === current.y &&
      next.width === current.width &&
      next.height === current.height
    ) {
      break
    }
    current = next
  }
  return current
}

/**
 * 双击标题栏（第 2 档）：双击点所在的最大空白矩形。
 * 以点为锚：先看横着压住这个点、挡在左右两侧的窗口，再看竖着压住、挡在上下两侧的窗口；
 * 扩开之后宽高变了，可能又碰到新的窗口，所以迭代到稳定。
 */
export function freeSpaceAt(
  point: { x: number; y: number },
  others: readonly Rect[],
  desktop: DesktopBounds,
): Rect {
  let rect: Rect = { x: point.x, y: point.y, width: 0, height: 0 }
  for (let pass = 0; pass < 4; pass += 1) {
    const right = rect.x + rect.width
    const bottom = rect.y + rect.height
    let left = 0
    let top = 0
    let rightLimit = desktop.width
    let bottomLimit = desktop.height
    for (const other of others) {
      const otherRight = other.x + other.width
      const otherBottom = other.y + other.height
      const sharesRow = other.y <= bottom && otherBottom >= rect.y
      const sharesColumn = other.x <= right && otherRight >= rect.x
      if (sharesRow) {
        if (otherRight <= rect.x) left = Math.max(left, otherRight)
        if (other.x >= right) rightLimit = Math.min(rightLimit, other.x)
      }
      if (sharesColumn) {
        if (otherBottom <= rect.y) top = Math.max(top, otherBottom)
        if (other.y >= bottom) bottomLimit = Math.min(bottomLimit, other.y)
      }
    }
    const next: Rect = {
      x: Math.round(left),
      y: Math.round(top),
      width: Math.round(Math.max(0, rightLimit - left)),
      height: Math.round(Math.max(0, bottomLimit - top)),
    }
    if (
      next.x === rect.x &&
      next.y === rect.y &&
      next.width === rect.width &&
      next.height === rect.height
    ) {
      break
    }
    rect = next
  }
  return rect
}

/** 窗口的某一条边，供贴合联动用。 */
export type ResizeEdge = 'n' | 's' | 'e' | 'w'

const spansOverlap = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean =>
  Math.min(aEnd, bEnd) - Math.max(aStart, bStart) > 0

/** `other` 是否正好贴着 `rect` 的那条边（投影要有重叠）。 */
export function sharesEdge(rect: Rect, other: Rect, edge: ResizeEdge, tolerance = 1): boolean {
  switch (edge) {
    case 'e':
      return (
        Math.abs(rect.x + rect.width - other.x) <= tolerance &&
        spansOverlap(rect.y, rect.y + rect.height, other.y, other.y + other.height)
      )
    case 'w':
      return (
        Math.abs(other.x + other.width - rect.x) <= tolerance &&
        spansOverlap(rect.y, rect.y + rect.height, other.y, other.y + other.height)
      )
    case 's':
      return (
        Math.abs(rect.y + rect.height - other.y) <= tolerance &&
        spansOverlap(rect.x, rect.x + rect.width, other.x, other.x + other.width)
      )
    case 'n':
      return (
        Math.abs(other.y + other.height - rect.y) <= tolerance &&
        spansOverlap(rect.x, rect.x + rect.width, other.x, other.x + other.width)
      )
  }
}

/** 边线所在的坐标：竖边看 x，横边看 y。 */
export function edgeLine(rect: Rect, edge: ResizeEdge): number {
  switch (edge) {
    case 'e':
      return rect.x + rect.width
    case 'w':
      return rect.x
    case 's':
      return rect.y + rect.height
    case 'n':
      return rect.y
  }
}

export type EdgeSide = 'start' | 'end'

/**
 * `rect` 是否贴在这条边线上。
 *
 * 这里只看坐标是否相同，不看投影有没有重叠：贴在同一条线上的窗口，
 * 不管各自贴的是哪一段，边线一动就都该跟着动。
 */
export function attachesToEdge(
  rect: Rect,
  edge: ResizeEdge,
  line: number,
  tolerance = 1,
): EdgeSide | null {
  const horizontal = edge === 'e' || edge === 'w'
  const start = horizontal ? rect.x : rect.y
  const end = horizontal ? rect.x + rect.width : rect.y + rect.height
  if (Math.abs(start - line) <= tolerance) return 'start'
  if (Math.abs(end - line) <= tolerance) return 'end'
  return null
}

export interface EdgePartner {
  id: string
  rect: Rect
  /** start = 这条边是它的起始边（线在它右侧/下侧），end = 是它的结束边。 */
  side: EdgeSide
}

/**
 * 把一整条边线移动 `delta`，主动窗口与线上所有邻居一起变形。
 *
 * 起始边贴线的邻居跟着线走、尺寸反向变化；结束边贴线的邻居保持另一端不动、
 * 尺寸同向变化。任何一方碰到最小尺寸都会把整条线的位移顶回去。
 */
export function moveEdgeLine(
  rect: Rect,
  handle: ResizeEdge,
  delta: number,
  partners: readonly EdgePartner[],
  minSize: Size,
  minSizeOf: (id: string) => Size,
): { rect: Rect; partners: { id: string; rect: Rect }[] } {
  const horizontal = handle === 'e' || handle === 'w'
  const sizeKey = horizontal ? 'width' : 'height'
  const posKey = horizontal ? 'x' : 'y'
  const ownSize = rect[sizeKey]
  let next = delta
  if (handle === 'e' || handle === 's') next = Math.max(next, minSize[sizeKey] - ownSize)
  else next = Math.min(next, ownSize - minSize[sizeKey])
  for (const partner of partners) {
    const min = minSizeOf(partner.id)[sizeKey]
    const size = partner.rect[sizeKey]
    if (partner.side === 'start') next = Math.min(next, size - min)
    else next = Math.max(next, min - size)
  }
  const moved: Rect = { ...rect }
  if (handle === 'e' || handle === 's') moved[sizeKey] = ownSize + next
  else {
    moved[posKey] = rect[posKey] + next
    moved[sizeKey] = ownSize - next
  }
  const applied: { id: string; rect: Rect }[] = []
  for (const partner of partners) {
    const updated: Rect = { ...partner.rect }
    if (partner.side === 'start') {
      updated[posKey] = partner.rect[posKey] + next
      updated[sizeKey] = partner.rect[sizeKey] - next
    } else {
      updated[sizeKey] = partner.rect[sizeKey] + next
    }
    applied.push({ id: partner.id, rect: updated })
  }
  return { rect: moved, partners: applied }
}


const uniquePush = (list: number[], value: number): void => {
  if (!list.includes(value)) list.push(value)
}

function bestFit(
  ownEdges: number[],
  targets: number[],
  threshold: number,
): { delta: number; target: number } | null {
  let best: { delta: number; target: number } | null = null
  for (const own of ownEdges) {
    for (const target of targets) {
      const delta = target - own
      if (Math.abs(delta) > threshold) continue
      if (!best || Math.abs(delta) < Math.abs(best.delta)) best = { delta, target }
    }
  }
  return best
}

/** 拖窗时的边缘吸附：桌面边缘、居中、其它窗口的边与中线。 */
export function snapMove(
  rect: Rect,
  desktop: DesktopBounds,
  others: Rect[],
  threshold = SNAP_THRESHOLD,
): SnapResult {
  const guides: Guide[] = []
  const xTargets: number[] = [0, desktop.width, desktop.width / 2]
  const yTargets: number[] = [0, desktop.height, desktop.height / 2]
  for (const other of others) {
    uniquePush(xTargets, other.x)
    uniquePush(xTargets, other.x + other.width)
    uniquePush(xTargets, other.x + other.width / 2)
    uniquePush(yTargets, other.y)
    uniquePush(yTargets, other.y + other.height)
    uniquePush(yTargets, other.y + other.height / 2)
  }

  const next: Rect = { ...rect }
  const xFit = bestFit([rect.x, rect.x + rect.width, rect.x + rect.width / 2], xTargets, threshold)
  if (xFit) {
    next.x += xFit.delta
    guides.push({ axis: 'x', position: xFit.target })
  }
  const yFit = bestFit([rect.y, rect.y + rect.height, rect.y + rect.height / 2], yTargets, threshold)
  if (yFit) {
    next.y += yFit.delta
    guides.push({ axis: 'y', position: yFit.target })
  }

  next.x = Math.round(clamp(next.x, 0, desktop.width - next.width))
  next.y = Math.round(clamp(next.y, 0, desktop.height - next.height))
  return { rect: next, guides }
}

/** 拖拽边角改变大小时的吸附。 */
export function snapResize(
  rect: Rect,
  handle: ResizeHandle,
  desktop: DesktopBounds,
  others: Rect[],
  minSize: Size = MIN_WINDOW_SIZE,
  threshold = SNAP_THRESHOLD,
): SnapResult {
  const guides: Guide[] = []
  const xTargets: number[] = [0, desktop.width, desktop.width / 2]
  const yTargets: number[] = [0, desktop.height, desktop.height / 2]
  for (const other of others) {
    uniquePush(xTargets, other.x)
    uniquePush(xTargets, other.x + other.width)
    uniquePush(yTargets, other.y)
    uniquePush(yTargets, other.y + other.height)
  }

  const next: Rect = { ...rect }

  if (handle.includes('e')) {
    const fit = bestFit([rect.x + rect.width], xTargets, threshold)
    if (fit) {
      next.width = Math.max(minSize.width, Math.round(rect.x + rect.width + fit.delta - rect.x))
      guides.push({ axis: 'x', position: fit.target })
    }
  }
  if (handle.includes('s')) {
    const fit = bestFit([rect.y + rect.height], yTargets, threshold)
    if (fit) {
      next.height = Math.max(minSize.height, Math.round(rect.y + rect.height + fit.delta - rect.y))
      guides.push({ axis: 'y', position: fit.target })
    }
  }
  if (handle.includes('w')) {
    const fit = bestFit([rect.x], xTargets, threshold)
    if (fit) {
      const right = rect.x + rect.width
      next.x = Math.round(clamp(rect.x + fit.delta, 0, right - minSize.width))
      next.width = right - next.x
      guides.push({ axis: 'x', position: fit.target })
    }
  }
  if (handle.includes('n')) {
    const fit = bestFit([rect.y], yTargets, threshold)
    if (fit) {
      const bottom = rect.y + rect.height
      next.y = Math.round(clamp(rect.y + fit.delta, 0, bottom - minSize.height))
      next.height = bottom - next.y
      guides.push({ axis: 'y', position: fit.target })
    }
  }

  next.width = Math.max(minSize.width, Math.round(next.width))
  next.height = Math.max(minSize.height, Math.round(next.height))
  return { rect: next, guides }
}

export function rectsEqual(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}
