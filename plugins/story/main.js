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
const http = require('node:http')
const path = require('node:path')
const { storyError, toPayload } = require('./lib/errors')
const { resolvePython } = require('./lib/python')
const { StoryService } = require('./lib/service')
const { parseSseChunk, createAggregator } = require('./lib/events')
const { createPublisher } = require('./lib/progress')
const { firstMarkdown } = require('./lib/artifacts')
const { addProject, removeProject, encodeProjectId } = require('./lib/projects')
const {
  normalizeSettings,
  mergeSettings,
  buildEnv,
  describe,
  publicView,
  redact,
} = require('./lib/settings')

const SETTINGS_KEY = 'settings'
const PROJECTS_KEY = 'projects'
const FLUSH_MS = 150
const SSE_RECONNECT_MS = 1_000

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
 * - 开发态：`<appPath>/resources`——`pnpm start` 时 resourcesPath 指向 Electron
 *   自己的 Resources 目录，那里面没有 python，必须补上仓库这一份，否则刚跑完
 *   `prepare:python` 还要手动设环境变量才能用上。
 */
function appResourceRoots() {
  const roots = []
  if (process.env.STORYMAKER_STORY_RESOURCES) roots.push(process.env.STORYMAKER_STORY_RESOURCES)
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) roots.push(process.resourcesPath)
  try {
    const { app } = require('electron')
    if (app && typeof app.getAppPath === 'function') roots.push(path.join(app.getAppPath(), 'resources'))
  } catch {
    roots.push(path.join(process.cwd(), 'resources'))
  }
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
    const handledJobs = new Set()
    let disposed = false

    const aggregator = createAggregator()
    const safe = (text) => redact(text, settings)

    const serviceStateDir = () => {
      const custom = String(process.env.STORYMAKER_STORY_STATE_DIR ?? '').trim()
      return custom || stateDir
    }

    // ---------------------------------------------------------------- 事件流

    function stopStream() {
      if (stream) {
        try {
          stream.destroy()
        } catch {
          // 已经断了。
        }
        stream = null
      }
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
        try {
          if (job.kind === 'build_text' && job.dbPath) {
            projects = addProject(projects, job.dbPath)
            ctx.storage.set(PROJECTS_KEY, projects)
            notifyWindows('story.refresh', { reason: 'build', dbPath: job.dbPath })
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
              if (aggregator.apply(event)) scheduleFlush()
            }
          })
          response.on('end', () => {
            if (!disposed && service && service.client) {
              setTimeout(() => {
                if (!disposed && service && service.client) startStream(service.client)
              }, SSE_RECONNECT_MS)
            }
          })
        },
      )
      request.on('error', (error) => {
        log(`事件流断开：${safe(error && error.message)}`)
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

    // agent 侧注入用：只报「此刻能不能用」，探测本身绝不拉起守护进程——否则一次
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

    handle('story.settings.get', async () => statusPayload())

    handle('story.settings.set', async (payload) => {
      settings = mergeSettings(settings, payload.settings ?? payload)
      ctx.storage.set(SETTINGS_KEY, settings)
      // 密钥或并发变了要重启守护进程才生效：停掉，下次 ensure 用新 env 起。
      if (service) {
        const previous = service
        service = null
        stopStream()
        await previous.stop().catch(() => {})
      }
      pythonError = null
      pythonInfo = null
      return { ok: true, settings: publicView(settings), settingsText: describe(settings) }
    })

    handle('story.projects.list', async () => ({ ok: true, projects: describeProjects() }))

    handle('story.projects.add', async (payload) => {
      const target = projectPath(payload)
      try {
        await fs.access(target, fs.constants.R_OK)
      } catch {
        throw storyError('E_NOT_FOUND', `打不开这个文件：${target}`, { path: target })
      }
      projects = addProject(projects, target)
      ctx.storage.set(PROJECTS_KEY, projects)
      return { ok: true, projects: describeProjects() }
    })

    handle('story.projects.remove', async (payload) => {
      projects = removeProject(projects, projectPath(payload))
      ctx.storage.set(PROJECTS_KEY, projects)
      return { ok: true, projects: describeProjects() }
    })

    const read = (topic, builder) =>
      handle(topic, async (payload) => {
        const target = projectPath(payload)
        const api = await client()
        // UI 可以只给路径：标识在这儿现算，省得每个面板都记着带 projectId。
        const encoded = payload.projectId || encodeProjectId(target)
        return builder(api, encoded, payload, target)
      })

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
    read('story.drafts', (api, id) => api.get(`/api/projects/${id}/drafts`))
    read('story.draft', (api, id, payload) => {
      if (!Number.isInteger(payload.draftId)) throw storyError('E_INVALID', '缺少 draftId')
      return api.get(`/api/projects/${id}/drafts/${payload.draftId}`)
    })
    read('story.shots', (api, id, payload) =>
      api.get(`/api/projects/${id}/shots`, { query: { sceneId: payload.sceneId } }),
    )
    read('story.review', (api, id, payload) =>
      api.get(`/api/projects/${id}/review`, {
        query: { issue: payload.issue, after: payload.after, limit: payload.limit },
      }),
    )

    read('story.review.summary', (api, id) => api.get(`/api/projects/${id}/review/summary`))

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
      const api = await client()
      const result = await api.post(`/api/projects/${encoded}/migrate`, { confirm: true }, { timeoutMs: 60_000 })
      return result
    })

    handle('story.review.save', async (payload) => {
      const encoded = payload.projectId || encodeProjectId(projectPath(payload))
      if (!encoded) throw storyError('E_INVALID', '缺少 projectId')
      const api = await client()
      return api.patch(`/api/projects/${encoded}/review`, payload.patch ?? payload.body ?? payload)
    })

    /** 把发起参数补全：库路径能从源文件推出来就不烦用户。 */
    function jobRequest(payload) {
      const kind = String(payload.kind ?? '')
      const args = { ...(payload.args ?? {}) }
      if (typeof args.source === 'string' && args.source && !args.db_path) {
        args.db_path = args.source.replace(/\.(md|txt)$/i, '') + '.db'
      }
      if (kind === 'render' && !args.out_dir) {
        args.out_dir = path.join(serviceStateDir(), 'render', String(Date.now()))
      }
      if (kind === 'arrange' && !args.mode) args.mode = 'text'
      const dbPath = payload.dbPath || payload.path || args.db_path || args.template_db
      if (!dbPath) throw storyError('E_INVALID', '缺少库路径')
      if (!args.db_path) args.db_path = dbPath
      return { kind, dbPath, args }
    }

    async function startJob(payload) {
      const request = jobRequest(payload)
      const api = await client()
      const result = await api.post(
        '/api/jobs',
        { kind: request.kind, dbPath: request.dbPath, args: request.args },
        { timeoutMs: 15_000 },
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
      return api.get('/api/jobs', { query: { limit: 50 } })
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
      if (kind === 'video_add_episode' && payload.draftId == null) {
        throw storyError('E_INVALID', '追加一集要先选一本草稿')
      }
      const args = {
        source,
        db_path: payload.dbPath,
        ...(payload.args ?? {}),
      }
      if (kind === 'video_add_episode') args.draft_id = Number(payload.draftId)
      return startJob({ kind, dbPath: payload.dbPath, args })
    })

    // ---------------------------------------------------------------- 命令

    ctx.bus.onRequest('command.execute', async (payload = {}) => {
      try {
        if (payload.commandId === 'story.open') {
          const id = await ctx.windows.open('story')
          return { ok: true, windowId: id }
        }
        if (payload.commandId === 'story.settings') {
          const id = await ctx.windows.open('story-settings')
          return { ok: true, windowId: id }
        }
        if (payload.commandId === 'story.newProject') {
          const id = await ctx.windows.open('story')
          ctx.windows.send(id, 'story.command', { commandId: 'story.newProject' })
          return { ok: true, windowId: id }
        }
        return { ok: false }
      } catch (error) {
        const shaped = toPayload(error)
        log(`命令 ${payload.commandId} 失败：${shaped.code} ${safe(shaped.message)}`)
        return { ok: false, error: shaped }
      }
    })

    // 窗口起来后主动补一次快照（总线的就绪缓冲只有 10s、不持久化）。
    ctx.windows.onCreated((window) => {
      if (window.typeId !== 'story') return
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
    })

    log(`已加载（状态目录 ${serviceStateDir()}）`)
  },
}
