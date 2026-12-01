'use strict'

/**
 * SSE 解析 + 进度聚合。
 *
 * 为什么不逐条转发：总线每个目标就绪队列只有 1000 条、TTL 10s、且不持久化，
 * 一次 build 的 call 事件是四位数。这里把事件折成「每个作业一条最新状态」的快照，
 * 窗口晚开几秒也只是少几次刷新，不会缺状态。
 */

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/**
 * 从一段文本里切出完整 SSE 帧；返回剩余的不完整尾巴。
 * 只认 `data:` 行（服务端只用 data + id），`:` 开头是注释（keep-alive）。
 */
function parseSseChunk(buffer) {
  const events = []
  let rest = String(buffer ?? '')
  while (true) {
    const index = rest.indexOf('\n\n')
    if (index < 0) break
    const block = rest.slice(0, index)
    rest = rest.slice(index + 2)
    let data = ''
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      if (!line.startsWith('data:')) continue
      data += line.slice(5).trimStart()
    }
    if (!data) continue
    try {
      events.push(JSON.parse(data))
    } catch {
      // 坏帧直接丢：日志里已经有一条，别让 UI 因为一条脏数据停摆。
    }
  }
  return { events, rest }
}

function jobFromEvent(event) {
  const id = String(event.jobId ?? event.id ?? '')
  if (!id) return null
  return {
    id,
    kind: event.kind ?? event.jobKind ?? '',
    dbPath: event.dbPath ?? '',
    state: event.state ?? 'queued',
    phase: event.phase ?? '',
    progress: event.progress ?? null,
    usage: event.usage ?? null,
    calls: Number(event.calls ?? 0),
    error: event.error ?? null,
    warnings: Array.isArray(event.warnings) ? event.warnings : null,
    updatedAt: event.ts ? Date.parse(event.ts) || Date.now() : Date.now(),
  }
}

function normalizeJob(raw) {
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : null
  return {
    id: String(raw.id ?? raw.jobId ?? ''),
    kind: String(raw.kind ?? ''),
    dbPath: String(raw.dbPath ?? ''),
    state: String(raw.state ?? 'queued'),
    phase: String(raw.phase ?? ''),
    progress: raw.progress && typeof raw.progress === 'object' ? raw.progress : null,
    usage,
    calls: Number(raw.calls ?? (usage && usage.calls) ?? 0),
    startedAt: raw.startedAt ? Date.parse(raw.startedAt) || null : null,
    // 快照里的「完成时间」单独留着：updatedAt 还兼着排序/UI 陈旧性，不能拿它判断
    // 一件作业是这次启动后跑的，还是历史快照里翻出来的。
    finishedAt: raw.finishedAt ? Date.parse(raw.finishedAt) || null : null,
    error: raw.error ?? null,
    result: raw.result && typeof raw.result === 'object' ? raw.result : null,
    warnings: Array.isArray(raw.warnings) ? raw.warnings : null,
    updatedAt: raw.finishedAt ? Date.parse(raw.finishedAt) || Date.now() : Date.now(),
  }
}

function createAggregator(options = {}) {
  const now = options.now ?? Date.now
  const jobs = new Map()
  const jobSeq = new Map()
  let lastSeq = 0
  let updatedAt = now()

  function adoptSnapshot(list) {
    jobs.clear()
    jobSeq.clear()
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const job = normalizeJob(raw)
      if (!job.id) continue
      jobs.set(job.id, job)
      const seq = Number(raw.seq ?? 0)
      if (seq) {
        jobSeq.set(job.id, seq)
        lastSeq = Math.max(lastSeq, seq)
      }
    }
    updatedAt = now()
    return true
  }

  function apply(event) {
    if (!event || typeof event !== 'object') return false
    if (event.type === 'snapshot' && Array.isArray(event.jobs)) return adoptSnapshot(event.jobs)

    const id = String(event.jobId ?? event.id ?? '')
    if (!id) return false

    // seq 是**每个作业各自**递增的：全局比较会把另一个作业的事件当成旧的丢掉。
    const seq = Number(event.seq ?? 0)
    const seen = jobSeq.get(id) ?? 0
    if (seq && seq <= seen) return false
    if (seq) {
      jobSeq.set(id, seq)
      lastSeq = Math.max(lastSeq, seq)
    }
    updatedAt = now()

    const type = String(event.type ?? '')
    const current = jobs.get(id) ?? {
      id,
      kind: '',
      dbPath: '',
      state: 'queued',
      phase: '',
      progress: null,
      usage: null,
      calls: 0,
      startedAt: null,
      finishedAt: null,
      error: null,
      warnings: null,
      updatedAt,
    }

    if (event.kind) current.kind = String(event.kind)
    if (event.dbPath) current.dbPath = String(event.dbPath)
    if (event.phase) current.phase = String(event.phase)
    if (event.progress && typeof event.progress === 'object') current.progress = event.progress
    if (event.usage && typeof event.usage === 'object') current.usage = event.usage
    if (Array.isArray(event.warnings) && event.warnings.length > 0) current.warnings = event.warnings
    if (event.error) current.error = event.error

    if (type === 'queued') current.state = 'queued'
    else if (type === 'started') {
      current.state = 'running'
      current.startedAt = current.startedAt ?? updatedAt
    } else if (type === 'phase') {
      current.phase = String(event.stage ?? event.phase ?? current.phase)
      current.progress = typeof event.done === 'number' && typeof event.total === 'number' && event.total > 0
        ? { done: event.done, total: event.total }
        : null
      if (event.note) current.progress = { ...current.progress, note: String(event.note) }
    } else if (type === 'call') {
      current.calls += 1
      current.phase = current.phase || String(event.task ?? '')
      current.startedAt = current.startedAt ?? updatedAt
    } else if (type === 'result') {
      current.state = 'running'
      if (event.result && typeof event.result === 'object') current.result = event.result
    } else if (type === 'cancelled') current.state = 'cancelled'
    else if (type === 'finished') current.state = TERMINAL.has(event.state) ? event.state : event.error ? 'failed' : 'succeeded'
    else if (type === 'error') {
      current.error = event.error ?? { code: 'E_UNKNOWN', message: '作业失败' }
      current.state = 'failed'
    }

    if (TERMINAL.has(current.state)) current.finishedAt = current.finishedAt ?? updatedAt
    current.updatedAt = updatedAt
    jobs.set(id, current)
    return true
  }

  function snapshot() {
    const items = [...jobs.values()]
    // 终态排后面，进行中的排前面，其次按更新时间。
    items.sort((left, right) => {
      const leftTerminal = TERMINAL.has(left.state) ? 1 : 0
      const rightTerminal = TERMINAL.has(right.state) ? 1 : 0
      if (leftTerminal !== rightTerminal) return leftTerminal - rightTerminal
      return right.updatedAt - left.updatedAt
    })
    return { seq: lastSeq, updatedAt, jobs: items.map((job) => ({ ...job })) }
  }

  return {
    apply,
    snapshot,
    get seq() {
      return lastSeq
    },
    reset() {
      jobs.clear()
      jobSeq.clear()
      lastSeq = 0
      updatedAt = now()
    },
  }
}

module.exports = { parseSseChunk, createAggregator, TERMINAL }
