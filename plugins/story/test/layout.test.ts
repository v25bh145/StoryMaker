import { afterAll, beforeAll, expect, it } from 'vitest'

const posted: Array<{ positions: Record<string, { x: number; y: number }> }> = []

beforeAll(async () => {
  ;(globalThis as unknown as { self: unknown }).self = {
    onmessage: null,
    postMessage: (value: { positions: Record<string, { x: number; y: number }> }) => posted.push(value),
  }
  await import('../ui/graph/layout.worker')
})

afterAll(() => {
  delete (globalThis as unknown as { self?: unknown }).self
})

it('lays out 10k nodes without sampling', () => {
  const nodes = Array.from({ length: 10_000 }, (_, index) => ({
    id: index < 1000 ? `${index % 4 === 0 ? 'manuscript' : index % 4 === 1 ? 'episode' : index % 4 === 2 ? 'scene' : 'shot'}:${index}` : `entity:${index}`,
    type: index < 1000 ? (index % 4 === 0 ? 'manuscript' : index % 4 === 1 ? 'episode' : index % 4 === 2 ? 'scene' : 'shot') : 'entity',
    label: `节点 ${index}`,
  }))
  const edges = Array.from({ length: 5000 }, (_, index) => ({
    id: `edge:${index}`,
    type: 'entity_relation',
    source: `entity:${index + 1000}`,
    target: `entity:${((index + 1) % 5000) + 1000}`,
  }))
  const started = Date.now()
  const worker = (globalThis as unknown as { self: { onmessage: (event: { data: unknown }) => void } }).self
  worker.onmessage({ data: { nodes, edges, width: 1400, height: 900 } })
  const elapsed = Date.now() - started
  expect(Object.keys(posted[0]!.positions)).toHaveLength(10_000)
  expect(posted[0]!.positions['entity:1000']).not.toEqual(posted[0]!.positions['entity:1001'])
  expect(elapsed).toBeLessThan(3000)
})
