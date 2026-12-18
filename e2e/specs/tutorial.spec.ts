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
    await expect(frame.getByRole('heading', { name: '把文稿和视频整理成故事库' })).toBeVisible()
    await expect(frame.locator('.card')).toHaveCount(10)
    await expect(frame.locator('body')).not.toContainText('\u00b7')
    await frame.getByRole('button', { name: '入门', exact: true }).click()
    await expect(frame.locator('.card')).toHaveCount(3)
    await frame.getByRole('button', { name: '播放演示' }).click()
    const playback = frame.getByRole('slider', { name: '演示进度' })
    await expect.poll(async () => Number(await playback.inputValue())).toBeGreaterThan(0)
    await frame.getByRole('button', { name: '暂停演示' }).click()
    await playback.press('End')
    await expect(frame.getByRole('button', { name: '重播演示' })).toBeVisible()
    await frame.getByText('查看字幕并跳转').click()
    await frame.getByRole('button', { name: /0:20/ }).click()
    await expect(playback).toHaveValue('20')
    await expect(frame.locator('figcaption')).toContainText('批注')
    await frame.getByRole('button', { name: /建立第一个故事库/ }).click()
    await expect(frame.getByRole('progressbar', { name: '第 1 步，共 3 步' })).toBeVisible()
    await frame.getByRole('button', { name: '一句话设想' }).click()
    await expect(frame.getByRole('button', { name: '一句话设想' })).toHaveAttribute('aria-pressed', 'true')
    await frame.getByRole('button', { name: '下一步' }).click()
    await expect(frame.locator('.step')).toContainText('生成开场方案')
    await frame.getByRole('button', { name: '上一步' }).click()
    await expect(frame.locator('.step')).toContainText('文本模型')
    await frame.locator('.example').evaluate(() => {
      // Keep the real clipboard intact while checking the copied text.
      Object.defineProperty(navigator, 'clipboard', { value: { writeText(text: string) {
        document.body.dataset.copied = text
      } } })
    })
    await frame.getByRole('button', { name: '复制提示词' }).click()
    await expect(frame.locator('body')).toHaveAttribute('data-copied', /目标.*阻碍/)
    await expect(frame.getByRole('status')).toHaveText('已复制')
    await frame.getByRole('button', { name: '打开新建故事库' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'story-new' })).length).toBe(1)
    const [create] = await sm.windows({ typeId: 'story-new' })
    expect(create.id).toBe(tutorial.id)
    await expect(frame.getByRole('button', { name: '从一句话创建' })).toHaveAttribute('aria-pressed', 'true')
    await sm.closeWindow(create.tabs.find(tab => tab.typeId === 'story-new')!.id)
    await expect(frame.getByRole('button', { name: '已有模板' })).toHaveCount(0)
    for (const [choice, mode] of [['已有文稿', '导入文本'], ['已有视频', '导入视频'], ['从零开始', '空白故事库']]) {
      await frame.getByRole('button', { name: choice }).click()
      await frame.getByRole('button', { name: '打开新建故事库' }).click()
      await expect(frame.getByRole('button', { name: mode, exact: true })).toHaveAttribute('aria-pressed', 'true')
      await sm.focusWindow(tutorial.activeTabId)
    }
    await frame.getByRole('button', { name: '下一课' }).click()
    await expect(frame.getByRole('heading', { name: '写完并保存第一章' })).toBeFocused()
    await expect(frame.getByRole('progressbar')).toHaveAttribute('max', '5')
    await frame.getByRole('button', { name: '下一课' }).click()
    await expect(frame.getByRole('heading', { name: '从图谱找回前情' })).toBeFocused()
    await expect(frame.locator('.thumbnail img')).toHaveAttribute('src', /search-zh-CN/)
    await frame.getByRole('button', { name: '下一步' }).click()
    await frame.getByRole('button', { name: '放大截图' }).press('Enter')
    const screenshot = frame.getByRole('dialog').getByRole('img')
    await expect(screenshot).toHaveAttribute('src', /related-zh-CN/)
    await expect.poll(() => screenshot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    await frame.getByRole('button', { name: '原始尺寸' }).press('Escape')
    await expect(frame.getByRole('dialog')).toHaveCount(0)
    await frame.getByRole('button', { name: '下一步' }).click()
    await expect(frame.locator('.thumbnail img')).toHaveAttribute('src', /jump-zh-CN/)
    await frame.getByRole('button', { name: '下一课' }).click()
    await expect(frame.locator('.choices')).not.toContainText('正文页助手')
    await expect(frame.getByRole('button', { name: /探索渲染与导出/ })).toBeVisible()
    await expect(frame.locator('.thumbnail img')).toHaveAttribute('src', /reply-zh-CN/)
    await frame.getByRole('button', { name: /开始创作中的正文页助手/ }).click()
    await expect(frame.getByRole('button', { name: '正文页助手', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await frame.getByRole('button', { name: '分步向导' }).click()
    await expect(frame.locator('.thumbnail img')).toHaveAttribute('src', /inline-zh-CN/)
    await frame.getByRole('button', { name: /使用侧栏创作助手/ }).click()
    await frame.getByRole('button', { name: '分步向导' }).click()
    await frame.getByRole('button', { name: '预览改稿' }).click()
    await frame.getByRole('button', { name: '下一步' }).click()
    await frame.getByRole('button', { name: '下一步' }).click()
    await expect(frame.getByText('确认时只会应用你选中的变更。')).toBeVisible()
    await expect(frame.getByRole('progressbar', { name: '第 3 步，共 3 步' })).toBeVisible()
    await frame.getByRole('button', { name: '关闭教程' }).click()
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
    await expect(sm.frame(reopened.id).getByRole('navigation', { name: '教程目录' })).toBeVisible()
    await expect(sm.frame(reopened.id).getByRole('button', { name: '预览改稿' })).toHaveAttribute('aria-pressed', 'true')
    await sm.frame(reopened.id).getByRole('button', { name: '分步向导' }).click()
    await expect(sm.frame(reopened.id).getByRole('progressbar', { name: '第 3 步，共 3 步' })).toBeVisible()
    await sm.command('tutorial.open')
    expect(await sm.windows({ typeId: 'tutorial' })).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

test('旧的正文页助手进度与搜索都指向开始创作下的同一份说明', async () => {
  const sm = await StoryMakerApp.launch({
    prepare: dir => {
      const data = path.join(dir, 'plugin-data')
      fs.mkdirSync(data, { recursive: true })
      fs.writeFileSync(path.join(data, 'tutorial.json'), JSON.stringify({
        firstRunShown: true, guideProgress: { topic: 'assistant', choice: 'inline', position: 1, viewed: ['assistant'] },
      }))
    },
  })
  try {
    await sm.command('tutorial.open')
    const frame = sm.frame((await sm.windows({ typeId: 'tutorial' }))[0].id)
    const choice = frame.getByRole('button', { name: '正文页助手', exact: true })
    await expect(choice).toHaveAttribute('aria-pressed', 'true')
    await frame.getByRole('button', { name: '分步向导' }).press('Enter')
    await expect(frame.getByRole('progressbar', { name: '第 2 步，共 3 步' })).toBeVisible()
    await frame.getByRole('button', { name: /使用侧栏创作助手/ }).press('Enter')
    const search = frame.getByRole('searchbox', { name: '搜索教程' })
    await search.fill('正文页助手')
    await expect(frame.locator('.card')).toHaveCount(1)
    await search.press('Enter')
    await expect(choice).toHaveAttribute('aria-pressed', 'true')
    await expect(frame.getByRole('heading', { name: '写完并保存第一章' })).toBeFocused()
  } finally { await sm.dispose() }
})

test('模板文档和新建窗口保持一致，可切换抽取或使用模板', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('tutorial.open')
    const [tutorial] = await sm.windows({ typeId: 'tutorial' })
    const frame = sm.frame(tutorial.id)
    await frame.getByRole('button', { name: '进阶', exact: true }).click()
    await frame.getByRole('button', { name: /用已有结构新建故事/ }).click()
    for (const [label, screen] of [['抽模板', 'extract'], ['从模板创建', 'template']]) {
      await frame.getByRole('button', { name: label, exact: true }).click()
      await expect(frame.locator('.thumbnail img')).toHaveAttribute('src', new RegExp(screen + '-zh-CN'))
      await frame.getByRole('button', { name: '打开新建故事库' }).click()
      await expect(frame.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true')
      await sm.focusWindow(tutorial.activeTabId)
    }
    await expect(frame.getByRole('button', { name: '复制提示词' })).toBeVisible()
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
    await expect(frame.getByRole('heading', { name: 'Turn drafts and videos into a story library' })).toBeVisible()
    await expect(frame.locator('.cards')).toHaveCSS('grid-template-columns', /^\d+(\.\d+)?px$/)
    await frame.getByRole('button', { name: '中文' }).click()
    await expect(frame.getByRole('button', { name: '开始向导' })).toBeVisible()
    await frame.getByRole('button', { name: 'English' }).click()
    await frame.getByRole('button', { name: 'Skip to docs' }).click()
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
    await sm.closeWindow(settings.tabs.find(tab => tab.typeId === 'settings')!.id)
    await frame.getByRole('combobox', { name: 'Jump to a lesson' }).selectOption('glossary')
    await frame.getByRole('searchbox', { name: 'Filter terms and definitions' }).fill('payoff')
    await expect(frame.locator('dt')).toHaveText(['Foreshadowing and payoff'])

    await frame.getByRole('combobox', { name: 'Jump to a lesson' }).selectOption('tasks')
    await frame.getByRole('button', { name: 'Open Task Manager' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'tasks' }))[0]?.id).toBe(id)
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
    await frame.getByRole('button', { name: '开始向导' }).click()
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '打开正文…' }).click()
    await expect(frame.locator('.writing-editor')).toBeVisible()
    await sm.focusWindow(tutorial.activeTabId)
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '打开已有故事库…' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'story-graph' })).length).toBe(1)
    const [graph] = await sm.windows({ typeId: 'story-graph' })
    const storyFrame = sm.frame(graph.id)
    await expect(storyFrame.locator('.story-file strong')).toHaveText(path.basename(storyDbs!.current))

    expect(graph.id).toBe(tutorial.id)
    await expect(storyFrame.getByLabel('搜索节点', { exact: true })).toBeVisible()
    await sm.focusWindow(tutorial.activeTabId)
    await frame.getByRole('button', { name: '下一课' }).click()
    await frame.getByRole('button', { name: '先讨论写法' }).click()
    await frame.getByRole('button', { name: '打开创作助手…' }).click()
    await expect(storyFrame.getByRole('heading', { name: '创作助手' })).toBeVisible()
    expect(await sm.windows({ typeId: 'story-graph' })).toHaveLength(1)
  } finally {
    await sm.dispose()
  }
})

storyTest('从教程另存练习库，在真实图谱和正文中练习，不覆盖已有文件', async ({ tmpDir, storyDbs }) => {
  storyTest.skip(!storyDbs)
  const file = path.join(tmpDir, 'practice.db')
  const sm = await StoryMakerApp.launch({
    prepare: root => fs.writeFileSync(path.join(root, 'font.json'), JSON.stringify({
      ui: { family: 'Arial', size: 14 }, editor: { family: 'Georgia', size: 23 },
    })),
    env: {
      STORYMAKER_STORY_PYTHON: storyTestPython, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_SAVE_FILE: file,
    },
  })
  try {
    await sm.command('tutorial.open')
    const [tutorial] = await sm.windows({typeId: 'tutorial'})
    const frame = sm.frame(tutorial.id)
    await frame.getByRole('button', { name: /从图谱找回前情/ }).click()
    await frame.getByRole('button', { name: '另存练习库并打开…' }).click()
    await expect(frame.locator('.graph-meta')).toContainText('9 / 9', { timeout: 20000 })
    await frame.getByRole('button', { name: '正文', exact: true }).click()
    await expect(frame.locator('.writing-editor')).toContainText('选中这段文字')
    await expect(frame.locator('.writing-editor')).toHaveCSS('font-family', /^Georgia/)
    await expect(frame.locator('.writing-editor')).toHaveCSS('font-size', '23px')
    await expect(frame.locator('.writing-bar')).toHaveCSS('font-family', /^Arial/)
    await sm.focusWindow(tutorial.activeTabId)
    await frame.getByRole('button', { name: '另存练习库并打开…' }).click()
    await expect(frame.getByRole('alert')).toContainText('新的文件名')
    expect(fs.existsSync(file)).toBe(true)
  } finally {
    await sm.dispose()
  }
})
