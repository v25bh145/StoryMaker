import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { StoryMakerApp } from '../support/driver'
import { test as storyTest } from '../support/story'
import { storyTestPython } from '../support/story-runtime'

test('首次启动打开教程，导览进度可在关闭和重启后找回', async () => {
  const sm = await StoryMakerApp.launch({ firstRunTutorial: true })
  try {
    await expect.poll(async () => (await sm.windows({ typeId: 'tutorial' })).length).toBe(1)
    const [tutorial] = await sm.windows({ typeId: 'tutorial' })
    const frame = sm.frame(tutorial.id)
    await expect(frame.getByRole('heading', { name: '建立第一个故事库' })).toBeVisible()
    await expect(frame.getByRole('progressbar', { name: '已浏览 1/3 课' })).toBeVisible()
    await frame.getByRole('button', { name: '一句话设想' }).click()
    await expect(frame.getByRole('button', { name: '一句话设想' })).toHaveAttribute('aria-pressed', 'true')
    await expect(frame.getByRole('listitem').filter({ hasText: '生成开场方案' })).toBeVisible()
    await frame.getByRole('button', { name: '打开新建故事库' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'story-new' })).length).toBe(1)
    await sm.closeWindow((await sm.windows({ typeId: 'story-new' }))[0].id)

    await frame.getByRole('button', { name: '下一课' }).click()
    const graph = frame.getByRole('heading', { name: '从图谱找回前情' })
    await expect(graph).toBeFocused()
    await frame.getByText('展开图谱示例').click()
    const screenshot = frame.getByRole('img', { name: /中心是爱丽丝/ })
    await expect.poll(async () => screenshot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '预览改稿' }).click()
    await expect(frame.getByText('确认时只会应用你选中的变更。')).toBeVisible()
    await expect(frame.getByRole('progressbar', { name: '已浏览 3/3 课' })).toBeVisible()
    await frame.getByRole('button', { name: '结束导览' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'tutorial' })).length).toBe(0)

    // restart() 硬退出测试进程，先等插件存储正常完成防抖写入。
    await expect.poll(() => {
      const file = path.join(sm.userDataDir, 'plugin-data', 'tutorial.json')
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).guideProgress?.topic
    }).toBe('assistant')
    await sm.restart()
    expect(await sm.windows({ typeId: 'tutorial' })).toHaveLength(0)
    const help = (await sm.menuTemplate()).find(({ label }) => label === '帮助')
    expect(help?.submenu?.some(({ id }) => id === 'tutorial.open')).toBe(true)
    await sm.command('tutorial.open')
    const [reopened] = await sm.windows({ typeId: 'tutorial' })
    await expect(sm.frame(reopened.id).getByRole('heading', { name: '让创作助手接着写' })).toBeVisible()
    await expect(sm.frame(reopened.id).getByRole('progressbar', { name: '已浏览 3/3 课' })).toBeVisible()
    await sm.command('tutorial.open')
    expect(await sm.windows({ typeId: 'tutorial' })).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

test('窄窗口支持英文搜索、跳转和应用内入口', async () => {
  const sm = await StoryMakerApp.launch({
    env: { STORYMAKER_TEST_LOCALE: 'en-GB' },
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify('dark')),
  })
  try {
    const { id } = await sm.createWindow({ typeId: 'tutorial', geometry: { x: 30, y: 30, width: 500, height: 470 } })
    const frame = sm.frame(id)
    await expect(frame.getByRole('heading', { name: 'Create your first story library' })).toBeVisible()
    await expect(frame.getByRole('combobox', { name: 'Jump to a lesson' })).toBeVisible()
    const menu = () => sm.app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('tutorial.open')?.label)
    await expect.poll(menu).toBe('User Guide')

    const search = frame.getByRole('searchbox', { name: 'Search the guide' })
    await search.fill('zzzz-no-match')
    await expect(frame.getByRole('status')).toHaveText('0 lessons found')
    await search.press('Escape')
    await search.fill('COMPATIBLE ENDPOINT')
    await expect(frame.getByRole('status')).toHaveText('1 lesson found')
    await search.press('Enter')
    await expect(frame.getByRole('heading', { name: 'Set up text and vision models' })).toBeFocused()
    await frame.getByRole('button', { name: 'Open Story Settings' }).click()
    const [settings] = await sm.windows({ typeId: 'settings' })
    await expect(sm.page.frameLocator(`iframe[data-tab-id="${settings.tabs.find((tab) => tab.typeId === 'story-settings')!.id}"]`)
      .getByRole('heading', { name: 'Story Settings' })).toBeVisible()
    await sm.closeWindow(settings.id)

    await frame.getByRole('combobox', { name: 'Jump to a lesson' }).selectOption('tasks')
    await frame.getByRole('button', { name: 'Open Task Manager' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'tasks' })).length).toBe(1)
  } finally {
    await sm.dispose()
  }
})

storyTest('教程中的文件选择入口直达故事图谱和创作助手', async ({ storyDbs }) => {
  storyTest.skip(!storyDbs, '缺少 StoryDB 测试环境')
  const sm = await StoryMakerApp.launch({
    env: {
      STORYMAKER_STORY_PYTHON: storyTestPython,
      STORYMAKER_STORY_SKIP_IMPORT: '1',
      STORYMAKER_TEST_OPEN_FILE: storyDbs!.current,
    },
  })
  try {
    await sm.command('tutorial.open')
    const [tutorial] = await sm.windows({ typeId: 'tutorial' })
    const frame = sm.frame(tutorial.id)
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '打开已有故事库…' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'story-graph' })).length).toBe(1)
    const [graph] = await sm.windows({ typeId: 'story-graph' })
    const storyFrame = sm.frame(graph.id)
    await expect(storyFrame.locator('.story-file strong')).toHaveText(path.basename(storyDbs!.current))

    await sm.focusWindow(tutorial.id)
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '打开创作助手…' }).click()
    await expect(storyFrame.getByRole('heading', { name: '创作助手' })).toBeVisible()
    expect(await sm.windows({ typeId: 'story-graph' })).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})
