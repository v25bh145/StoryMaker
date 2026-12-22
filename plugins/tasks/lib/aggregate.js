'use strict'

/**
 * 把各 provider 的 `tasks.list` 结果合成一个全局列表。
 *
 * @param {Array<{provider:{id:string,name:string}, result?:{jobs?:unknown[],total?:number}, error?:string}>} results
 * @param {{offset?:number,limit?:number}} options
 */
function mergeProviderResults(results, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const jobs = []
  const providers = []
  let total = 0

  for (const entry of Array.isArray(results) ? results : []) {
    const provider = entry?.provider || { id: 'unknown', name: 'unknown' }
    if (entry?.error) {
      providers.push({ id: provider.id, name: provider.name, error: String(entry.error) })
      continue
    }
    const items = Array.isArray(entry?.result?.jobs) ? entry.result.jobs : []
    total += Number(entry?.result?.total) || items.length
    providers.push({ id: provider.id, name: provider.name, error: null, count: items.length })
    for (const job of items) {
      if (!job || typeof job !== 'object') continue
      jobs.push({ ...job, provider: job.provider || provider.id, providerName: provider.name })
    }
  }

  jobs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  return { jobs: jobs.slice(offset, offset + limit), total, offset, limit, providers }
}

module.exports = { mergeProviderResults }
