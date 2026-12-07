const SEEN = 'firstRunShown'
const PROGRESS = 'guideProgress'

module.exports = {
  activate(ctx) {
    ctx.bus.onRequest('command.execute', async ({ commandId } = {}) => {
      if (commandId === 'tutorial.firstRun' && ctx.storage.get(SEEN)) return { ok: true }
      if (commandId !== 'tutorial.firstRun' && commandId !== 'tutorial.open') return { ok: false }
      const existing = ctx.windows.list().find((window) => window.typeId === 'tutorial')
      if (existing) await ctx.windows.focus(existing.id)
      const id = existing?.id ?? await ctx.windows.open('tutorial')
      ctx.storage.set(SEEN, true)
      return { ok: true, id }
    })

    ctx.bus.onRequest('tutorial.progress', () => ctx.storage.get(PROGRESS) ?? null)
    ctx.bus.onRequest('tutorial.visit', ({ topic } = {}, from) => {
      if (typeof topic !== 'string' || !ctx.windows.list().some(({ id }) => from === `win:${id}`)) {
        throw new Error('Invalid tutorial visit')
      }
      const saved = ctx.storage.get(PROGRESS)
      if (saved?.topic === topic) return { ok: true }
      const previous = saved?.viewed ?? []
      ctx.storage.set(PROGRESS, { topic, viewed: [...new Set([...previous, topic])] })
      return { ok: true }
    })
  },
}
