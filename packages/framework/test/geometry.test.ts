import { describe, expect, it } from 'vitest'
import {
  clampRect,
  expandToFit,
  resizePair,
  sharesEdge,
  freeSpaceAt,
  maximizedRect,
  rescaleLayout,
  rectForNewWindow,
  snapMove,
  snapResize,
} from '@storymaker/framework'

const desktop = { width: 1200, height: 800 }

describe('窗口几何', () => {
  it('新建窗口在无焦点时居中', () => {
    const rect = rectForNewWindow(desktop, { width: 400, height: 300 }, null)
    expect(rect).toEqual({ x: 400, y: 250, width: 400, height: 300 })
  })

  it('有焦点窗口时级联偏移 28px', () => {
    const rect = rectForNewWindow(desktop, { width: 400, height: 300 }, { x: 100, y: 80, width: 400, height: 300 })
    expect(rect.x).toBe(128)
    expect(rect.y).toBe(108)
  })

  it('级联越界时回绕到左上起点', () => {
    const rect = rectForNewWindow(desktop, { width: 400, height: 300 }, { x: 900, y: 600, width: 400, height: 300 })
    expect(rect.x).toBe(24)
    expect(rect.y).toBe(24)
  })

  it('clampRect 把窗口收进桌面并尊重最小尺寸', () => {
    expect(clampRect({ x: -50, y: -50, width: 100, height: 80 }, desktop)).toEqual({
      x: 0,
      y: 0,
      width: 220,
      height: 140,
    })
    expect(clampRect({ x: 1100, y: 700, width: 400, height: 300 }, desktop)).toMatchObject({
      x: 800,
      y: 500,
    })
  })

  it('最大化铺满整个桌面', () => {
    expect(maximizedRect(desktop)).toEqual({ x: 0, y: 0, width: 1200, height: 800 })
  })

  it('拖窗时吸附到其它窗口的左边缘', () => {
    const result = snapMove({ x: 103, y: 200, width: 300, height: 200 }, desktop, [
      { x: 100, y: 400, width: 300, height: 200 },
    ])
    expect(result.rect.x).toBe(100)
    expect(result.guides).toContainEqual({ axis: 'x', position: 100 })
  })

  it('超过阈值不吸附', () => {
    const result = snapMove({ x: 140, y: 250, width: 300, height: 120 }, desktop, [
      { x: 100, y: 400, width: 300, height: 200 },
    ])
    expect(result.rect.x).toBe(140)
    expect(result.guides.some((guide) => guide.axis === 'x')).toBe(false)
  })

  it('拖右边缘时吸附并调整宽度', () => {
    const result = snapResize(
      { x: 100, y: 100, width: 348, height: 200 },
      'e',
      desktop,
      [{ x: 450, y: 500, width: 100, height: 100 }],
    )
    expect(result.rect.x).toBe(100)
    expect(result.rect.width).toBe(350)
  })

  it('拖动左边缘不能小于最小宽度', () => {
    const result = snapResize({ x: 100, y: 100, width: 220, height: 200 }, 'w', desktop, [])
    expect(result.rect.width).toBeGreaterThanOrEqual(220)
  })

  it('expandToFit 把窗口铺进四周的空白', () => {
    const rect = { x: 100, y: 100, width: 300, height: 200 }
    const others = [{ x: 400, y: 0, width: 200, height: 800 }]
    expect(expandToFit(rect, others, desktop)).toEqual({ x: 0, y: 0, width: 400, height: 800 })
  })

  it('expandToFit 不被挡在斜对角的窗口限制', () => {
    const rect = { x: 100, y: 100, width: 300, height: 200 }
    const others = [{ x: 0, y: 0, width: 50, height: 50 }]
    expect(expandToFit(rect, others, desktop)).toEqual({ x: 0, y: 0, width: 1200, height: 800 })
  })

  it('freeSpaceAt 取点击处所在的最大空白', () => {
    const others = [{ x: 300, y: 40, width: 500, height: 600 }]
    expect(freeSpaceAt({ x: 100, y: 55 }, others, desktop)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 800,
    })
  })

  it('freeSpaceAt 没被挡住时就是整个桌面', () => {
    const others = [{ x: 500, y: 500, width: 300, height: 200 }]
    expect(freeSpaceAt({ x: 100, y: 55 }, others, desktop)).toEqual({
      x: 0,
      y: 0,
      width: 1200,
      height: 800,
    })
  })

  it('贴合边判定要求投影重叠', () => {
    const left = { x: 0, y: 0, width: 400, height: 300 }
    expect(sharesEdge(left, { x: 400, y: 40, width: 300, height: 200 }, 'e')).toBe(true)
    // 刚好在下方、不重叠
    expect(sharesEdge(left, { x: 400, y: 300, width: 300, height: 200 }, 'e')).toBe(false)
    // 差 1px 以内仍然算贴上
    expect(sharesEdge(left, { x: 401, y: 0, width: 300, height: 200 }, 'e')).toBe(true)
    expect(sharesEdge(left, { x: 402, y: 0, width: 300, height: 200 }, 'e')).toBe(false)
  })

  it('拉东边：自己变宽，邻居跟着左移并变窄', () => {
    const result = resizePair(
      // 拖出来的提案：右边已经拉到 460
      { x: 0, y: 0, width: 460, height: 300 },
      { x: 400, y: 0, width: 300, height: 300 },
      'e',
      { width: 220, height: 140 },
      { width: 220, height: 140 },
    )
    expect(result.rect).toEqual({ x: 0, y: 0, width: 460, height: 300 })
    expect(result.partner).toEqual({ x: 460, y: 0, width: 240, height: 300 })
  })

  it('拉东边不会把邻居压到小于最小尺寸', () => {
    const result = resizePair(
      { x: 0, y: 0, width: 460, height: 300 },
      { x: 400, y: 0, width: 230, height: 300 },
      'e',
      { width: 220, height: 140 },
      { width: 220, height: 140 },
    )
    // 邻居只能让到 220，所以自己最多到 410。
    expect(result.rect.width).toBe(410)
    expect(result.partner.width).toBe(220)
    expect(result.partner.x).toBe(410)
  })

  it('拉北边：自己上移变矮，邻居跟着变矮', () => {
    const result = resizePair(
      { x: 0, y: 160, width: 300, height: 340 },
      { x: 0, y: 0, width: 300, height: 200 },
      'n',
      { width: 220, height: 140 },
      { width: 220, height: 140 },
    )
    expect(result.rect).toEqual({ x: 0, y: 160, width: 300, height: 340 })
    expect(result.partner).toEqual({ x: 0, y: 0, width: 300, height: 160 })
  })

  it('换桌面尺寸：贴边的窗口撑到新边界，邻居跟着对齐', () => {
    const from = { width: 1200, height: 800 }
    const to = { width: 1600, height: 1000 }
    const result = rescaleLayout(
      [
        { id: 'b', rect: { x: 100, y: 0, width: 300, height: 800 } },
        { id: 'a', rect: { x: 400, y: 0, width: 800, height: 800 } },
      ],
      from,
      to,
    )
    const a = result.find((item) => item.id === 'a')!.rect
    const b = result.find((item) => item.id === 'b')!.rect
    // A 贴着右/上/下：右边撑到新宽度，宽度按比例。
    expect(a.y).toBe(0)
    expect(a.y + a.height).toBe(1000)
    expect(a.x + a.width).toBe(1600)
    expect(a.width).toBe(Math.round(800 * (1600 / 1200)))
    // B 不贴左边、贴着 A：右边跟着 A 的左边走。
    expect(b.x).toBe(Math.round(100 * (1600 / 1200)))
    expect(b.x + b.width).toBe(a.x)
    expect(b.y).toBe(0)
    expect(b.y + b.height).toBe(1000)
  })

  it('换桌面尺寸：没贴边的窗口等比缩放，满宽窗口铺满', () => {
    const result = rescaleLayout(
      [
        { id: 'loose', rect: { x: 300, y: 200, width: 300, height: 200 } },
        { id: 'full', rect: { x: 0, y: 0, width: 1200, height: 800 } },
      ],
      { width: 1200, height: 800 },
      { width: 600, height: 400 },
    )
    expect(result.find((item) => item.id === 'loose')!.rect).toEqual({ x: 150, y: 100, width: 150, height: 100 })
    expect(result.find((item) => item.id === 'full')!.rect).toEqual({ x: 0, y: 0, width: 600, height: 400 })
  })
})
