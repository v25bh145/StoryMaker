import fs from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, folderWorkspace, StoryMakerApp } from '../support/fixtures'
import { storyTestPython as PYTHON } from '../support/story-runtime'
import { test } from '../support/story'

let currentDb: string
let legacyDb: string
let paginationDb: string

test.beforeAll(async ({ storyDbs }) => {
  if (!storyDbs) return
  currentDb = storyDbs.current
  legacyDb = storyDbs.legacy
  paginationDb = storyDbs.pagination
})


async function countTabs(sm: StoryMakerApp, typeId: string): Promise<number> {
  const groups = await sm.windows({ typeId })
  return groups.flatMap((group) => group.tabs).filter((tab) => tab.typeId === typeId).length
}

test.describe('故事图谱/详情窗口底座', () => {
  test('同库图谱去重、不同库多开，详情按 type+id 去重', async () => {
    test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-windows-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: currentDb,
      },
    })
    try {
      const first = await sm.request<{ windowId: string; created: boolean }>('plugin:story', 'story.openGraph', { dbPath: currentDb })
      expect(first.created).toBe(true)
      await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(1)

      const again = await sm.request<{ windowId: string; created: boolean }>('plugin:story', 'story.openGraph', { dbPath: currentDb })
      expect(again.created).toBe(false)
      await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(1)

      const second = await sm.request<{ created: boolean }>('plugin:story', 'story.openGraph', { dbPath: legacyDb })
      expect(second.created).toBe(true)
      await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(2)

      const detail = await sm.request<{ created: boolean; groupId: string }>('plugin:story', 'story.openDetail', {
        dbPath: currentDb,
        type: 'entity',
        id: 1,
      })
      expect(detail.created).toBe(true)
      const detailAgain = await sm.request<{ created: boolean }>('plugin:story', 'story.openDetail', {
        dbPath: currentDb,
        type: 'entity',
        id: 1,
      })
      expect(detailAgain.created).toBe(false)
      await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(1)

      const create = await sm.request<{ created: boolean }>('plugin:story', 'story.openDetail', {
        dbPath: currentDb,
        type: 'entity',
        draft: true,
      })
      expect(create.created).toBe(true)
      await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(2)

      const graphGroup = (await sm.windows({ typeId: 'story-graph' })).find((group) => group.tabs.some((tab) => tab.id === first.windowId))!
      const graphTab = graphGroup.tabs.find((tab) => tab.typeId === 'story-graph')!
      expect(detail.groupId).toBe(graphGroup.id)
      expect(graphGroup.tabs.filter((tab) => tab.typeId === 'story-detail')).toHaveLength(2)
      await sm.command(`window.focus-tab:${graphTab.id}`)
      const frame = sm.frame(graphGroup.id)
      await expect(frame.locator('.story-file strong')).toHaveText(path.basename(currentDb))
      expect(graphTab.title).toBe(path.basename(currentDb))
      await expect(frame.locator('.writing-editor')).toBeVisible()
    } finally {
      await sm.dispose()
    }
  })

  test('probePaths 批量识别故事库/旧版本/普通 SQLite', async () => {
    test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-probe-'))
    const plain = path.join(userDataDir, 'plain.db')
    const sqlite = await import('node:sqlite').catch(() => null)
    if (!sqlite) return
    const db = new sqlite.DatabaseSync(plain)
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    db.close()

    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
    })
    try {
      const result = await sm.request<{ results: Array<{ kind: string; schemaVersion: number; title: string; needsMigration: boolean }> }>(
        'plugin:story',
        'story.probePaths',
        { paths: [currentDb, legacyDb, plain] },
      )
      expect(result.results.map((item) => item.kind)).toEqual(['story', 'story', 'sqlite'])
      expect(result.results[0].schemaVersion).toBe(26)
      expect(result.results[1].needsMigration).toBe(true)
      expect(result.results[0].title).toContain('灯塔来信')
    } finally {
      await sm.dispose()
    }
  })
})

test('从文件夹打开故事库优先进入上一个故事组，文件夹组尺寸保持不变', async ({ tmpDir }) => {
  const dbA = path.join(tmpDir, 'library-a.db')
  const dbB = path.join(tmpDir, 'library-b.db')
  fs.copyFileSync(currentDb, dbA)
  fs.copyFileSync(currentDb, dbB)
  const sm = await StoryMakerApp.launch({
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'),
      JSON.stringify(folderWorkspace({ roots: [tmpDir], expanded: { [tmpDir]: true } }))),
  })
  try {
    const [folder] = await sm.windows({ typeId: 'folder' })
    const folderTab = folder.activeTabId
    const openFromFolder = async (file: string) => {
      await sm.focusWindow(folderTab)
      await sm.frame(folder.id).locator('.tree-row').filter({ hasText: path.basename(file) }).click()
    }
    await openFromFolder(dbA)
    await expect.poll(async () => (await sm.windows({ typeId: 'story-graph' }))[0]?.id).toBe(folder.id)
    expect((await sm.windowById(folder.id))!.geometry).toEqual(folder.geometry)
    const graph = (await sm.windowById(folder.id))!.activeTabId
    const split = await sm.page.evaluate((id) => {
      const runtime = window.__sm as unknown as { splitTab: (id: string, x: number, y: number) => boolean }
      return runtime.splitTab(id, 400, 40)
    }, graph)
    expect(split).toBe(true)
    const storyGroup = (await sm.windowById(graph))!.id
    expect(storyGroup).not.toBe(folder.id)

    await openFromFolder(dbB)
    await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(2)
    expect((await sm.windowById(storyGroup))!.tabs.filter((tab) => tab.typeId === 'story-graph')).toHaveLength(2)
    const remaining = (await sm.windowById(folder.id))!
    expect(remaining.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
    expect(remaining.geometry).toEqual(folder.geometry)
  } finally { await sm.dispose() }
})

test('全图默认显示全部节点，可筛选镜头', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-graph-render-'))
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: currentDb })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.getByRole('button', { name: '图谱', exact: true }).click()
    await expect(frame.getByRole('button', { name: '图谱', exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(frame.locator('.graph-canvas')).toBeVisible()
    await expect(frame.locator('.graph-meta')).toContainText('564 / 564 节点', { timeout: 40_000 })
    await expect(frame.locator('.graph-loading')).toHaveCount(0)
    const zoom = frame.locator('.graph-zoom span')
    await expect(zoom).not.toHaveText('2%')
    const initial = await zoom.innerText()
    await frame.getByText('适应窗口',{exact:true}).click()
    await expect(zoom).toHaveText(initial)
    await frame.locator('.graph-types button', { hasText: '镜头' }).click()
    await expect(frame.locator('.graph-meta')).toContainText('345 / 564 节点')
    await expect(frame.locator('.graph-loading')).toHaveCount(0, { timeout: 30_000 })
  } finally {
    await sm.dispose()
  }
})

test('story v2 代理：schema/rows/record 与 serve 一致', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-proxy-'))
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    const schema = await sm.request<{ apiVersion: number; tables: Array<{ name: string }>; views: unknown[] }>(
      'plugin:story',
      'story.schema',
      { path: currentDb },
    )
    expect(schema.apiVersion).toBe(2)
    expect(schema.tables.length).toBe(27)
    expect(schema.views).toHaveLength(1)
    const rows = await sm.request<{ rows: Array<Record<string, unknown>>; total: number }>(
      'plugin:story',
      'story.rows',
      { path: currentDb, table: 'T1_2_entity', limit: 5, order: 'id', dir: 'asc' },
    )
    expect(rows.rows.length).toBe(5)
    expect(rows.total).toBeGreaterThan(5)
    const record = await sm.request<{ meta: { type: string; label: string }; fields: Record<string, unknown> }>(
      'plugin:story',
      'story.record',
      { path: currentDb, type: 'entity', id: 1 },
    )
    expect(record.meta.type).toBe('entity')
    expect(record.fields.id).toBe(1)
  } finally {
    await sm.dispose()
  }
})

test.describe('story provider', () => {
  test('任务可暂停并跨重启继续，实时并发设置控制排队', async () => {
    test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-task-resume-'))
    const launch = () => StoryMakerApp.launch({ userDataDir, env: {
      STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '1',
    } })
    let sm = await launch()
    const start = async (name: string, steps: number, sleep = 0.1) => (await sm.request<{ job: { id: string } }>(
      'plugin:story', 'story.jobs.start', { kind: 'fake', path: path.join(userDataDir, `${name}.db`), args: { steps, sleep } },
    )).job.id
    const detail = async (id: string) => (await sm.request<{ job: { state: string; phase: string; attempts: number; autoResume: boolean; result?: { steps: number } } }>(
      'plugin:tasks', 'tasks.detail', { provider: 'story', id },
    )).job
    const openTask = async (id: string) => {
      await sm.request('plugin:tasks', 'tasks.open', { provider: 'story', id })
      const [group] = await sm.windows({ typeId: 'tasks' })
      return sm.frame(group.id)
    }
    try {
      await sm.command('story.settings')
      const [settings] = await sm.windows({ typeId: 'story-settings' })
      await sm.waitForReady(settings.id)
      const tab = settings.tabs.find(item => item.typeId === 'story-settings')!
      const form = sm.page.frameLocator(`iframe[data-tab-id="${tab.id}"]`)
      await form.getByLabel('任务并发数').fill('1')
      await form.getByRole('button', { name: '保存', exact: true }).click()
      await expect(form.getByText('已保存。', { exact: false })).toBeVisible()
      const paused = await start('paused', 1, 6)
      await expect.poll(async () => (await detail(paused)).phase).toBe('fake')
      const inFlight = await start('in-flight', 45)
      expect((await detail(inFlight)).state).toBe('queued')
      const tasks = await openTask(paused)
      await tasks.getByRole('button', { name: '暂停任务' }).click()
      await expect(tasks.getByRole('status').filter({ hasText: '已暂停' })).toBeVisible({ timeout: 2_000 })
      await expect(tasks.getByText('可以关闭应用，下次打开任务管理后点击「继续任务」。')).toBeVisible()
      await expect.poll(async () => (await detail(paused)).state).toBe('paused')
      await expect.poll(async () => (await detail(inFlight)).state).toBe('running')

      const closed = sm.app.waitForEvent('close')
      await sm.app.evaluate(({ app }) => app.quit())
      await closed
      sm = await launch()
      expect(await detail(paused)).toMatchObject({ state: 'paused', autoResume: false, attempts: 1 })
      await expect.poll(() => detail(inFlight), { timeout: 20_000 }).toMatchObject({ state: 'succeeded', attempts: 2, result: { steps: 45 } })
      await (await openTask(paused)).getByRole('button', { name: '继续任务' }).click()
      await expect.poll(() => detail(paused), { timeout: 20_000 }).toMatchObject({ state: 'succeeded', attempts: 2, result: { steps: 1 } })
    } finally {
      await sm.dispose()
      fs.rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  test('任务管理聚合 story 任务并取消', async () => {
    test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-tasks-story-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: currentDb,
        STORYMAKER_TEST_STORY_FAKE: '1',
        STORYMAKER_TEST_CONFIRM: '1',
      },
    })
    try {
      await sm.request('plugin:story', 'story.debug.fake', { steps: 60, sleep: 0.2 })
      await sm.command('tasks.open')
      const [group] = await sm.windows({ typeId: 'tasks' })
      await sm.waitForReady(group!.id)
      const frame = sm.frame(group!.id)
      const row = frame.locator('.task-row').first()
      await expect(row).toBeVisible({ timeout: 20_000 })
      await expect(row.locator('.task-sub')).toContainText('故事')
      await expect(row.locator('.task-title')).toHaveText('测试任务')
      await expect(row.locator('.task-state small')).toHaveText(/^[1-9]\d?%$/)
      await row.click()
      await expect(frame.locator('.detail-head h2')).toHaveText('测试任务')
      const started = await sm.request<{ jobs: Array<{ id: string }> }>('plugin:story', 'story.tasks.list', { limit: 1 })
      const jobId = started.jobs[0]!.id
      await frame.getByRole('button', { name: '取消任务', exact: true }).click()
      await expect(frame.locator('.detail-head .pill')).toHaveText('已取消', { timeout: 2_000 })
      await expect.poll(async () => {
        const payload = await sm.request<{ jobs: Array<{ id: string; state: string }> }>('plugin:tasks', 'tasks.list', { limit: 20 })
        return payload.jobs.find((job) => job.id === jobId)?.state
      }, { timeout: 20_000 }).toMatch(/cancelled|cancel_requested/)
      await expect(row.locator('.task-state b')).toHaveText(/取消中|已取消/, { timeout: 20_000 })
      await expect(frame.locator('.detail-head .pill')).toHaveText(/取消中|已取消/)

      await sm.request('plugin:story', 'story.debug.fake', { steps: 2, fail: true, noise: true })
      const failed = frame.locator('.task-row').filter({ hasText: '失败' })
      await expect(failed).toBeVisible()
      await failed.click()
      await expect(frame.locator('.error-box')).toContainText('假作业按参数失败')
      await expect(frame.locator('.logs')).toContainText('noise from fake worker')
    } finally {
      await sm.dispose()
    }
  })
})

test('图谱过滤、搜索与新增入口', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-graph-controls-'))
  const db = path.join(userDataDir, 'search.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.getByRole('button', { name: '图谱', exact: true }).click()
    await expect(frame.locator('.graph-meta')).toContainText('564 / 564 节点', { timeout: 40_000 })
    await frame.locator('.graph-search input').fill('叶小舟')
    await expect(frame.locator('.graph-search-results button').filter({ hasText: '叶小舟' }).first()).toBeVisible()
    await frame.locator('.graph-search-results button').filter({ hasText: '叶小舟' }).first().click()
    await expect(frame.locator('.graph-selection strong')).toContainText('叶小舟')
    await frame.getByRole('button', { name: '清除', exact: true }).click()

    const canvas = frame.getByLabel('节点图谱')
    await canvas.press('Escape')
    await expect(frame.locator('.graph-selection')).toHaveCount(0)
    const rect = (await canvas.boundingBox())!
    const position = { x: rect.width / 2, y: rect.height / 2 }
    await canvas.click({ position })
    await expect(frame.locator('.graph-selection strong')).toHaveText('叶小舟')
    await expect(frame.locator('.graph-inspector')).toHaveCount(0)
    await canvas.dblclick({ position })
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(1)
    await sm.command(`window.focus-tab:${group!.tabs.find((tab) => tab.typeId === 'story-graph')!.id}`)

    await sm.request('plugin:story', 'story.mutateRows', {
      path: db, table: 'T1_2_entity', body: { updates: [{ pk: { id: 1 }, values: { description: 'unique-full-database-needle' } }] },
    })
    await frame.getByLabel('搜索节点').fill('unique-full-database-needle')
    await expect(frame.locator('.graph-search-results b')).toHaveText('0 个结果')
    await frame.getByLabel('搜索范围').selectOption('full')
    const match = frame.locator('.graph-search-results button').filter({ hasText: 'unique-full-database-needle' })
    await expect(match).toBeVisible()
    await match.click()
    await expect(frame.locator('.graph-selection strong')).toHaveText('叶小舟')
    await frame.getByRole('button', { name: '清除', exact: true }).click()


    await frame.locator('.graph-types button', { hasText: '实体' }).click()
    await expect(frame.locator('.graph-meta')).toContainText('52 / 564 节点')
    const entityFilters = frame.getByRole('region', { name: '实体的条件' })
    await entityFilters.getByRole('button', { name: '加条件' }).click()
    await entityFilters.getByLabel('筛选字段').first().selectOption('kind')
    await entityFilters.getByLabel('筛选值').first().selectOption('character')
    await expect(frame.locator('.graph-meta')).not.toContainText('52 / 564 节点')
    await entityFilters.getByRole('button', { name: '加条件' }).click()
    await entityFilters.getByLabel('筛选字段').nth(1).selectOption('importance')
    await entityFilters.getByLabel('比较方式').nth(1).selectOption('gte')
    await entityFilters.getByLabel('筛选值').nth(1).fill('3')
    await frame.locator('.graph-types button').filter({ hasText: /^拍/ }).click()
    const beatFilters = frame.getByRole('region', { name: '拍的条件' })
    await beatFilters.getByRole('button', { name: '加条件' }).click()
    await expect(beatFilters.getByLabel('筛选字段').locator('option[value="importance"]')).toHaveCount(0)
    await beatFilters.getByLabel('筛选字段').selectOption('function_tag')
    await expect(beatFilters.getByLabel('筛选值').locator('option')).not.toHaveCount(1)
    await beatFilters.getByLabel('筛选值').selectOption({ index: 1 })
    await frame.locator('.graph-views summary', { hasText: '筛选视图' }).click()
    await frame.getByLabel('视图名称').fill('角色与拍')
    await frame.getByRole('button', { name: '保存视图' }).click()
    await entityFilters.getByLabel('筛选值').first().selectOption('location')
    await frame.getByLabel('已保存视图').selectOption('角色与拍')
    await expect(entityFilters.getByLabel('筛选值').first()).toHaveValue('character')
    await expect(entityFilters.getByLabel('筛选值').nth(1)).toHaveValue('3')
    await expect(beatFilters.getByLabel('筛选字段')).toHaveValue('function_tag')
    await frame.getByRole('button', { name: '重新布局' }).click()
    await expect(frame.locator('.graph-loading')).toHaveCount(0)
    await frame.getByRole('button', { name: '删除视图' }).click()
    await expect(frame.getByLabel('已保存视图')).toHaveCount(0)
    await expect(entityFilters.getByLabel('筛选值').first()).toHaveValue('character')

    const before = await countTabs(sm, 'story-detail')
    await frame.getByLabel('新增节点').selectOption('entity')
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(before + 1)
  } finally {
    await sm.dispose()
  }
})

test('详情编辑：改实体名称并保存', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-detail-save-'))
  const db = path.join(userDataDir, 'edit.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openDetail', { dbPath: db, type: 'entity', id: 1 })
    const [group] = await sm.windows({ typeId: 'story-detail' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    const name = frame.locator('.field[data-field="name"] input')
    await expect(name).toHaveValue('叶小舟', { timeout: 20_000 })
    await name.fill('叶小舟E2E')
    await frame.locator('.detail-actions button.primary').click()
    await expect(frame.locator('.detail-foot')).toContainText('已保存', { timeout: 20_000 })
    const record = await sm.request<{ fields: Record<string, unknown> }>('plugin:story', 'story.record', { path: db, type: 'entity', id: 1 })
    expect(record.fields.name).toBe('叶小舟E2E')
    await expect(frame.locator('.detail-file')).toHaveText('edit.db')
    await frame.getByRole('button', { name: '关联图谱', exact: true }).click()
    await expect(frame.locator('.graph-selection strong')).toHaveText('叶小舟E2E')
    await expect(frame.locator('.graph-meta')).not.toContainText('564 / 564')
    await frame.getByLabel('搜索范围').selectOption('full')
    await frame.getByLabel('搜索节点').fill('完全不存在的节点')
    await expect(frame.locator('.graph-search-results')).toContainText('0 个结果')
    await expect(frame.locator('.graph-meta')).toContainText('1 /')

  } finally {
    await sm.dispose()
  }
})

test('侧边栏：概览、拍、编排、世界观、审阅、任务', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-sidebar-'))
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: currentDb })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await expect(frame.locator('.writing-editor')).toBeVisible({ timeout: 20_000 })

    await frame.locator('.story-sidebar nav button', { hasText: '概览' }).click()
    await expect(frame.locator('.stat', { hasText: '实体' })).toContainText('52', { timeout: 20_000 })
    await expect(frame.locator('.stat', { hasText: '拍' })).toContainText('20')

    await frame.locator('.story-sidebar nav button', { hasText: '拍' }).click()
    await expect(frame.locator('.story-table tbody tr')).toHaveCount(20, { timeout: 20_000 })
    await expect(frame.locator('.beat-trend').first()).toBeVisible()
    const focusGraph = () => sm.command(`window.focus-tab:${group!.tabs.find((tab) => tab.typeId === 'story-graph')!.id}`)
    await frame.locator('.story-table tbody tr .record-title').first().click()
    await expect(frame.getByRole('heading', { name: '从摘要整理拍' })).toBeVisible()
    await focusGraph()

    await frame.locator('.story-sidebar details').filter({ has: frame.getByText('节点列表', { exact: true }) })
      .getByRole('button', { name: '编排', exact: true }).click()
    await expect(frame.locator('.tree-row.manuscript').first()).toContainText('灯塔来信')
    await frame.locator('.tree-row.scene .chevron').first().click()
    const shot = frame.locator('.tree-row.shot').first()
    await expect(shot).toBeVisible({ timeout: 20_000 })
    await shot.click({ button: 'right' })
    await frame.getByRole('button', { name: '打开详情', exact: true }).click()
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(2)
    await focusGraph()
    await frame.locator('.tree-row.shot').nth(1).click()
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(3)
    await focusGraph()
    await frame.locator('button', { hasText: '折叠全部' }).click()
    await expect(frame.locator('.tree-row.shot')).toHaveCount(0)
    await frame.locator('button', { hasText: '展开全部' }).click()
    await expect(frame.locator('.tree-row.scene').first()).toBeVisible()

    await frame.getByRole('button', { name: '轨道', exact: true }).click()
    await expect(frame.getByLabel('时间标尺')).toBeVisible()
    const sceneClip = frame.locator('.scene-track .track-clip').first()
    await sceneClip.click()
    await expect(sceneClip).toHaveAttribute('aria-pressed', 'true')
    await expect(frame.locator('.track-selection .embedded-detail h1')).toBeVisible()
    await expect(frame.locator('.beat-track .track-clip').first()).toBeVisible()
    const inspector = (await frame.locator('.track-selection').boundingBox())!
    const dock = (await frame.getByRole('region', { name: '编排时间轨' }).boundingBox())!
    expect(dock.y).toBeLessThan(inspector.y)
    const clip = frame.locator('.shot-track .track-clip').first()
    await clip.click()
    await expect(clip).toHaveAttribute('aria-pressed', 'true')
    await expect(sceneClip).toHaveAttribute('aria-pressed', 'false')
    await expect(frame.locator('.track-selection')).toContainText('镜头')
    await clip.dblclick()
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(3)
    await expect(frame.getByRole('slider', { name: '轨道缩放' })).toBeVisible()

    await clip.click({ button: 'right' })
    await frame.locator('.list-menu').getByRole('button', { name: '新增批注' }).click()
    await frame.getByRole('textbox', { name: '批注内容' }).fill('确认此镜头时长')
    await frame.getByRole('button', { name: '保存批注' }).click()
    await expect(frame.getByRole('dialog', { name: '新增批注' })).toHaveCount(0)
    await frame.locator('.tracks-head').getByRole('button', { name: '展示批注' }).click()
    const trackNotes = frame.locator('.track-annotations')
    await expect(trackNotes.locator('.annotation-body')).toHaveText('确认此镜头时长')
    await trackNotes.getByRole('button', { name: '修改批注' }).click()
    await frame.getByRole('textbox', { name: '批注内容' }).fill('镜头延长半秒')
    await frame.getByRole('button', { name: '保存批注' }).click()
    await expect(trackNotes.locator('.annotation-body')).toHaveText('镜头延长半秒')
    await trackNotes.getByRole('button', { name: '删除批注' }).click()
    await expect(trackNotes.locator('.annotation-body')).toHaveCount(0)

    await frame.locator('.story-sidebar nav button', { hasText: '世界观' }).click()
    await expect(frame.locator('.story-table tbody tr')).toHaveCount(10, { timeout: 20_000 })
    await frame.locator('.story-table tbody tr .record-title').first().click()
    await expect.poll(async () => countTabs(sm, 'story-detail')).toBe(4)
    await focusGraph()
    await frame.locator('.story-table tbody tr').first().click({ button: 'right' })
    await frame.getByRole('button', { name: '在全图中查看', exact: true }).click()
    await expect(frame.locator('.graph-selection small')).toContainText('世界观')
    await frame.locator('.story-sidebar nav').getByRole('button', { name: '状态变化', exact: true }).click()
    await expect(frame.locator('.story-table tbody tr')).toHaveCount(13)

    await frame.locator('.story-sidebar nav button', { hasText: '审阅' }).click()
    await expect(frame.locator('.review-panel, .browser, .rows').first()).toBeVisible({ timeout: 20_000 })

    await frame.locator('.story-sidebar').getByRole('button', { name: '创作助手', exact: true }).click()
    await expect(frame.locator('.task-form:visible')).toBeVisible()
  } finally {
    await sm.dispose()
  }
})

test('详情新建：Ctrl+S 才插入，取消不落库', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-create-'))
  const db = path.join(userDataDir, 'create.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openDetail', { dbPath: db, type: 'entity', draft: true })
    const [group] = await sm.windows({ typeId: 'story-detail' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await expect(frame.locator('.field[data-field="name"] input')).toBeVisible({ timeout: 20_000 })
    await frame.locator('.field[data-field="name"] input').fill('新建角色E2E')
    await frame.locator('.field[data-field="kind"] select').selectOption('character')
    await frame.locator('.detail-actions button.primary').click()
    await expect(frame.locator('.detail-foot')).toContainText('已保存', { timeout: 20_000 })
    const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_2_entity', limit: 500, filters: [{ column: 'name', op: 'eq', value: '新建角色E2E' }] })
    expect(rows.rows).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

test('原始数据：改单元格、新增行、删除行', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-raw-'))
  const db = path.join(userDataDir, 'raw.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.locator('.story-data-nav summary').click()
    await expect(frame.locator('.writing-editor')).toBeVisible()
    const tables = frame.locator('.story-sidebar .raw-table-nav')
    await tables.getByRole('button', { name: 'T2_1_beat', exact: true }).click()
    await expect(frame.locator('.raw-grid tbody tr')).toHaveCount(20, { timeout: 20_000 })
    await tables.getByRole('button', { name: 'T1_2_entity', exact: true }).click()
    await expect(frame.locator('.raw-grid tbody tr')).toHaveCount(52, { timeout: 20_000 })

    const firstName = frame.locator('.raw-grid tbody tr').first().locator('td[data-column="name"] input')
    await firstName.fill('叶小舟RAW')
    await frame.locator('.raw-grid tbody tr').first().locator('td[data-column="importance"] select').selectOption('4')
    await frame.locator('.raw-actions button.primary').click()
    await expect(frame.locator('.banner.ok')).toContainText('已保存', { timeout: 20_000 })
    await expect(firstName).toHaveValue('叶小舟RAW')
    const edited = await sm.request<{ fields: Record<string, unknown> }>('plugin:story', 'story.record', { path: db, type: 'entity', id: 1 })
    expect(edited.fields.importance).toBe(4)

    await frame.locator('.raw-actions button', { hasText: '新增行' }).click()
    const newRow = frame.locator('.raw-grid tbody tr.new').last()
    await newRow.locator('td[data-column="name"] input').fill('新建RAW角色')
    await newRow.locator('td[data-column="kind"] select').selectOption('character')
    await frame.locator('.raw-actions button.primary').click()
    await expect(frame.locator('.raw-actions button.primary')).toHaveText(/^保存$/, { timeout: 20_000 })

    const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_2_entity', limit: 500, filters: [{ column: 'name', op: 'eq', value: '新建RAW角色' }] })
    expect(rows.rows).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

test('folder：.db 批量探测并标记故事库', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-folder-db-'))
  const folder = path.join(userDataDir, 'books')
  fs.mkdirSync(folder)
  const filename = '故事 #1 %.db'
  fs.copyFileSync(currentDb, path.join(folder, filename))
  fs.writeFileSync(path.join(folder, 'plain.db'), 'not sqlite')
  const workspace = folderWorkspace({ roots: [folder] })
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
  })
  try {
    const frame = sm.frame('g1')
    const row = frame.locator(`.tree-row[data-path="${path.join(folder, filename)}"]`)
    await expect(row.locator('.entry-tag')).toContainText('故事库', { timeout: 20_000 })
    await expect(frame.locator(`.tree-row[data-path="${path.join(folder, 'plain.db')}"] .entry-tag`)).toContainText('二进制')
    const before = (await sm.windowById('g1'))!.geometry
    await row.click()
    await expect.poll(() => countTabs(sm, 'story-graph')).toBe(1)
    const [opened] = await sm.windows({ typeId: 'story-graph' })
    expect(opened.id).toBe('g1')
    expect(opened.geometry).toEqual(before)
    expect(await countTabs(sm, 'editor')).toBe(0)
  } finally {
    await sm.dispose()
  }
})

test('新建故事库可在同组查看任务并打开空白库', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-new-db-'))
  const db = path.join(userDataDir, '新故事.db')
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_SAVE_FILE: db },
  })
  try {
    await sm.command('story.settings')
    const [group] = await sm.windows({ typeId: 'story-settings' })
    await sm.waitForReady(group!.id)
    const settings = sm.frame(group!.id)
    await expect(settings.getByRole('button', { name: '打开已有库…' })).toBeVisible()
    await expect(settings.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await settings.getByRole('button', { name: '新建故事库…', exact: true }).click()
    await expect.poll(async () => ({
      windows: await countTabs(sm, 'story-new'),
      errors: await settings.locator('.error-text').allTextContents(),
    })).toEqual({ windows: 1, errors: [] })
    const [create] = await sm.windows({ typeId: 'story-new' })
    await sm.waitForReady(create!.id)
    const frame = sm.frame(create!.id)
    for (const name of ['空白故事库', '导入文本', '导入视频', '从模板创建', '抽模板']) {
      await expect(frame.getByRole('button', { name, exact: true })).toBeVisible()
    }
    await frame.getByLabel('故事标题').fill('新故事')
    await frame.getByRole('button', { name: '保存位置…' }).click()
    await frame.getByRole('button', { name: '创建故事库', exact: true }).click()
    await expect(frame.getByRole('status')).toHaveText('故事库已创建', { timeout: 20_000 })
    await frame.getByRole('button', { name: '在任务管理中查看' }).click()
    const [tasks] = await sm.windows({ typeId: 'tasks' })
    await sm.waitForReady(tasks.id)
    const taskFrame = sm.frame(tasks.id)
    await expect(taskFrame.locator('.detail-head h2')).toHaveText('创建空白故事库')
    await expect(taskFrame.locator('.detail-head .pill')).toHaveText('已完成')
    expect(tasks.id).toBe(create.id)
    await sm.closeWindow(tasks.activeTabId)
    await frame.getByRole('button', { name: '打开故事库', exact: true }).click()
    await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(1)
    const [graph] = await sm.windows({ typeId: 'story-graph' })
    await expect(sm.frame(graph!.id).locator('.story-file strong')).toHaveText('新故事.db')
    const summary = await sm.request<{ meta: { title: string } }>('plugin:story', 'story.stats', { path: db })
    expect(summary.meta.title).toBe('新故事')
  } finally {
    await sm.dispose()
  }
})

test('原始数据：外部修改后保存显示冲突行', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-raw-conflict-'))
  const db = path.join(userDataDir, 'raw-conflict.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.locator('.story-data-nav summary').click()
    await frame.locator('.raw-table-nav').getByRole('button', { name: 'T1_2_entity', exact: true }).click()
    await expect(frame.locator('.raw-grid tbody tr')).toHaveCount(52, { timeout: 20_000 })

    const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_2_entity', limit: 1 })
    const row = rows.rows[0]!
    const pk = { id: row.id }
    await sm.request('plugin:story', 'story.mutateRows', { path: db, table: 'T1_2_entity', body: { updates: [{ pk, values: { name: '外部改E2E' }, base: row }] } })

    const firstName = frame.locator('.raw-grid tbody tr').first().locator('td[data-column="name"] input')
    await firstName.fill('本地改E2E')
    await frame.locator('.raw-actions button.primary').click()
    await expect(frame.locator('.banner.warn')).toContainText('数据已被外部修改', { timeout: 20_000 })
    await expect(frame.locator('.conflict-list li')).toHaveCount(1)
  } finally {
    await sm.dispose()
  }
})


test('图谱：称呼与知晓节点生成对应边', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-graph-connect-'))
  const db = path.join(userDataDir, 'graph-connect.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    const before = await sm.request<{ nodes: Array<{ id: string; type: string }> }>('plugin:story', 'story.graph', { path: db })
    const entities = before.nodes.filter((node) => node.type === 'entity')
    const beat = before.nodes.find((node) => node.type === 'beat')!
    const created = await sm.request<{ id?: number; row?: { id: number } }>('plugin:story', 'story.createRecord', {
      path: db,
      type: 'fact',
      fields: { statement: 'E2E新事实', kind: 'event', truth: 1, about_entity_id: entities[0]!.id.split(':')[1], reader_reveal_beat_id: -1, importance: 3 },
    })
    const factId = created.row?.id ?? created.id!
    await sm.request('plugin:story', 'story.createRecord', {
      path: db,
      type: 'alias',
      fields: { target_entity_id: entities[0]!.id.split(':')[1], from_entity_id: entities[1]!.id.split(':')[1], alias: 'E2E称谓', type: 'nickname' },
    })
    await sm.request('plugin:story', 'story.createRecord', {
      path: db,
      type: 'knowledge',
      fields: { fact_id: factId, entity_id: entities[0]!.id.split(':')[1], state: 'knows', since_beat_id: beat.id.split(':')[1] },
    })
    const after = await sm.request<{ nodes: Array<{ id: string; type: string; label: string }>; edges: Array<{ type: string; source: string; target: string }> }>('plugin:story', 'story.graph', { path: db })
    const alias = after.nodes.find((node) => node.type === 'alias' && node.label === 'E2E称谓')!
    const knowledge = after.nodes.find((node) => node.type === 'knowledge')!
    expect(alias).toBeTruthy()
    expect(knowledge).toBeTruthy()
    expect(after.edges.filter((edge) => edge.type === 'entity_alias' && edge.target === alias.id)).toHaveLength(2)
    expect(after.edges.filter((edge) => edge.type === 'knowledge_fact' && edge.source === knowledge.id)).toHaveLength(1)
    expect(after.edges.filter((edge) => edge.type === 'knowledge_entity' && edge.source === knowledge.id)).toHaveLength(1)
    expect(after.edges.filter((edge) => edge.type === 'knowledge_beat' && edge.source === knowledge.id)).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

test('详情：P0 六类节点都能打开', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-detail-p0-'))
  const db = path.join(userDataDir, 'detail-p0.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    const graph = await sm.request<{ nodes: Array<{ id: string; type: string }> }>('plugin:story', 'story.graph', { path: db })
    for (const type of ['entity', 'beat', 'relation', 'fact', 'foreshadow', 'scene']) {
      const node = graph.nodes.find((item) => item.type === type)!
      expect(node, type).toBeTruthy()
      await sm.request('plugin:story', 'story.openDetail', { path: db, type, id: Number(node.id.split(':')[1]) })
      const groups = await sm.windows({ typeId: 'story-detail' })
      const group = groups.find((item) => item.tabs.some((tab) => tab.typeId === 'story-detail'))!
      expect(group, type).toBeTruthy()
      const tab = group.tabs.filter((item) => item.typeId === 'story-detail').at(-1)!
      await sm.command(`window.focus-tab:${tab.id}`)
      await sm.waitForReady(group.id)
      const frame = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))!
      await expect(frame.locator('.detail-top h1')).toBeVisible({ timeout: 20_000 })
      await expect(frame.locator('.banner.error')).toHaveCount(0)
      await sm.closeWindow(group.id, true)
    }
  } finally {
    await sm.dispose()
  }
})

test('设置：打开已有故事库直接开正文', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-open-existing-'))
  const db = path.join(userDataDir, 'open-existing.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_OPEN_FILE: db },
  })
  try {
    await sm.command('story.settings')
    const groups = await sm.windows({ typeId: 'story-settings' })
    const settings = groups[0]!
    await sm.waitForReady(settings.id)
    const settingsTab = settings.tabs.find((tab) => tab.typeId === 'story-settings')!
    await sm.command(`window.focus-tab:${settingsTab.id}`)
    const frame = sm.page.frames().find((item) => item.url().includes(`windowId=${settingsTab.id}`))!
    const openExisting = frame.locator('button', { hasText: '打开已有库' })
    await expect(openExisting).toBeVisible({ timeout: 20_000 })
    await openExisting.focus()
    await openExisting.click()
    await expect.poll(async () => ({
      opened: (await sm.windows({ typeId: 'story-graph' })).length > 0,
      errors: await frame.locator('.error-text').allTextContents(),
    }), { timeout: 15_000 }).toEqual({ opened: true, errors: [] })
    const graph = (await sm.windows({ typeId: 'story-graph' }))[0]!
    await expect(sm.frame(graph.id).locator('.writing-editor')).toBeVisible({ timeout: 30_000 })
  } finally {
    await sm.dispose()
  }
})

test('设置：从最近库迁移旧 schema', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-migrate-'))
  const db = path.join(userDataDir, 'old.db')
  fs.copyFileSync(legacyDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.projects.add', { path: db })
    await sm.command('story.settings')
    const group = (await sm.windows({ typeId: 'story-settings' }))[0]!
    await sm.waitForReady(group.id)
    const tab = group.tabs.find((item) => item.typeId === 'story-settings')!
    const frame = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))!
    const row = frame.locator('.recent-row', { hasText: db })
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.locator('button', { hasText: '迁移' }).click()
    await expect.poll(async () => {
      const schema = await sm.request<{ schemaVersion: number }>('plugin:story', 'story.schema', { path: db })
      return schema.schemaVersion
    }, { timeout: 60_000 }).toBe(26)
  } finally {
    await sm.dispose()
  }
})


test('原始数据：多选并批量删除', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-raw-bulk-'))
  const db = path.join(userDataDir, 'raw-bulk.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.locator('.story-data-nav summary').click()
    await frame.locator('.raw-table-nav').getByRole('button', { name: 'T1_2_entity', exact: true }).click()
    await expect(frame.locator('.raw-grid tbody tr')).toHaveCount(52, { timeout: 20_000 })
    const checks = frame.locator('.raw-grid tbody tr td:first-child input')
    await checks.nth(0).check()
    await checks.nth(1).check()
    await frame.locator('.raw-actions button', { hasText: '删除选中' }).click()
    await expect(frame.locator('.raw-modal')).toBeVisible()
    await frame.locator('.raw-modal button.danger').click()
    await expect(frame.locator('.raw-grid tbody tr')).toHaveCount(50, { timeout: 20_000 })
    const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_2_entity', limit: 500 })
    expect(rows.rows).toHaveLength(50)
  } finally {
    await sm.dispose()
  }
})

test('详情：P1 九类都能打开', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const graph = await sm.request<{ nodes: Array<{ id: string; type: string }> }>('plugin:story', 'story.graph', { path: currentDb })
    const types = ['alias', 'knowledge', 'timeline', 'plotline', 'theme', 'world_rule', 'shot', 'episode', 'manuscript']
    for (const type of types) {
      const node = graph.nodes.find((item) => item.type === type)
      expect(node, type).toBeTruthy()
      await sm.request('plugin:story', 'story.openDetail', { path: currentDb, type, id: Number(node!.id.split(':')[1]) })
      const deadline = Date.now() + 15_000
      let frame
      while (Date.now() < deadline) {
        const groups = await sm.windows({ typeId: 'story-detail' })
        for (const group of groups) {
          for (const tab of group.tabs.filter((item) => item.typeId === 'story-detail')) {
            const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
            if (!candidate) continue
            if (await candidate.locator('.detail-top h1').count()) {
              await sm.command(`window.focus-tab:${tab.id}`)
              frame = candidate
              break
            }
          }
          if (frame) break
        }
        if (frame) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(frame, type).toBeTruthy()
      await expect(frame!.locator('.detail-top h1')).toBeVisible()
      await expect(frame!.locator('.banner.error')).toHaveCount(0)
    }
  } finally {
    await sm.dispose()
  }
})

test('详情：P1 称谓保存', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-alias-save-'))
  const db = path.join(userDataDir, 'alias.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const graph = await sm.request<{ nodes: Array<{ id: string; type: string }> }>('plugin:story', 'story.graph', { path: db })
    const node = graph.nodes.find((item) => item.type === 'alias')!
    await sm.request('plugin:story', 'story.openDetail', { path: db, type: 'alias', id: Number(node.id.split(':')[1]) })
    const deadline = Date.now() + 15_000
    let frame
    while (Date.now() < deadline) {
      const groups = await sm.windows({ typeId: 'story-detail' })
      for (const group of groups) {
        for (const tab of group.tabs.filter((item) => item.typeId === 'story-detail')) {
          const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
          if (!candidate) continue
          if (await candidate.locator('[data-field="alias"] input').count()) {
            await sm.command(`window.focus-tab:${tab.id}`)
            frame = candidate
            break
          }
        }
        if (frame) break
      }
      if (frame) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(frame).toBeTruthy()
    await frame!.locator('[data-field="alias"] input').fill('E2E称谓')
    await frame!.locator('button.primary', { hasText: '保存' }).click()
    await expect.poll(async () => {
      const record = await sm.request<{ fields: Record<string, unknown> }>('plugin:story', 'story.record', { path: db, type: 'alias', id: Number(node.id.split(':')[1]) })
      return record.fields.alias
    }, { timeout: 15_000 }).toBe('E2E称谓')
  } finally {
    await sm.dispose()
  }
})

test('任务页：打开任务管理', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: currentDb })
    const [group] = await sm.windows({ typeId: 'story-graph' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.locator('.story-sidebar').getByRole('button', { name: '创作助手', exact: true }).click()
    await frame.locator('button', { hasText: '打开任务管理' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'tasks' })).length, { timeout: 15_000 }).toBe(1)
    const [tasks] = await sm.windows({ typeId: 'tasks' })
    const tab = tasks!.tabs.find((item) => item.typeId === 'tasks')!
    expect(tab.title).toContain('任务管理')
  } finally {
    await sm.dispose()
  }
})

test('详情：世界观必填校验与保存', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-world-rule-'))
  const db = path.join(userDataDir, 'world.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    await sm.request('plugin:story', 'story.openDetail', { path: db, type: 'world_rule', draft: true })
    const deadline = Date.now() + 15_000
    let frame
    while (Date.now() < deadline) {
      const groups = await sm.windows({ typeId: 'story-detail' })
      for (const group of groups) {
        for (const tab of group.tabs.filter((item) => item.typeId === 'story-detail')) {
          const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
          if (!candidate) continue
          if (await candidate.locator('[data-field="name"] input').count()) {
            await sm.command(`window.focus-tab:${tab.id}`)
            frame = candidate
            break
          }
        }
        if (frame) break
      }
      if (frame) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(frame).toBeTruthy()
    await frame!.locator('[data-field="name"] input').fill('E2E规则')
    await frame!.locator('button.primary', { hasText: '保存' }).click()
    await expect(frame!.locator('.banner.error')).toBeVisible({ timeout: 10_000 })
    await expect(frame!.locator('.banner.error')).toContainText(/statement|必填|NOT NULL/)
    await frame!.locator('[data-field="statement"] textarea').fill('这条规则用于端到端测试。')
    await frame!.locator('button.primary', { hasText: '保存' }).click()
    await expect.poll(async () => {
      const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_8_world_rule', limit: 100 })
      return rows.rows.some((row) => row.name === 'E2E规则' && row.statement === '这条规则用于端到端测试。')
    }, { timeout: 15_000 }).toBe(true)
  } finally {
    await sm.dispose()
  }
})

test('图谱：搜索选中后 Delete 删除节点', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-delete-'))
  const db = path.join(userDataDir, 'delete.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const deadline = Date.now() + 20_000
    let frame
    while (Date.now() < deadline) {
      const groups = await sm.windows({ typeId: 'story-graph' })
      for (const group of groups) {
        for (const tab of group.tabs.filter((item) => item.typeId === 'story-graph')) {
          const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
          if (!candidate) continue
          if (await candidate.locator('.graph-canvas').count()) {
            await sm.command(`window.focus-tab:${tab.id}`)
            frame = candidate
            break
          }
        }
        if (frame) break
      }
      if (frame) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(frame).toBeTruthy()
    await frame!.getByRole('button', { name: '图谱', exact: true }).click()
    await expect(frame!.locator('.graph-canvas')).toBeVisible({ timeout: 20_000 })
    const search = frame!.locator('.graph-search input')
    await search.fill('叶小舟')
    await search.press('Enter')
    await expect(frame!.locator('.graph-search-results button').first()).toBeVisible({ timeout: 15_000 })
    await frame!.locator('.graph-search-results button').first().click()
    await frame!.locator('.graph-canvas').focus()
    await frame!.locator('.graph-canvas').press('Delete')
    await expect(frame!.locator('.graph-modal')).toBeVisible({ timeout: 10_000 })
    for (const blocker of await frame!.locator('.graph-modal .delete-blocker select').all()) {
      await blocker.selectOption(await blocker.locator('option[value="null"]').count() ? 'null' : 'delete')
    }
    await frame!.locator('.graph-modal button.danger', { hasText: '确认删除' }).click()
    await expect.poll(async () => {
      const rows = await sm.request<{ rows: Array<Record<string, unknown>> }>('plugin:story', 'story.rows', { path: db, table: 'T1_2_entity', limit: 100 })
      return rows.rows.filter((row) => row.name === '叶小舟').length
    }, { timeout: 20_000 }).toBe(0)
  } finally {
    await sm.dispose()
  }
})

test('升级：旧 story 标签恢复时被丢弃并提示', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-upgrade-'))
  const db = path.join(userDataDir, 'upgrade.db')
  fs.copyFileSync(currentDb, db)
  const first = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  await first.request('plugin:story', 'story.openGraph', { path: db })
  await expect.poll(async () => (await first.windows({ typeId: 'story-graph' })).length, { timeout: 20_000 }).toBe(1)
  await first.page.waitForTimeout(900)
  await first.close()
  await first.dispose()

  const workspaceFile = path.join(userDataDir, 'workspace.json')
  const snapshot = JSON.parse(fs.readFileSync(workspaceFile, 'utf8')) as {
    groups: Array<{ activeTabId: string; tabs: Array<Record<string, unknown>> }>
  }
  const group = snapshot.groups[0]
  group.tabs.push({
    id: 'w999',
    typeId: 'story',
    pluginId: 'story',
    title: '故事',
    dedupeKey: null,
    sessionState: null,
  })
  fs.writeFileSync(workspaceFile, JSON.stringify(snapshot))

  const second = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    await expect.poll(async () => (await second.windows({ typeId: 'story' })).length, { timeout: 10_000 }).toBe(0)
    await expect.poll(async () => (await second.windows({ typeId: 'story-graph' })).length, { timeout: 10_000 }).toBe(1)
    await expect(second.page.locator('.toast', { hasText: '旧故事窗口已升级' })).toBeVisible({ timeout: 10_000 })
  } finally {
    await second.dispose()
  }
})

test('空库：图谱空态与概览零计数', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-empty-'))
  const db = path.join(userDataDir, 'empty.db')
  const { execFileSync } = await import('node:child_process')
  execFileSync(PYTHON, ['-c', `from storydb.db.database import create_db; import sqlite3; create_db(${JSON.stringify(db)}); con=sqlite3.connect(${JSON.stringify(db)}); con.execute("INSERT INTO T0_1_meta(id,title,kind,language) VALUES(1,'空库','novel','zh')"); con.commit(); con.close()`])
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    await sm.request('plugin:story', 'story.openGraph', { path: db })
    const deadline = Date.now() + 20_000
    let frame
    while (Date.now() < deadline) {
      const groups = await sm.windows({ typeId: 'story-graph' })
      for (const group of groups) {
        for (const tab of group.tabs.filter((item) => item.typeId === 'story-graph')) {
          const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
          if (!candidate) continue
          if (await candidate.locator('.graph-canvas').count()) {
            await sm.command(`window.focus-tab:${tab.id}`)
            frame = candidate
            break
          }
        }
        if (frame) break
      }
      if (frame) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(frame).toBeTruthy()
    await frame!.getByRole('button', { name: '图谱', exact: true }).click()
    await expect(frame!.locator('.graph-empty')).toContainText('这个库里还没有可显示的节点', { timeout: 20_000 })
    await frame!.locator('button', { hasText: '概览' }).click()
    await expect(frame!.locator('.stat', { hasText: '实体' }).first()).toContainText('0', { timeout: 20_000 })
  } finally {
    await sm.dispose()
  }
})


test('详情关联通过名称选择外键，可新增、编辑并删除', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-related-'))
  const db = path.join(userDataDir, 'related.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { node: beat } = await sm.request<{ node: { id: number } }>('plugin:story', 'story.createRecord', {
      path: db, type: 'beat', fields: { title: '关联验收', ordinal: 901 },
    })
    const { node: entity } = await sm.request<{ node: { id: number } }>('plugin:story', 'story.createRecord', {
      path: db, type: 'entity', fields: { name: '关联验收人物', kind: 'character' },
    })
    await sm.request('plugin:story', 'story.openDetail', { path: db, type: 'beat', id: beat.id })
    const [group] = await sm.windows({ typeId: 'story-detail' })
    await sm.waitForReady(group!.id)
    const frame = sm.frame(group!.id)
    await frame.getByRole('button', { name: '关联记录', exact: true }).click()
    await frame.getByRole('button', { name: '新增出场与参与' }).click()
    const editor = frame.locator('.relation-fields')
    await editor.getByRole('combobox', { name: '实体', exact: true }).selectOption({ label: '关联验收人物' })
    await frame.locator('.detail-actions .primary').click()
    const related = async () => (await sm.request<{ related: Record<string, Array<{ entity_id: number; role: string }>> }>('plugin:story', 'story.record', { path: db, type: 'beat', id: beat.id })).related.T2_2_beat_entity
    await expect.poll(related).toEqual([expect.objectContaining({ entity_id: entity.id, role: 'actor' })])
    const card = frame.locator('.relation-item').filter({ hasText: '关联验收人物' })
    await card.getByRole('button', { name: '查看与编辑' }).click()
    await card.getByLabel('角色').selectOption('witness')
    await frame.locator('.detail-actions .primary').click()
    await expect.poll(related).toEqual([expect.objectContaining({ entity_id: entity.id, role: 'witness' })])
    await card.getByRole('button', { name: '删除', exact: true }).click()
    await frame.locator('.detail-actions .primary').click()
    await expect.poll(related).toEqual([])
  } finally {
    await sm.dispose()
  }
})

test('摘要分析显示阶段、兼容模型的包装格式，并在确认后写入', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-beat-summary-'))
  const db = path.join(userDataDir, 'summary.db')
  fs.copyFileSync(currentDb, db)
  const name = '验收用送信人'
  let modelInput = ''
  const result = {
    beat: { title: '送来的信' },
    summary: '[[entity:1|叶小舟]]拆开了信。',
    reply: '**整理完成**，请核对出场人物。',
    nodes: [{ op: 'create', ref: '@person', entity: { name, kind: 'character' } }],
    related: [{ table: 'T2_2_beat_entity', create: [{ entity_id: '@person' }], update: [], delete: [] }],
  }
  const api = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.once('end', () => {
      modelInput = JSON.parse(Buffer.concat(chunks).toString()).messages[1].content
      setTimeout(() => {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
          usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
        }))
      }, 2200)
    })
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const address = api.address() as { port: number }
  let sm: StoryMakerApp | undefined
  try {
    sm = await StoryMakerApp.launch({
      userDataDir, env: {
        STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '1',
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      },
    })
    await sm.request('plugin:story', 'story.settings.set', {
      llm: { key: 'local-test-token', model: 'model', baseUrl: `http://127.0.0.1:${address.port}` },
    })
    await sm.resizeMainWindow(900, 720)
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openDetail', {
      path: db, type: 'beat', draft: true,
    })
    const frame = sm.frame(groupId)
    const analysis = frame.locator('.beat-summary')
    const insertAt = frame.getByLabel('插入位置')
    await expect(insertAt).toHaveValue('')
    const memory = frame.locator('.beat-summary .story-memory')
    await memory.locator(':scope > summary').click()
    await expect(memory.getByLabel('叙事位置')).toHaveCount(0)
    await insertAt.selectOption('end')
    await expect(memory.getByLabel('叙事位置')).toHaveCount(0)
    const entry = memory.locator('.memory-entry').filter({ hasText: '潮汐异常' }).first()
    await entry.locator(':scope > summary').click()
    const rememberedSummary = entry.locator('dt:text-is("摘要") + dd')
    await expect(rememberedSummary).toContainText('叶小舟发现潮位与旧表格不符')
    const layout = await rememberedSummary.evaluate((description) => {
      const range = document.createRange()
      range.selectNodeContents(description)
      return {
        textWidth: description.getBoundingClientRect().width,
        listWidth: description.closest('dl')!.getBoundingClientRect().width,
        lines: new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size,
      }
    })
    expect(layout.textWidth).toBeGreaterThan(layout.listWidth * 0.6)
    expect(layout.lines).toBeLessThanOrEqual(4)
    await insertAt.selectOption({ index: 3 })
    await memory.locator('.memory-controls select').first().selectOption('objective')
    await expect(memory.getByLabel('叙事位置')).toHaveCount(0)
    const list = memory.getByRole('region', { name: '节点列表' })
    const pinned = memory.getByRole('region', { name: '已固定节点' })
    await list.getByLabel('节点类型').selectOption('beat')
    await list.getByRole('searchbox').fill('潮汐异常')
    await list.getByRole('button', { name: '修改', exact: true }).click()
    await list.getByLabel('标题', { exact: true }).fill('仅本次分析使用的拍名')
    await list.getByRole('button', { name: '保存上下文修改' }).click()
    await expect(pinned).toContainText('仅本次分析使用的拍名')
    await memory.locator(':scope > summary').click()
    const editor = frame.getByRole('textbox', { name: '摘要' })
    const pickReference = async () => {
      await editor.fill('/叶小舟')
      await frame.getByRole('group', { name: '引用故事节点或批注' }).getByRole('button', { name: '叶小舟 实体', exact: true }).click()
    }
    const chip = editor.getByRole('button', { name: '移除引用 叶小舟' })
    await pickReference()
    await expect(chip).toBeVisible()
    await chip.click()
    await expect(editor).toHaveText('')
    await pickReference()
    await editor.press('End')
    await editor.press('Backspace')
    await expect(chip).toHaveCount(0)
    await pickReference()
    await expect(chip).toBeVisible()
    await expect(analysis.getByText('技能', { exact: true })).toHaveCount(0)
    await analysis.getByRole('button', { name: '分析摘要' }).click()
    await expect(analysis.getByLabel('摘要分析进度')).toBeVisible()
    await expect(analysis.getByRole('status')).toContainText('分析摘要')
    const apply = analysis.getByRole('button', { name: '应用变更…' })
    await expect(apply).toBeVisible()
    await expect(analysis.getByRole('article', { name: '助手回答' }).locator('strong')).toHaveText('整理完成')
    await expect(analysis.getByRole('region', { name: '节点', exact: true }).getByText('新增实体')).toBeVisible()
    await expect(analysis.getByRole('region', { name: '关联', exact: true }).getByText('新增出场与参与')).toBeVisible()
    expect(JSON.parse(modelInput)['本次故事记忆'].entries).toContainEqual(expect.objectContaining({
      type: 'beat', label: '仅本次分析使用的拍名',
    }))
    await analysis.getByLabel('修改标题', { exact: true }).fill('确认前改过的标题')
    const involvement = analysis.locator('.summary-change').filter({ hasText: '新增出场与参与' })
    await involvement.locator('summary').click()
    await expect(involvement.getByLabel('修改实体').locator('option:checked')).toHaveText(name)
    await involvement.getByLabel('修改实体').selectOption({ label: '叶小舟' })
    const search = () => sm!.request<{ results: Array<{ label: string }> }>('plugin:story', 'story.search', { path: db, q: name })
    expect((await search()).results).toHaveLength(0)
    await apply.click()
    await expect.poll(async () => (await search()).results.map((node) => node.label)).toContain(name)
    await expect(frame.getByRole('textbox', { name: '摘要' })).toHaveText('叶小舟拆开了信。')
    const { rows } = await sm.request<{ rows: Array<{ id: number; title: string }> }>('plugin:story', 'story.rows', {
      path: db, table: 'T2_1_beat', order: 'ordinal', limit: 4,
    })
    expect(rows[1]?.title).toBe('确认前改过的标题')
    const beat = await sm.request<{ related: { T2_2_beat_entity: Array<{ entity_id: number }> } }>('plugin:story', 'story.record', {
      path: db, type: 'beat', id: rows[1]?.id,
    })
    expect(beat.related.T2_2_beat_entity[0]?.entity_id).toBe(1)
    await sm.command('tasks.open')
    const [tasks] = await sm.windows({ typeId: 'tasks' })
    const taskFrame = sm.frame(tasks!.id)
    const task = taskFrame.locator('.task-row').filter({ hasText: '分析情节摘要' })
    await expect(task).toContainText('120 token')
    await task.click()
    await expect(taskFrame.locator('.facts')).toContainText('输入 80')
    await expect(taskFrame.locator('.facts')).toContainText('输出 40')
  } finally {
    await sm?.dispose()
    await new Promise<void>((resolve, reject) => api.close((error) => error ? reject(error) : resolve()))
  }
})

test('轨道可拖动、保存并在丢弃修改前确认', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-track-edit-'))
  const db = path.join(userDataDir, 'track.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({
    userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '0,1' },
  })
  try {
    const { groupId, windowId } = await sm.request<{ groupId: string; windowId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('button', { name: '轨道', exact: true }).click()
    const shot = frame.locator('.shot-track .track-clip').first()
    await expect(shot).toBeVisible()
    await shot.click()
    await expect(frame.getByLabel('内嵌节点详情').locator('h1')).toContainText('#')
    const id = Number((await shot.getAttribute('data-id'))!.split(':')[1])
    const fixedShot = frame.locator(`.shot-track .track-clip[data-id="shot:${id}"]`)
    const record = () => sm.request<{ fields: { start_ms: number; end_ms: number; time_ms: number } }>(
      'plugin:story', 'story.record', { path: db, type: 'shot', id },
    )
    const before = (await record()).fields
    const drag = async (clip: typeof shot, dx: number) => {
      await clip.scrollIntoViewIfNeeded()
      const box = (await clip.boundingBox())!
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      await sm.page.mouse.move(x, y)
      await sm.page.mouse.down()
      await sm.page.mouse.move(x + dx, y, { steps: 5 })
      await sm.page.mouse.up()
    }
    await drag(fixedShot, 28)
    const save = frame.getByRole('button', { name: '保存轨道' })
    await expect(save).toBeEnabled()
    expect((await record()).fields.start_ms).toBe(before.start_ms)
    await save.click()
    await expect.poll(async () => (await record()).fields.start_ms).toBeGreaterThan(before.start_ms)
    expect((await record()).fields.time_ms).toBe(before.time_ms)
    await expect(save).toBeDisabled()

    const endGrip = fixedShot.locator('[data-edge="end"]')
    await drag(endGrip, 22)
    await expect(save).toBeEnabled()
    await sm.request('main', 'window.close', { id: windowId })
    expect(await sm.windowById(groupId)).toBeTruthy()
    await sm.request('main', 'window.close', { id: windowId })
    await expect.poll(async () => countTabs(sm, 'story-graph')).toBe(0)
    expect((await record()).fields.time_ms).toBe(before.time_ms)
  } finally { await sm.dispose() }
})

test('全图拖至同类节点时可选择关联或预览合并', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-drag-merge-'))
  const db = path.join(userDataDir, 'merge.db')
  const { execFileSync } = await import('node:child_process')
  execFileSync(PYTHON, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', db])
  const sm = await StoryMakerApp.launch({
    userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '1' },
  })
  try {
    for (const name of ['来源人物', '对象人物']) await sm.request('plugin:story', 'story.createRecord', { path: db, type: 'entity', fields: { name, kind: 'character' } })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('button', { name: '图谱', exact: true }).click()
    await expect(frame.locator('.graph-meta')).toContainText('3 / 3 节点')
    await frame.locator('.graph-types button', { hasText: '实体' }).click()
    const canvas = frame.getByLabel('节点图谱')
    const nodeCenters = () => canvas.evaluate((element: HTMLCanvasElement) => {
      const { width, height } = element
      const colors = element.getContext('2d')!.getImageData(0, 0, width, height).data
      const marks = new Set<number>()
      for (let cell = 0; cell < width * height; cell++) {
        const i = cell * 4
        if (colors[i] === 63 && colors[i + 1] === 127 && colors[i + 2] === 111) marks.add(cell)
      }
      const centers: Array<{ x: number; y: number }> = []
      while (marks.size) {
        const start = marks.values().next().value!
        const cluster = [start]
        marks.delete(start)
        let x = 0
        let y = 0
        for (const pixel of cluster) {
          x += pixel % width
          y += Math.floor(pixel / width)
          for (const next of [pixel - 1, pixel + 1, pixel - width, pixel + width]) {
            if (marks.delete(next)) cluster.push(next)
          }
        }
        if (cluster.length > 10) centers.push({ x: x / cluster.length * element.clientWidth / width, y: y / cluster.length * element.clientHeight / height })
      }
      return centers
    })
    const drop = async () => {
      await frame.getByRole('button', { name: '重新布局' }).click()
      await expect(frame.locator('.graph-loading')).toHaveCount(0)
      const points = await nodeCenters()
      expect(points).toHaveLength(2)
      const rect = (await canvas.boundingBox())!
      const [a, b] = points
      await sm.page.mouse.move(rect.x + a!.x, rect.y + a!.y)
      await sm.page.mouse.down()
      await sm.page.mouse.move(rect.x + b!.x, rect.y + b!.y, { steps: 8 })
      await sm.page.mouse.up()
    }
    await drop()
    const prompt = frame.getByRole('dialog', { name: '选择节点操作' })
    await prompt.getByRole('button', { name: '建立关联' }).click()
    await frame.getByRole('button', { name: '确认建立关联' }).click()
    await expect(frame.locator('.graph-meta')).toContainText('2 / 4 节点')
    await drop()
    await prompt.getByRole('button', { name: '检查合并内容' }).click()
    const preview = frame.getByRole('dialog', { name: '核对合并' })
    await preview.getByLabel('名称').selectOption('custom')
    await preview.getByLabel('修改名称').fill('合并后的角色')
    await preview.getByRole('button', { name: '确认合并…' }).click()
    await expect(frame.locator('.graph-meta')).toContainText('1 / 2 节点')
    const { results } = await sm.request<{ results: Array<{ label: string }> }>('plugin:story', 'story.search', { path: db, q: '合并后的角色' })
    expect(results[0]?.label).toBe('合并后的角色')
  } finally { await sm.dispose() }
})

test('空故事库可从轨道新建稿件、章节、场景、镜头与拍', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-track-create-'))
  const db = path.join(userDataDir, 'new.db')
  const { execFileSync } = await import('node:child_process')
  execFileSync(PYTHON, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', db])
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('button', { name: '轨道', exact: true }).click()
    const detail = frame.getByLabel('内嵌节点详情')
    const create = async (type: string, label: string, field?: string) => {
      await frame.getByLabel('轨道新增节点', { exact: true }).selectOption(type)
      if (field) await detail.locator(`.field[data-field="${field}"] input`).fill(`轨道${label}`)
      await detail.getByRole('button', { name: '保存', exact: true }).click()
      await expect(detail.locator('.detail-foot')).toContainText('已保存')
    }
    await create('manuscript', '稿件', 'title')
    await expect(frame.getByLabel('轨道稿件').locator('option:checked')).toHaveText(/轨道稿件/)
    await create('episode', '章节', 'title')
    await expect(frame.getByLabel('轨道章节').locator('option:checked')).toHaveText(/轨道章节/)
    await create('scene', '场景', 'slugline')
    await expect(frame.getByText('本章场景暂无镜头')).toBeVisible()
    await expect(frame.getByLabel('时间标尺')).toHaveCount(0)
    await frame.locator('.track-scenes').getByRole('button', { name: '轨道场景' }).click()
    await create('shot', '镜头')
    await frame.locator('.scene-track .track-clip').first().click()
    await create('beat', '拍', 'title')
    await expect(frame.locator('.beat-track .track-clip')).toContainText('轨道拍')
    const shot = frame.locator('.shot-track .track-clip').first()
    await shot.click()
    await frame.getByLabel('新增位置').selectOption('before')
    await frame.getByLabel('轨道新增节点', { exact: true }).selectOption('shot')
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    await expect(frame.locator('.shot-track .track-clip')).toHaveCount(2)
    expect(await countTabs(sm, 'story-detail')).toBe(0)
  } finally { await sm.dispose() }
})

test('分镜库的镜头跨分页显示，并可按稿件切换轨道章节', async ({ tmpDir }) => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const { execFileSync } = await import('node:child_process')
  const db = path.join(tmpDir, '灯塔分镜.db')
  const counts = JSON.parse(execFileSync(PYTHON, ['-c', `
import json, sqlite3, sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).as_uri() + '?mode=ro', uri=True) as original, sqlite3.connect(sys.argv[2]) as copy:
    original.backup(copy)
    shots = copy.execute("""SELECT d.id, e.id, count(sh.id)
        FROM T3_5_manuscript d JOIN T3_1_episode e ON e.manuscript_id=d.id
        JOIN T3_2_scene s ON s.episode_id=e.id JOIN T3_4_shot sh ON sh.scene_id=s.id
        GROUP BY d.id, e.id ORDER BY e.no, e.id""").fetchall()
    print(json.dumps({"timed": shots, "untimed": copy.execute("SELECT min(id) FROM T3_5_manuscript").fetchone()[0]}))
`, paginationDb, db], { encoding: 'utf8' })) as { timed: [number, number, number][]; untimed: number }
  const [timedDraft, timedEpisode, chapterShots] = counts.timed[0]!
  const draftShots = counts.timed.filter(([draft]) => draft === timedDraft).reduce((sum, [,, count]) => sum + count, 0)
  expect(draftShots).toBeGreaterThan(500)

  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('button', { name: '轨道', exact: true }).click()
    const drafts = frame.getByLabel('轨道稿件')
    const chapters = frame.getByLabel('轨道章节')
    await expect(drafts).toHaveValue(String(timedDraft))
    await expect(chapters).toHaveValue(String(timedEpisode))
    await expect(chapters.locator('option')).toHaveCount(counts.timed.filter(([draft]) => draft === timedDraft).length)
    await expect(frame.locator('.shot-track .track-clip')).toHaveCount(chapterShots)
    await drafts.selectOption(String(counts.untimed))
    await expect(chapters.locator(`option[value="${timedEpisode}"]`)).toHaveCount(0)
    await expect(frame.getByText('本章场景暂无镜头')).toBeVisible()
    await frame.getByRole('button', { name: '编排', exact: true }).click()
    const draft = frame.locator('tr.manuscript').filter({ has: frame.locator('td.num', { hasText: new RegExp(`^${timedDraft}$`) }) })
    await expect(draft.locator('.tree-summary')).toContainText(`${draftShots} 镜`)
    const scenes = frame.locator('tr.scene')
    const timedScene = scenes.filter({ has: frame.locator('.tree-summary', { hasText: /^[1-9]\d* 镜$/ }) }).first()
    await timedScene.getByRole('button', { name: /^展开 / }).click()
    await expect(frame.locator('tr.shot').first()).toBeVisible()
  } finally { await sm.dispose() }
})

test('只有当前节点的摘要文本进入编辑历史，保存后仍可撤销', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-history-'))
  const db = path.join(userDataDir, 'history.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openDetail', { path: db, type: 'beat', id: 1 })
    const frame = sm.frame(groupId)
    const summary = frame.getByRole('textbox', { name: '摘要', exact: true })
    const record = () => sm.request<{ fields: { summary: string } }>('plugin:story', 'story.record', { path: db, type: 'beat', id: 1 })
    const original = (await record()).fields.summary
    await expect(summary).toHaveText(original)
    const modified = '改写拍摘要，用于检测跨焦点撤销。'
    await summary.fill(modified)
    await frame.locator('.detail-top h1').click()
    await sm.request('main', 'window.focus', { id: 'g1' })

    await sm.command('app.undo')
    await expect(summary).toHaveText(modified)
    await sm.focusWindow((await sm.windowById(groupId))!.activeTabId)
    await sm.command('app.undo')
    await expect(summary).toHaveText(original)
    await sm.command('app.redo')
    await expect(summary).toHaveText(modified)

    const save = frame.getByRole('button', { name: '保存', exact: true })
    await save.click()
    await expect.poll(async () => (await record()).fields.summary).toBe(modified)
    await expect(frame.locator('.detail-foot')).toHaveText(/^已保存 /)
    const before = (await sm.windowById(groupId))!.geometry
    await sm.request('main', 'window.maximize', { id: groupId })
    const maximized = (await sm.windowById(groupId))!.geometry
    expect(maximized).not.toEqual(before)

    await sm.command('app.undo')
    await expect(summary).toHaveText(original)
    expect((await record()).fields.summary).toBe(modified)
    expect((await sm.windowById(groupId))!.geometry).toEqual(maximized)

    await sm.command('app.redo')
    await expect(summary).toHaveText(modified)
    await expect(save).toBeDisabled()

    await summary.fill('这次通过键盘撤销。')
    await summary.press('ControlOrMeta+z')
    await expect(summary).toHaveText(modified)
    expect((await sm.windowById(groupId))!.geometry).toEqual(maximized)
  } finally { await sm.dispose() }
})

test('后台建库操作不进入编辑历史', async () => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-job-history-'))
  const db = path.join(userDataDir, 'created.db')
  const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { job } = await sm.request<{ job: { id: string } }>('plugin:story', 'story.jobs.start', {
      kind: 'init_story', path: db, args: { title: '可撤销的故事库', kind: 'novel' },
    })
    await expect.poll(async () => (await sm.request<{ job: { state: string } }>('plugin:story', 'tasks.detail', { id: job.id })).job.state)
      .toBe('succeeded')
    expect(fs.existsSync(db)).toBeTruthy()
    await sm.command('app.undo')
    expect(fs.existsSync(db)).toBeTruthy()
    await sm.command('app.redo')
    expect(fs.existsSync(db)).toBeTruthy()
  } finally { await sm.dispose() }
})

test('编辑撤销保持当前故事页和侧边栏状态', async ({ tmpDir }) => {
  test.skip(!fs.existsSync(PYTHON), '缺少 StoryDB 测试环境')
  const db = path.join(tmpDir, 'navigation.db')
  fs.copyFileSync(currentDb, db)
  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const nav = frame.getByRole('navigation', { name: '故事页面' })
    const current = nav.locator('button[aria-current=page]')
    await nav.getByText('概览', { exact: true }).click()
    await nav.getByText('图谱', { exact: true }).click()
    await nav.getByText('图谱', { exact: true }).click()
    await frame.getByLabel('隐藏侧边栏').click()
    await expect(nav).toBeHidden()
    await sm.command('app.undo')
    await expect(nav).toBeHidden()
    await sm.command('app.redo')
    await expect(nav).toBeHidden()
    await frame.getByLabel('显示侧边栏').click()
    await expect(current).toHaveText('图谱')
  } finally { await sm.dispose() }
})
