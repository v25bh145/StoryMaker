'use strict'

/**
 * 故事插件主模块。
 *
 * 职责：定位 Python、拉起/复用 `storydb serve`、把 HTTP+SSE 折成总线话题、保管设置。
 * 不做 UI 判断；窗口只通过总线拿数据。
 *
 * 崩溃边界：这里跑在 Electron 主进程里，未捕获异常会带走整个应用。所有异步入口都
 * 收敛成 `{code, message}`，浮动的 promise 一律挂 catch。
 */

const fs = require('node:fs/promises')
const { createHash, randomUUID } = require('node:crypto')
const http = require('node:http')
const path = require('node:path')
const { storyError, toPayload } = require('./lib/errors')
const { resolvePython } = require('./lib/python')
const { StoryService } = require('./lib/service')
const { parseSseChunk, createAggregator } = require('./lib/events')
const { createPublisher } = require('./lib/progress')
const { firstMarkdown } = require('./lib/artifacts')
const { completedSince } = require('./lib/completion')
const { jobOutputs } = require('./lib/job-outputs')
const { addProject, removeProject, encodeProjectId } = require('./lib/projects')
const { probePaths } = require('./lib/probe')
const {
  normalizeSettings,
  mergeSettings,
  buildEnv,
  jobModels,
  describe,
  publicView,
  providerChoices,
  redact,
  fetchModels,
} = require('./lib/settings')

const SETTINGS_KEY = 'settings'
const PROJECTS_KEY = 'projects'
const FLUSH_MS = 150
const SSE_RECONNECT_MS = 1_000
const DETAIL_TYPES = new Set([
  'entity', 'beat', 'relation', 'alias', 'fact', 'knowledge', 'timeline',
  'plotline', 'theme', 'world_rule', 'state_change', 'foreshadow', 'shot', 'scene', 'episode', 'manuscript',
])

const WRITE_LABELS = {
  'story.writeChapter': '保存稿件与正文',
  'story.mutateRows': '编辑故事数据',
  'story.deleteTableRow': '删除故事数据',
  'story.deleteTableRows': '批量删除故事数据',
  'story.saveRecord': '保存故事记录',
  'story.addAnnotation': '新增批注',
  'story.editAnnotation': '修改批注',
  'story.deleteAnnotation': '删除批注',
  'story.createRecord': '新增故事记录',
  'story.deleteRecord': '删除故事记录',
  'story.applyBeatSummary': '应用拍摘要变更',
  'story.applySeed': '从开场创建故事库',
  'story.applyGenerated': '应用故事生成结果',
  'story.mergeRecords': '合并故事记录',
  'story.saveTimeline': '保存轨道',
  'story.migrate': '迁移故事库',
  'story.review.save': '应用审阅修复',
}
const JOB_LABELS = {
  build_text: '导入文本建库', build_video: '导入视频建库', init_story: '创建故事库',
  video_add_episode: '追加新视频作为新章节', arrange: '编排故事库', template: '生成模板故事库', render: '更新正文统计',
}

function checkMemoryEdits(args, features = []) {
  if (Object.keys(args?.memory?.edits ?? {}).length && !features.includes('storyMemoryEdits')) {
    throw storyError('E_SERVE_TOO_OLD', '请更新 StoryDB 运行时以使用上下文修改。')
  }
}

function userDataDir(ctx) {
  if (typeof ctx.paths?.userData === 'string' && ctx.paths.userData) return ctx.paths.userData
  if (process.env.STORYMAKER_STORY_STATE_DIR) return process.env.STORYMAKER_STORY_STATE_DIR
  try {
    return require('electron').app.getPath('userData')
  } catch {
    return path.join(process.cwd(), '.storymaker-story')
  }
}

/**
 * 内置 python 运行时可能的根目录，按优先级排。
 *
 * - 显式覆盖：`STORYMAKER_STORY_RESOURCES`
 * - 打包后：`process.resourcesPath`（extraResources 的 `python` 落在它下面）
 * - 开发态：仓库根的 `resources`——本文件在 `plugins/story/`，上溯两级就是仓库根。
 *   不能用 `app.getAppPath()`：`pnpm start` 跑的是 `electron apps/shell`，appPath
 *   是 `apps/shell`，`<appPath>/resources` 指向不存在的目录。
 */
function appResourceRoots() {
  const roots = []
  if (process.env.STORYMAKER_STORY_RESOURCES) roots.push(process.env.STORYMAKER_STORY_RESOURCES)
  // 排查用：显式拒绝内置运行时，只认上面那个覆盖路径（测试也靠它制造「一个都没有」）。
  if (process.env.STORYMAKER_STORY_NO_BUNDLED === '1') return [...new Set(roots)]
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) roots.push(process.resourcesPath)
  roots.push(path.resolve(__dirname, '..', '..', 'resources'))
  return [...new Set(roots)]
}

module.exports = {
  activate(ctx) {
    const log = (...args) => ctx.log(...args)
    const stateDir = path.join(userDataDir(ctx), 'story')

    let settings = normalizeSettings(ctx.storage.get(SETTINGS_KEY))
    let projects = Array.isArray(ctx.storage.get(PROJECTS_KEY)) ? ctx.storage.get(PROJECTS_KEY) : []
    // 测试缝：e2e 没法驱动原生文件对话框，用环境变量预先放一本库进去。
    if (!projects.length && process.env.STORYMAKER_TEST_STORY_DB) {
      projects = addProject(projects, process.env.STORYMAKER_TEST_STORY_DB)
    }

    // UI 不自己编码项目标识：路径 → base64url 只在主模块算一次，回包里带上。
    const describeProjects = () =>
      projects.map((project) => ({ ...project, projectId: encodeProjectId(project.path) }))

    let pythonInfo = null
    let pythonError = null
    let healthCache = null
    let service = null
    let stream = null
    let streamRetry = null
    const handledJobs = new Set()
    const handledHistoryJobs = new Map()
    const projectHistory = new Map()
    const historySession = randomUUID().replaceAll('-', '')
    const historyRoute = (id) => `/api/history/${historySession}/${encodeURIComponent(id)}`
    const recordHistory = (id, label) => ctx.bus.request('main', 'history.story', { id, label })
    const recordJobHistory = (job) => {
      if (!job?.historyId || job.historySession !== historySession) return
      const existing = handledHistoryJobs.get(job.historyId)
      if (existing) return existing
      const pending = recordHistory(job.historyId, JOB_LABELS[job.kind] ?? '运行故事库任务').then(() => {
        if (job.dbPath) broadcastDbChanged(job.dbPath, [])
      }).catch((error) => {
        handledHistoryJobs.delete(job.historyId)
        log(`记录故事库历史失败：${safe(error.message)}`)
      })
      handledHistoryJobs.set(job.historyId, pending)
      return pending
    }
    const recordJobs = (jobs) => Promise.all((jobs ?? [])
      .filter((job) => job.historyId)
      .slice().sort((a, b) => String(a.finishedAt).localeCompare(String(b.finishedAt)))
      .map(recordJobHistory))

    function withHistory(api, label, features) {
      if (!label || !features?.includes('operationHistory')) return api
      const track = (method) => async (route, body, options) => {
        const result = await api[method](route, body, { ...options, historySession })
        if (result.historyId) await recordHistory(result.historyId, label)
        return result
      }
      return { ...api, post: track('post'), patch: track('patch'), del: track('del') }
    }

    async function updateProjects(next, label) {
      if (JSON.stringify(projects) === JSON.stringify(next)) return
      const id = `projects:${randomUUID()}`
      projectHistory.set(id, { before: projects, after: next })
      storeProjects(next)
      await recordHistory(id, label)
    }

    function storeProjects(next) {
      projects = next
      ctx.storage.set(PROJECTS_KEY, next)
      for (const window of ctx.windows.list()) {
        if (window.typeId !== 'story-settings') continue
        try {
          ctx.windows.send(window.id, 'story.projects.changed', {})
        } catch {
          // The window may close before the event is delivered.
        }
      }
    }
    // SSE 连上时会把历史作业当快照重放一遍；只有这个时刻之后完成的作业才算「刚完成」。
    const sessionStartedAt = Date.now()
    let creationRequest = null
    let disposed = false

    const aggregator = createAggregator()
    const safe = (text) => redact(text, settings)

    const serviceStateDir = () => {
      const custom = String(process.env.STORYMAKER_STORY_STATE_DIR ?? '').trim()
      return custom || stateDir
    }

    // ---------------------------------------------------------------- 事件流

    function stopStream() {
      clearTimeout(streamRetry)
      streamRetry = null
      const current = stream
      stream = null
      current?.destroy()
    }

    function reconnectStream(request) {
      if (disposed || stream !== request || !service?.client) return
      stream = null
      streamRetry = setTimeout(() => {
        streamRetry = null
        if (!disposed && service?.client) startStream(service.client)
      }, SSE_RECONNECT_MS)
    }

    function windowIds() {
      try {
        return ctx.windows
          .list()
          .filter((window) => window.typeId === 'story')
          .map((window) => window.id)
      } catch {
        return []
      }
    }

    function storyWindowIds() {
      try {
        return ctx.windows
          .list()
          .filter((window) => window.typeId === 'story' || window.typeId === 'story-graph' || window.typeId === 'story-detail')
          .map((window) => window.id)
      } catch {
        return []
      }
    }

    function broadcastDbChanged(dbPath, types) {
      for (const id of storyWindowIds()) {
        try {
          ctx.windows.send(id, 'story.dbChanged', { dbPath, types })
        } catch {
          // 窗口正在关。
        }
      }
    }

    const publisher = createPublisher({
      aggregator,
      flushMs: FLUSH_MS,
      emit: (snapshot) => {
        if (disposed) return
        for (const id of windowIds()) {
          try {
            ctx.windows.send(id, 'story.progress', snapshot)
          } catch (error) {
            log(`推送进度失败：${safe(error && error.message)}`)
          }
        }
        void handleCompleted(snapshot)
      },
    })

    function flushProgress() {
      if (disposed) return
      publisher.flushNow()
    }

    function scheduleFlush() {
      if (disposed) return
      publisher.publish()
    }

    /** 终态作业只处理一次：build 入库、render 打开产物、失败时给窗口一个提示。 */
    async function handleCompleted(snapshot) {
      for (const job of snapshot.jobs || []) {
        if (!['succeeded', 'failed', 'cancelled'].includes(job.state)) continue
        if (handledJobs.has(job.id)) continue
        handledJobs.add(job.id)
        if (job.state !== 'succeeded') continue
        // 启动/重连时 SSE 会重放最多 50 条历史作业；对历史作业做副作用会让每次开应用
        // 都重新打开上次渲染的 Markdown（用户关掉窗口也没用，作业历史还在）。
        if (!completedSince(job, sessionStartedAt)) continue
        try {
          if ((['build_text', 'build_video', 'init_story'].includes(job.kind) ||
            (job.kind === 'template' && job.result?.db_path)) && job.dbPath) {
            const dbPath = job.result?.db_path || job.dbPath
            storeProjects(addProject(projects, dbPath))
            notifyWindows('story.refresh', { reason: 'build', dbPath })
          } else {
            const outDir = job.result && typeof job.result.out_dir === 'string' ? job.result.out_dir : ''
            if (outDir) await openFirstRendered(job)
          }
        } catch (error) {
          log(`处理完成的作业 ${job.id} 失败：${safe(error && error.message)}`)
        }
      }
    }

    function notifyWindows(topic, payload) {
      for (const id of windowIds()) {
        try {
          ctx.windows.send(id, topic, payload)
        } catch {
          // 窗口正在关。
        }
      }
    }

    async function openFirstRendered(job) {
      const outDir = job.result && typeof job.result.out_dir === 'string' ? job.result.out_dir : ''
      if (!outDir) return
      const file = await firstMarkdown(outDir)
      if (!file) return
      const target = await fs.realpath(file)
      await ctx.bus.request('main', 'window.create', {
        typeId: 'markdown',
        params: { filePath: target },
        dedupeKey: `md:${target}`,
      })
    }


    function startStream(client) {
      stopStream()
      let buffer = ''
      const endpoint = `/api/events`
      const request = http.get(
        {
          host: '127.0.0.1',
          port: client.port,
          path: endpoint,
          headers: { Authorization: `Bearer ${client.token}`, Accept: 'text/event-stream' },
        },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume()
            log(`事件流被拒绝：HTTP ${response.statusCode}`)
            return
          }
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            const parsed = parseSseChunk(buffer + chunk)
            buffer = parsed.rest
            for (const event of parsed.events) {
              if (!aggregator.apply(event)) continue
              if (event.type === 'snapshot') void recordJobs(event.jobs)
              else void recordJobHistory(event)
              scheduleFlush()
            }
          })
          response.on('close', () => reconnectStream(request))
        },
      )
      request.on('error', (error) => {
        if (stream !== request) return
        log(`事件流断开：${safe(error && error.message)}`)
        reconnectStream(request)
      })
      stream = request
    }

    // ---------------------------------------------------------------- 服务

    function resolvePythonOnce() {
      if (pythonInfo) return pythonInfo
      if (pythonError) throw pythonError
      const env = { ...process.env }
      if (settings.pythonPath) env.STORYMAKER_STORY_PYTHON = settings.pythonPath
      try {
        pythonInfo = resolvePython({
          env,
          resourcesPaths: appResourceRoots(),
          checkStorydb: process.env.STORYMAKER_STORY_SKIP_IMPORT !== '1',
        })
        log(`Python：${pythonInfo.version}（${pythonInfo.source}）`)
        return pythonInfo
      } catch (error) {
        pythonError = error
        throw error
      }
    }

    function ensureService() {
      if (service) return service
      const python = resolvePythonOnce()
      service = new StoryService({
        python,
        stateDir: serviceStateDir(),
        env: buildEnv(settings),
        log,
        redact: safe,
        onStatus: (status) => {
          if (disposed) return
          try {
            ctx.bus.emit('type:story', 'story.service.changed', status)
          } catch (error) {
            log(`广播服务状态失败：${safe(error && error.message)}`)
          }
        },
        onClient: (client) => {
          startStream(client)
          flushProgress()
          void resumeInterrupted(client).catch((error) => log(`恢复任务失败：${safe(error.message)}`))
        },
      })
      return service
    }

    async function client() {
      const target = ensureService()
      const api = await target.ensure()
      // health 只为了给 UI 看 ffmpeg/ffprobe 与密钥状态，失败不影响主流程。
      void api
        .health()
        .then((payload) => {
          healthCache = {
            ffmpeg: Boolean(payload.ffmpeg),
            ffprobe: Boolean(payload.ffprobe),
            keys: payload.keys && typeof payload.keys === 'object' ? payload.keys : null,
          }
        })
        .catch(() => undefined)
      return api
    }

    function statusPayload() {
      const base = service ? service.status() : { state: 'idle', port: 0, version: '', schema: 0, restarts: 0, error: null }
      const python = pythonInfo
        ? { ok: true, version: pythonInfo.version, source: pythonInfo.source, command: pythonInfo.command }
        : pythonError
          ? { ok: false, error: toPayload(pythonError) }
          : { ok: null }
      return {
        ok: true,
        status: base,
        python,
        settings: publicView(settings),
        modelProviders: providerChoices(),
        settingsText: describe(settings),
        debug: { fake: process.env.STORYMAKER_TEST_STORY_FAKE === '1' },
        video: healthCache,
        projects: describeProjects(),
      }
    }

    // ---------------------------------------------------------------- 总线

    const handle = (topic, fn) => {
      ctx.bus.onRequest(topic, async (payload) => {
        try {
          return await fn(payload && typeof payload === 'object' ? payload : {})
        } catch (error) {
          const shaped = toPayload(error)
          log(`${topic} 失败：${shaped.code} ${safe(shaped.message)}`)
          throw Object.assign(new Error(shaped.message), { code: shaped.code, details: shaped.details })
        }
      })
    }

    const projectPath = (payload) => {
      if (typeof payload.path === 'string' && payload.path) return payload.path
      throw storyError('E_INVALID', '缺少项目路径')
    }

    handle('story.service.status', async () => {
      if (!pythonInfo && !pythonError) {
        try {
          resolvePythonOnce()
        } catch {
          // 状态里会带错误码，不在这里抛。
        }
      }
      // 开窗即预热：状态是 UI 的第一帧，顺手把守护进程拉起来，别等用户点项目才冷启动。
      if (pythonInfo && !disposed) {
        void client().catch((error) => {
          log(`预热故事服务失败：${safe(error && error.message)}`)
        })
      }
      return statusPayload()
    })

    // 已有 storyDB MCP 客户端用：只报「此刻能不能用」，探测本身绝不拉起守护进程——否则一次
    // 对话开场就会把 400MB 的运行时拽起来。
    handle('story.mcp.endpoint', async () => {
      const info = service ? service.endpoint() : null
      if (!info) {
        const state = service ? service.status().state : 'idle'
        return { ok: false, reason: state === 'running' ? '故事服务正在启动' : `故事服务状态：${state}` }
      }
      return {
        ok: true,
        name: 'story',
        url: `http://127.0.0.1:${info.port}/mcp`,
        port: info.port,
        headers: [{ name: 'Authorization', value: `Bearer ${info.token}` }],
      }
    })

    handle('story.service.retry', async () => {
      pythonError = null
      pythonInfo = null
      if (service) {
        const previous = service
        service = null
        await previous.stop().catch(() => {})
      }
      stopStream()
      aggregator.reset()
      const target = ensureService()
      await target.ensure()
      return statusPayload()
    })

    handle('story.settings.models', (payload) => fetchModels(settings, payload))
    handle('story.settings.get', async () => statusPayload())

    handle('story.settings.set', async (payload) => {
      const next = mergeSettings(settings, payload.settings ?? payload)
      if (JSON.stringify(next) === JSON.stringify(settings)) return { ok: true, settings: publicView(settings), settingsText: describe(settings) }
      const restart = next.pythonPath !== settings.pythonPath || next.port !== settings.port
      if (!restart && next.maxWorkers !== settings.maxWorkers && service?.client) {
        await service.client.post('/api/jobs/concurrency', { maxWorkers: next.maxWorkers })
      }
      if (service && !restart) service.env = buildEnv(next)
      ctx.storage.set(SETTINGS_KEY, next)
      settings = next
      if (restart) {
        if (service) {
          const previous = service
          service = null
          stopStream()
          await previous.stop().catch(() => {})
        }
        pythonError = null
        pythonInfo = null
      }
      return { ok: true, settings: publicView(settings), settingsText: describe(settings) }
    })

    handle('story.projects.list', async () => ({ ok: true, projects: describeProjects() }))

    handle('story.projects.add', async (payload) => {
      const target = projectPath(payload)
      let real
      try {
        real = await fs.realpath(target)
      } catch {
        throw storyError('E_NOT_FOUND', `打不开这个文件：${target}`, { path: target })
      }
      const [probe] = await probePaths(resolvePythonOnce(), [real])
      if (!probe || probe.kind !== 'story') {
        throw storyError('E_INVALID', '这个文件不是 storyDB 故事库', { path: real, probe })
      }
      await updateProjects(addProject(projects, real), '添加故事库到项目列表')
      return { ok: true, projects: describeProjects(), probe }
    })

    handle('story.projects.remove', async (payload) => {
      await updateProjects(removeProject(projects, projectPath(payload)), '从项目列表移除故事库')
      return { ok: true, projects: describeProjects() }
    })

    async function ensureApiV2() {
      const api = await client()
      const health = await api.health()
      if (Number(health?.apiVersion) < 2) {
        throw storyError('E_SERVE_TOO_OLD', '故事服务版本过旧，请升级 storyDB 后重试', {
          hint: '需要 apiVersion>=2（schema/rows/records/graph/search/probe/stats）',
          apiVersion: health?.apiVersion ?? null,
        })
      }
      return { api, health }
    }

    async function resolveStoryDb(payload = {}) {
      let target = typeof payload.dbPath === 'string' && payload.dbPath
        ? payload.dbPath
        : typeof payload.path === 'string' && payload.path
          ? payload.path
          : ''
      if (!target && payload.pickDb !== true && projects[0]?.path) target = projects[0].path
      if (!target) {
        const files = await ctx.bus.request('main', 'dialog.openFile', {
          title: '打开故事库',
          filters: [{ name: 'storyDB 故事库', extensions: ['db'] }],
        }, { timeoutMs: 5 * 60_000 })
        target = (Array.isArray(files) ? files : []).find((file) => /\.db$/i.test(file)) || ''
      }
      if (!target) throw storyError('E_INVALID', '没有选择故事库')
      const real = await fs.realpath(target)
      const [probe] = await probePaths(resolvePythonOnce(), [real])
      if (!probe || probe.kind !== 'story') {
        throw storyError('E_INVALID', '这个文件不是 storyDB 故事库', { path: real, probe })
      }
      return real
    }

    async function openGraphWindow(payload = {}) {
      const dbPath = await resolveStoryDb(payload)
      const focus = payload.focus && typeof payload.focus === 'object' ? payload.focus : null
      const generation = payload.generation === true ? { jobId: typeof payload.jobId === 'string' ? payload.jobId : '' } : null
      const result = await ctx.bus.request('main', 'window.create', {
        typeId: 'story-graph',
        title: path.basename(dbPath),
        params: { dbPath, focus, generation },
        dedupeKey: `story-graph:${dbPath}`,
      })
      storeProjects(addProject(projects, dbPath))
      if (!result.created && (focus || generation)) {
        try {
          if (focus) ctx.windows.send(result.tabId, 'story.focus', focus)
          if (generation) ctx.windows.send(result.tabId, 'story.generation', generation)
        } catch {
          // 窗口可能已经关了。
        }
      }
      if (!result.created) {
        try {
          await ctx.windows.focus(result.tabId)
        } catch {
          // ignore
        }
      }
      return { ok: true, windowId: result.tabId || result.id, groupId: result.id, created: result.created !== false, dbPath }
    }

    async function openDetailWindow(payload = {}) {
      const type = String(payload.type || '')
      if (!DETAIL_TYPES.has(type)) throw storyError('E_INVALID', `未知节点类型：${type || '(空)'}`)
      const dbPath = await resolveStoryDb(payload)
      const id = payload.id == null ? null : Number(payload.id)
      const draft = payload.draft === true
      if (!draft && (!Number.isInteger(id) || id < 0)) throw storyError('E_INVALID', '缺少节点 id')
      const parentFields = { episode: 'manuscript_id', scene: 'episode_id', shot: 'scene_id' }
      const parentId = payload.initial?.[parentFields[type]]
      const key = draft ? (Number.isInteger(parentId) ? `draft:${parentId}` : 'draft') : String(id)
      const groups = await ctx.bus.request('main', 'window.query', {
        typeId: 'story-graph', dedupeKey: `story-graph:${dbPath}`,
      })
      const groupId = groups?.at(-1)?.id ?? (await openGraphWindow({ dbPath })).groupId
      const result = await ctx.bus.request('main', 'window.create', {
        typeId: 'story-detail',
        groupId,
        title: path.basename(dbPath),
        params: { dbPath, type, id: draft ? null : id, draft, ...(payload.initial && typeof payload.initial === 'object' ? { initial: payload.initial } : {}) },
        dedupeKey: `story-detail:${dbPath}:${type}:${key}`,
      })
      if (!result.created) {
        try {
          await ctx.windows.focus(result.tabId)
        } catch {
          // ignore
        }
      }
      return { ok: true, windowId: result.tabId || result.id, groupId: result.id, created: result.created !== false, dbPath }
    }

    const read = (topic, builder) =>
      handle(topic, async (payload) => {
        const target = projectPath(payload)
        const api = await client()
        // UI 可以只给路径：标识在这儿现算，省得每个面板都记着带 projectId。
        const encoded = payload.projectId || encodeProjectId(target)
        return builder(api, encoded, payload, target)
      })

    handle('story.history.apply', async (payload) => {
      const { id, direction } = payload
      const projectEdit = projectHistory.get(id)
      if (projectEdit) {
        storeProjects(projectEdit[direction === 'undo' ? 'before' : 'after'])
        notifyWindows('story.refresh', { reason: 'history' })
        return { ok: true }
      }
      const api = await client()
      const result = await api.post(`${historyRoute(id)}/${direction}`, {})
      if (result.created) {
        storeProjects(result.exists ? addProject(projects, result.path) : removeProject(projects, result.path))
        notifyWindows('story.refresh', { reason: 'history', dbPath: result.path })
      }
      broadcastDbChanged(result.path, [])
      return result
    })
    handle('story.history.drop', async ({ id }) => {
      if (projectHistory.delete(id)) return { ok: true }
      const api = await client()
      return api.del(historyRoute(id))
    })

    handle('story.service.ensure', async () => {
      const { health } = await ensureApiV2()
      return { ok: true, health, status: statusPayload() }
    })

    handle('story.openGraph', openGraphWindow)
    handle('story.openDetail', openDetailWindow)
    const openNewProject = async () => ({ ok: true, windowId: await ctx.windows.open('story-new') })
    handle('story.openNewProject', openNewProject)

    handle('story.probePaths', async (payload) => {
      const paths = Array.isArray(payload.paths) ? payload.paths.filter((item) => typeof item === 'string' && item) : []
      if (!paths.length) return { ok: true, results: [] }
      return { ok: true, results: await probePaths(resolvePythonOnce(), paths) }
    })

    const v2 = (topic, fn) =>
      handle(topic, async (payload) => {
        const target = projectPath(payload)
        const { api, health } = await ensureApiV2()
        const encoded = payload.projectId || encodeProjectId(target)
        return fn(withHistory(api, WRITE_LABELS[topic], health.features), encoded, payload, target, health)
      })

    // Workspace files stay outside SQLite. Serialise replacements so a slow write
    // cannot supersede a newer edit, including when the tab is being closed.
    const workspaceDir = path.join(serviceStateDir(), 'writing')
    const workspaceFile = async payload => path.join(workspaceDir, createHash('sha256').update(await fs.realpath(projectPath(payload))).digest('hex') + '.json')
    let writes = Promise.resolve()
    handle('story.workspaceRead', async payload => {
      await writes
      try { return JSON.parse(await fs.readFile(await workspaceFile(payload), 'utf8')) }
      catch (error) { if (error.code === 'ENOENT') return null; throw error }
    })
    handle('story.workspaceSave', payload => {
      const next = writes.then(async () => {
        const file = await workspaceFile(payload)
        await fs.mkdir(workspaceDir, { recursive: true })
        const temp = file + '.' + randomUUID()
        try {
          await fs.writeFile(temp, JSON.stringify(payload.workspace), { mode: 0o600 })
          await fs.rename(temp, file)
        } finally { await fs.rm(temp, { force: true }).catch(() => {}) }
        return { ok: true }
      })
      writes = next.catch(() => {})
      return next
    })
    handle('story.shortcuts', () => ctx.storage.get('writingShortcuts') ?? {})
    handle('story.setShortcuts', ({ keys }) => {
      ctx.storage.set('writingShortcuts', keys)
      notifyWindows('story.shortcutsChanged', keys)
      return keys
    })
    v2('story.library', (api, id) => api.get(`/api/projects/${id}/writing`))
    v2('story.chapterRevision', (api, id) => api.post(`/api/projects/${id}/writing`, { action: 'preview' }))
    v2('story.writeChapter', async (api, id, payload, target) => {
      const result = await api.post(`/api/projects/${id}/writing`, payload.body)
      broadcastDbChanged(target, [])
      return result
    })
    v2('story.schema', (api, id) => api.get(`/api/projects/${id}/schema`))
    v2('story.rows', (api, id, payload) =>
      api.get(`/api/projects/${id}/tables/${encodeURIComponent(String(payload.table || ''))}/rows`, {
        query: {
          limit: payload.limit,
          offset: payload.offset,
          order: payload.order,
          dir: payload.dir,
          filters: Array.isArray(payload.filters) ? JSON.stringify(payload.filters) : payload.filters,
        },
      }),
    )
    v2('story.mutateRows', async (api, id, payload, target) => {
      if (!payload.table) throw storyError('E_INVALID', '缺少 table')
      const result = await api.post(
        `/api/projects/${id}/tables/${encodeURIComponent(String(payload.table))}/mutate`,
        payload.body ?? payload,
      )
      broadcastDbChanged(target, [payload.table])
      return result
    })
    v2('story.tableDeletePlan', (api, id, payload) =>
      api.get(`/api/projects/${id}/tables/${encodeURIComponent(String(payload.table || ''))}/${encodeURIComponent(String(payload.pk || ''))}/delete-plan`),
    )
    v2('story.deleteTableRow', async (api, id, payload, target) => {
      const result = await api.del(`/api/projects/${id}/tables/${encodeURIComponent(String(payload.table || ''))}/${encodeURIComponent(String(payload.pk || ''))}`, payload.body ?? { actions: [] })
      broadcastDbChanged(target, [payload.table])
      return result
    })
    v2('story.deleteTableRows', async (api, id, payload, target, health) => {
      const table = encodeURIComponent(String(payload.table || ''))
      if (health.features?.includes('operationHistory')) {
        await api.post(`/api/projects/${id}/tables/${table}/delete-rows`, { rows: payload.rows })
      } else {
        for (const { pk, actions } of payload.rows) {
          await api.del(`/api/projects/${id}/tables/${table}/${encodeURIComponent(pk)}`, { actions })
        }
      }
      broadcastDbChanged(target, [payload.table])
      return { ok: true }
    })
    v2('story.graph', (api, id, payload) =>
      api.get(`/api/projects/${id}/graph`, {
        query: {
          types: Array.isArray(payload.types) ? payload.types.join(',') : payload.types,
          edgeTypes: Array.isArray(payload.edgeTypes) ? payload.edgeTypes.join(',') : payload.edgeTypes,
        },
      }),
    )
    v2('story.search', (api, id, payload) =>
      api.get(`/api/projects/${id}/search`, {
        query: {
          q: payload.q,
          scope: payload.scope,
          types: Array.isArray(payload.types) ? payload.types.join(',') : payload.types,
          limit: payload.limit,
          all: payload.all ? 1 : undefined,
        },
      }),
    )
    v2('story.stats', (api, id) => api.get(`/api/projects/${id}/stats`))

    const recordPath = (id, payload) => {
      const type = String(payload.type || '')
      if (!DETAIL_TYPES.has(type)) throw storyError('E_INVALID', `未知节点类型：${type || '(空)'}`)
      if (payload.id == null || !Number.isInteger(Number(payload.id))) throw storyError('E_INVALID', '缺少节点 id')
      return `/api/projects/${id}/records/${type}/${Number(payload.id)}`
    }

    v2('story.annotations', (api, id, _payload, _target, health) => health.features?.includes('storyAnnotations')
      ? api.get(`/api/projects/${id}/annotations`) : { annotations: [] })
    for (const [topic, action] of Object.entries({
      addAnnotation: 'add', editAnnotation: 'edit', deleteAnnotation: 'delete', clearAnnotations: 'clear',
    })) {
      v2(`story.${topic}`, async (api, id, payload, target, health) => {
        if (!health.features?.includes('storyAnnotations')) throw storyError('E_SERVE_TOO_OLD', '请更新 StoryDB 运行时以使用批注。')
        const result = await api.post(`/api/projects/${id}/annotations/${action}`, payload.body)
        if (result.discardedHistory?.length) await ctx.bus.request('main', 'history.discardStory', { ids: result.discardedHistory })
        broadcastDbChanged(target, ['annotation'])
        return result
      })
    }

    v2('story.record', (api, id, payload) => api.get(recordPath(id, payload)))
    v2('story.saveRecord', async (api, id, payload) => {
      const result = await api.post(`${recordPath(id, payload)}/save`, payload.body ?? payload)
      broadcastDbChanged(payload.path, [payload.type])
      return result
    })
    v2('story.createRecord', async (api, id, payload) => {
      const type = String(payload.type || '')
      if (!DETAIL_TYPES.has(type)) throw storyError('E_INVALID', `未知节点类型：${type || '(空)'}`)
      const result = await api.post(`/api/projects/${id}/records/${type}`, payload.body ?? payload)
      broadcastDbChanged(payload.path, [type])
      return result
    })
    v2('story.applyBeatSummary', async (api, id, payload, target) => {
      const result = await api.post(`/api/projects/${id}/beat-summary/apply`, { jobId: payload.jobId, edits: payload.edits })
      broadcastDbChanged(target, ['beat'])
      return result
    })
    v2('story.memory', (api, id, payload, _target, health) => {
      checkMemoryEdits(payload.args, health.features)
      return api.post(`/api/projects/${id}/memory`, payload.args)
    })
    v2('story.applySeed', async (api, id, payload, target) => {
      const result = await api.post(`/api/projects/${id}/story-seed/apply`, {
        jobId: payload.jobId, confirm: payload.confirm, index: payload.index, opening: payload.opening,
      })
      storeProjects(addProject(projects, target))
      broadcastDbChanged(target, [])
      return result
    })
    v2('story.applyGenerated', async (api, id, payload, target, health) => {
      if (!health.features?.includes('storyBeatPlacement')) {
        throw storyError('E_SERVE_TOO_OLD', '当前故事服务仍使用旧运行时。请运行 npm run build 并重启应用后重新预览。')
      }
      const result = await api.post(`/api/projects/${id}/story-generate/apply`, { jobId: payload.jobId, confirm: payload.confirm, edits: payload.edits, selected: payload.selected })
      broadcastDbChanged(target, [])
      return result
    })
    v2('story.mergeRecords', async (api, id, payload, target) => {
      const type = String(payload.type || '')
      if (!DETAIL_TYPES.has(type)) throw storyError('E_INVALID', '未知节点类型')
      const result = await api.post(`/api/projects/${id}/merge-records/${type}`, payload.body)
      if (!payload.body?.preview) broadcastDbChanged(target, [type])
      return result
    })
    v2('story.timeline', (api, id, payload) =>
      api.get(`/api/projects/${id}/timeline/${encodeURIComponent(String(payload.episodeId))}`))
    v2('story.saveTimeline', async (api, id, payload, target) => {
      const result = await api.post(`/api/projects/${id}/timeline/${encodeURIComponent(String(payload.episodeId))}`, { changes: payload.changes })
      broadcastDbChanged(target, ['beat', 'scene', 'shot'])
      return result
    })
    v2('story.deletePlan', (api, id, payload) => api.get(`${recordPath(id, payload)}/delete-plan`))
    v2('story.deleteRecord', async (api, id, payload) => {
      const result = await api.del(recordPath(id, payload), payload.body ?? payload)
      broadcastDbChanged(payload.path, [payload.type])
      return result
    })

    const taskList = async (payload = {}) => {
      const { api } = await ensureApiV2()
      const result = await api.get('/api/jobs', {
        query: {
          offset: payload.offset,
          limit: payload.limit,
          q: payload.q,
          state: payload.state,
        },
      })
      await recordJobs(result.jobs)
      return result
    }
    const taskDetail = async (payload = {}) => {
      if (!payload.id) throw storyError('E_INVALID', '缺少任务 id')
      const { api } = await ensureApiV2()
      const result = await api.get(`/api/jobs/${encodeURIComponent(String(payload.id))}`)
      await recordJobHistory(result.job)
      return { job: { ...result.job, outputs: jobOutputs(result.job) } }
    }
    const taskLogs = async (payload = {}) => {
      if (!payload.id) throw storyError('E_INVALID', '缺少任务 id')
      const { api } = await ensureApiV2()
      return api.get(`/api/jobs/${encodeURIComponent(String(payload.id))}/logs`, {
        query: { tail: payload.tail ?? 200 },
      })
    }
    const taskCancel = async (payload = {}) => {
      if (!payload.id) throw storyError('E_INVALID', '缺少任务 id')
      const { api } = await ensureApiV2()
      return api.post(`/api/jobs/${encodeURIComponent(String(payload.id))}/cancel`, {})
    }

    async function resumeInterrupted(api) {
      let offset = 0
      const pending = []
      for (;;) {
        const { jobs, total } = await api.get('/api/jobs', { query: { state: 'paused', limit: 100, offset } })
        pending.push(...jobs.filter((job) => job.autoResume))
        offset += jobs.length
        if (!jobs.length || offset >= total) break
      }
      for (const job of pending.reverse()) {
        try {
          await api.post(`/api/jobs/${job.id}/resume`, { models: jobModels(settings) })
        } catch (error) {
          log(`未能继续任务 ${job.id}：${safe(error.message)}`)
        }
      }
    }

    const taskControl = (action) => async (payload = {}) => {
      if (!payload.id) throw storyError('E_INVALID', '缺少任务 id')
      const api = await client()
      return api.post(`/api/jobs/${encodeURIComponent(String(payload.id))}/${action}`,
        action === 'resume' ? { models: jobModels(settings) } : {})
    }
    for (const action of ['pause', 'resume']) {
      handle(`story.tasks.${action}`, taskControl(action))
      handle(`tasks.${action}`, taskControl(action))
    }

    handle('story.tasks.list', taskList)
    handle('story.tasks.detail', taskDetail)
    handle('story.tasks.logs', taskLogs)
    handle('story.tasks.cancel', taskCancel)
    handle('tasks.list', taskList)
    handle('tasks.detail', taskDetail)
    handle('tasks.logs', taskLogs)
    handle('tasks.cancel', taskCancel)

    read('story.overview', (api, id) => api.get(`/api/projects/${id}/overview`))
    read('story.entities', (api, id, payload) =>
      api.get(`/api/projects/${id}/entities`, {
        query: { kind: payload.kind, after: payload.after, limit: payload.limit },
      }),
    )
    read('story.entity', (api, id, payload) => api.get(`/api/projects/${id}/entities/${payload.entityId}`))
    read('story.plotlines', (api, id) => api.get(`/api/projects/${id}/plotlines`))
    read('story.beats', (api, id, payload) =>
      api.get(`/api/projects/${id}/beats`, { query: { after: payload.after, limit: payload.limit } }),
    )
    read('story.manuscripts', (api, id) => api.get(`/api/projects/${id}/manuscripts`))
    read('story.manuscript', (api, id, payload) => {
      if (!Number.isInteger(payload.manuscriptId)) throw storyError('E_INVALID', '缺少 manuscriptId')
      return api.get(`/api/projects/${id}/manuscripts/${payload.manuscriptId}`)
    })
    read('story.shots', (api, id, payload) =>
      api.get(`/api/projects/${id}/shots`, { query: { sceneId: payload.sceneId } }),
    )
    read('story.review', (api, id, payload) =>
      api.get(`/api/projects/${id}/review`, {
        query: { issue: payload.issue, after: payload.after, limit: payload.limit, paged: payload.paged, severity: payload.severity, source: payload.source, q: payload.q },
      }),
    )

    read('story.review.summary', (api, id, payload) => api.get(`/api/projects/${id}/review/summary`, { query: { source: payload.source } }))

    // 渲染产物用 Markdown 窗口打开；dedupeKey 让同一个文件只开一个标签。
    handle('story.render.open', async (payload) => {
      const file = typeof payload.file === 'string' ? payload.file : ''
      if (!file) throw storyError('E_INVALID', '缺少 file')
      const target = await fs.realpath(file)
      const window = await ctx.bus.request('main', 'window.create', {
        typeId: 'markdown',
        params: { filePath: target },
        dedupeKey: `md:${target}`,
      })
      return { ok: true, windowId: window.id }
    })

    handle('story.migrate', async (payload) => {
      const encoded = payload.projectId || encodeProjectId(projectPath(payload))
      const { api, health } = await ensureApiV2()
      const result = await withHistory(api, WRITE_LABELS['story.migrate'], health.features).post(`/api/projects/${encoded}/migrate`, { confirm: true }, { timeoutMs: 60_000 })
      if (typeof payload.path === 'string') broadcastDbChanged(payload.path, [])
      return result
    })

    handle('story.review.save', async (payload) => {
      const encoded = payload.projectId || encodeProjectId(projectPath(payload))
      if (!encoded) throw storyError('E_INVALID', '缺少 projectId')
      const { api, health } = await ensureApiV2()
      const result = await withHistory(api, WRITE_LABELS['story.review.save'], health.features).patch(`/api/projects/${encoded}/review`, payload.patch ?? payload.body ?? payload)
      if (typeof payload.path === 'string') broadcastDbChanged(payload.path, [])
      return result
    })

    /** 把发起参数补全：库路径能从源文件推出来就不烦用户。 */
    function jobRequest(payload) {
      const kind = String(payload.kind ?? '')
      const args = { ...(payload.args ?? {}) }
      if (typeof args.source === 'string' && args.source && !args.db_path && !payload.dbPath && !payload.path) {
        args.db_path = args.source.replace(/\.(md|txt)$/i, '') + '.db'
      }
      const outputField = kind === 'render' ? 'out_dir' : kind === 'template' ? 'out_db' : null
      if (outputField && (typeof args[outputField] !== 'string' || !path.isAbsolute(args[outputField]))) {
        throw storyError('E_INVALID', '请先选择输出位置')
      }
      if (kind === 'arrange' && !args.mode) args.mode = 'text'
      const dbPath = payload.dbPath || payload.path || args.db_path || args.template_db
      if (!dbPath) throw storyError('E_INVALID', '缺少库路径')
      if (!args.db_path) args.db_path = dbPath
      return { kind, dbPath, args }
    }

    async function skillInstructions(paths) {
      if (!Array.isArray(paths) || paths.length === 0) return ''
      if (paths.length > 8) throw storyError('E_INVALID', '最多选择 8 项技能')
      const values = []
      let size = 0
      for (const file of new Set(paths)) {
        if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(md|txt)$/i.test(file)) {
          throw storyError('E_INVALID', '请选择 Markdown 或纯文本技能文件')
        }
        const stat = await fs.stat(file)
        size += stat.size
        if (!stat.isFile() || size > 96 * 1024) throw storyError('E_INVALID', '技能文件合计不能超过 96 KB')
        const content = await fs.readFile(file, 'utf8')
        values.push(`### ${path.basename(path.dirname(file))} / ${path.basename(file)}\n${content}`)
      }
      return values.join('\n\n')
    }

    async function startJob(payload) {
      const request = jobRequest(payload)
      const instructions = await skillInstructions(payload.skillPaths)
      if (instructions) request.args.skill_instructions = instructions
      const api = await client()
      const features = (await api.health()).features ?? []
      checkMemoryEdits(request.args, features)
      if (request.kind === 'story_generate' && request.args.mode !== 'reply' && !features.includes('storyBeatPlacement')) {
        throw storyError('E_SERVE_TOO_OLD', '当前故事服务仍使用旧运行时。请运行 npm run build 并重启应用。')
      }
      if (request.kind === 'story_generate' && request.args.mode === 'reply' && !features.includes('storyAssistantReplies')) {
        throw storyError('E_SERVE_TOO_OLD', '请更新 StoryDB 运行时以使用仅回答模式。')
      }
      if (Array.isArray(request.args.references) && request.args.references.some((ref) => ref?.type === 'annotation')
          && !features.includes('storyAnnotations')) {
        throw storyError('E_SERVE_TOO_OLD', '请更新 StoryDB 运行时以引用批注。')
      }
      const feature = { story_seed: 'storySeedGraph', continuity: 'continuityReview' }[request.kind]
      if (feature && !features.includes(feature)) throw storyError('E_SERVE_TOO_OLD', '请更新 StoryDB 运行时以运行此任务。')
      const models = jobModels(settings)
      if (request.kind !== 'build_video' && request.kind !== 'video_add_episode') delete models.vlm
      if (request.kind === 'init_story' || request.kind === 'fake') delete models.llm
      if (!features.includes('jobModelConfig') && (Object.keys(models).length || request.kind === 'story_generate')) {
        throw storyError('E_SERVE_TOO_OLD', '当前 storyDB 运行时缺少任务模型配置接口，请升级运行时。')
      }
      const result = await api.post(
        '/api/jobs',
        { kind: request.kind, dbPath: request.dbPath, args: request.args, models },
        { timeoutMs: 15_000, historySession: features.includes('operationHistory') ? historySession : undefined },
      )
      aggregator.apply({
        type: 'queued',
        jobId: result.job?.id,
        kind: result.job?.kind,
        dbPath: result.job?.dbPath,
      })
      scheduleFlush()
      return result
    }

    handle('story.jobs.start', startJob)
    const createProject = async (payload) => {
      if (payload.kind === 'story_seed') {
        const args = { kind: payload.args?.kind, prompt: payload.args?.prompt, opening_count: payload.args?.opening_count, creation_id: payload.requestId }
        return startJob({ ...payload, dbPath: path.join(serviceStateDir(), 'opening-preview.db'), args })
      }
      const output = path.resolve(String(payload.dbPath || ''))
      if (!payload.dbPath || !/\.db$/i.test(output)) throw storyError('E_INVALID', '请选择 .db 保存位置')
      if (!['init_story', 'build_text', 'build_video', 'template'].includes(payload.kind)) throw storyError('E_INVALID', '未知建库方式')
      try {
        await fs.lstat(output)
        throw storyError('E_INVALID', '保存位置已有文件，请选择新的路径')
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause
      }
      const args = { ...payload.args, overwrite: false }
      const templateAction = payload.kind === 'template'
        ? (payload.args?.action === 'abstract' ? 'abstract' : 'instantiate')
        : null
      if (templateAction === 'abstract') {
        if (typeof args.db_path !== 'string' || !path.isAbsolute(args.db_path)) {
          throw storyError('E_INVALID', '请选择要抽取模板的故事库')
        }
        args.action = 'abstract'
        args.out_db = output
      } else {
        args.db_path = output
      }
      if (payload.kind === 'build_text' && !args.work_dir) {
        const cacheId = createHash('sha256').update(JSON.stringify([output, args.source])).digest('hex')
        args.work_dir = path.join(serviceStateDir(), 'import-cache', cacheId)
      }
      if (templateAction === 'instantiate') {
        args.action = 'instantiate'
        args.out_db = output
      }
      if (typeof payload.requestId === 'string') args.creation_id = payload.requestId
      return startJob({ ...payload, dbPath: output, args })
    }
    handle('story.createProject', (payload) => {
      if (creationRequest && creationRequest.id === payload.requestId) return creationRequest.result
      const result = createProject(payload)
      if (typeof payload.requestId === 'string') creationRequest = { id: payload.requestId, result }
      return result
    })
    handle('story.creationStatus', async ({ requestId }) => {
      if (typeof requestId !== 'string' || !requestId) throw storyError('E_INVALID', '缺少创建请求')
      if (creationRequest?.id === requestId) return creationRequest.result
      const api = await client()
      const { jobs } = await api.get('/api/jobs', { query: { limit: 200 } })
      const job = jobs?.find((item) => item.args?.creation_id === requestId)
      if (!job) throw storyError('E_NOT_FOUND', '没有找到这次建库任务')
      return { job }
    })

    // 测试缝：e2e 用假作业验进度/取消，不必真调模型。没开开关就拒绝。
    handle('story.debug.fake', async (payload) => {
      if (process.env.STORYMAKER_TEST_STORY_FAKE !== '1') {
        throw storyError('E_INVALID', '未开启假作业（STORYMAKER_TEST_STORY_FAKE）')
      }
      return startJob({
        kind: 'fake',
        dbPath: (projects[0] && projects[0].path) || path.join(serviceStateDir(), 'fake.db'),
        args: {
          steps: Number(payload.steps ?? 5),
          sleep: Number(payload.sleep ?? 0.2),
          noise: payload.noise === true,
          fail: payload.fail === true,
          out_dir: typeof payload.out_dir === 'string' ? payload.out_dir : undefined,
        },
      })
    })

    handle('story.jobs.list', async () => {
      const api = await client()
      const result = await api.get('/api/jobs', { query: { limit: 50 } })
      await recordJobs(result.jobs)
      return result
    })

    handle('story.jobs.cancel', async (payload) => {
      if (!payload.jobId) throw storyError('E_INVALID', '缺少 jobId')
      const api = await client()
      return api.post(`/api/jobs/${payload.jobId}/cancel`, {})
    })

    handle('story.progress.snapshot', async () => ({ ok: true, snapshot: aggregator.snapshot() }))

    handle('story.service.health', async () => {
      const api = await client()
      const payload = await api.health()
      healthCache = {
        ffmpeg: Boolean(payload.ffmpeg),
        ffprobe: Boolean(payload.ffprobe),
        keys: payload.keys && typeof payload.keys === 'object' ? payload.keys : null,
      }
      return payload
    })

    // 视频作业的两个入口：源文件 → 库。db 存在与否、追加哪一集由 UI 决定。
    handle('story.video.start', async (payload) => {
      const kind = String(payload.kind ?? '')
      if (kind !== 'build_video' && kind !== 'video_add_episode') {
        throw storyError('E_INVALID', `不是视频作业：${kind}`)
      }
      const source = String(payload.source ?? '')
      if (!source) throw storyError('E_INVALID', '缺少视频文件')
      if (kind === 'video_add_episode' && payload.manuscriptId == null) {
        throw storyError('E_INVALID', '追加新视频作为新章节要先选一本稿件')
      }
      const args = {
        source,
        db_path: payload.dbPath,
        ...(payload.args ?? {}),
      }
      if (kind === 'video_add_episode') args.manuscript_id = Number(payload.manuscriptId)
      return startJob({ kind, dbPath: payload.dbPath, args })
    })

    // ---------------------------------------------------------------- 命令

    ctx.bus.onRequest('command.execute', async (payload = {}) => {
      try {
        if (payload.commandId === 'story.openGraph') {
          return await openGraphWindow(payload.args || {})
        }
        if (payload.commandId === 'story.openDetail') {
          return await openDetailWindow(payload.args || {})
        }
        if (payload.commandId === 'story.open') {
          return await openGraphWindow(payload.args || {})
        }
        if (payload.commandId === 'story.settings') {
          return await ctx.bus.request('main', 'settings.open', { section: 'story-settings' })
        }
        if (payload.commandId === 'story.newProject') return await openNewProject()
        return { ok: false }
      } catch (error) {
        const shaped = toPayload(error)
        log(`命令 ${payload.commandId} 失败：${shaped.code} ${safe(shaped.message)}`)
        return { ok: false, error: shaped }
      }
    })

    // 窗口起来后主动补一次快照（总线的就绪缓冲只有 10s、不持久化）。
    ctx.windows.onCreated((window) => {
      if (window.typeId !== 'story-graph') return
      flushProgress()
    })

    ctx.onDispose(async () => {
      disposed = true
      stopStream()
      if (service) {
        try {
          await service.stop()
        } catch (error) {
          log(`停止故事服务失败：${safe(error && error.message)}`)
        }
      }
      await fs.rm(path.join(serviceStateDir(), 'history', historySession), { recursive: true, force: true }).catch(() => undefined)
    })

    // Start the service on app reopen only if durable work needs it.
    void (async () => {
      const directory = path.join(serviceStateDir(), 'jobs')
      for (const name of await fs.readdir(directory).catch(() => [])) {
        if (!/^[a-f0-9]{12}\.json$/.test(name)) continue
        const job = await fs.readFile(path.join(directory, name), 'utf8').then(JSON.parse).catch(() => null)
        if (disposed) return
        if (job?.resumable && (job.autoResume || ['queued', 'running'].includes(job.state))) {
          await client()
          return
        }
      }
    })().catch((error) => log(`读取待恢复任务失败：${safe(error.message)}`))
    log(`已加载（状态目录 ${serviceStateDir()}）`)
  },
}
