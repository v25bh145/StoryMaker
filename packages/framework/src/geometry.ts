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
/** 最大化时距桌面边缘的留白。 */
export const MAXIMIZE_INSET = 8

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

export function maximizedRect(desktop: DesktopBounds, inset = MAXIMIZE_INSET): Rect {
  return {
    x: inset,
    y: inset,
    width: Math.max(0, desktop.width - inset * 2),
    height: Math.max(0, desktop.height - inset * 2),
  }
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
