import { describe, expect, it } from 'vitest'
import {
  clampRect,
  expandToFit,
  freeSpaceAt,
  maximizedRect,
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
})
