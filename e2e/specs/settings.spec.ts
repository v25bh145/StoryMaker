import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { StoryMakerApp } from '../support/driver'

test('正文快捷键可筛选、清除，全部恢复默认须确认', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('app.settings')
    const [window] = await sm.windows({ typeId: 'settings' })
    const settings = sm.frame(window.id)
    await sm.page.getByRole('button', { name: '快捷键', exact: true }).click()
    await settings.getByRole('searchbox').fill('查找')
    const find = settings.getByLabel('查找', { exact: true })
    await expect(settings.getByLabel('替换', { exact: true })).toHaveCount(0)
    await find.press('Backspace')
    await expect(find).toHaveValue('未绑定')
    await find.press('Control+Shift+F')
    await expect(find).toHaveValue('Mod+Shift+F')
    const reset = settings.getByRole('button', { name: '全部恢复默认' })
    await reset.click()
    await settings.getByRole('button', { name: '取消' }).click()
    await expect(find).toHaveValue('Mod+Shift+F')
    await reset.click()
    await settings.getByRole('button', { name: '确认恢复' }).click()
    await expect(find).toHaveValue('Mod+F')
  } finally {
    await sm.dispose()
  }
})

test('系统语言用于首次启动，切换后应用到设置和菜单并持久化', async () => {
  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_LOCALE: 'en-GB' } })
  try {
    await sm.command('app.settings')
    const [window] = await sm.windows({ typeId: 'settings' })
    const settings = sm.frame(window.id)
    await expect(settings.getByLabel('Language')).toHaveValue('en')
    await expect(sm.page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible()
    const panel = (type: string) => sm.page.frameLocator(`iframe[data-tab-id="${window.tabs.find((tab) => tab.typeId === type)!.id}"]`)
    await expect(panel('tasks-settings').getByRole('heading', { name: 'Task Notifications' })).toBeVisible()
    await expect(panel('story-settings').getByRole('group', { name: 'LLM Text' })).toBeVisible()
    const menu = () => sm.app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('app.about')?.label)
    await expect.poll(menu).toBe('About StoryMaker')
    await sm.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async (...args: unknown[]) => {
        Reflect.set(globalThis, 'testAboutMessage', (args.at(-1) as Electron.MessageBoxOptions).message)
        return { response: 0, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    })
    await sm.command('app.about')
    const about = await sm.app.evaluate(() => Reflect.get(globalThis, 'testAboutMessage'))
    const release = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'apps', 'shell', 'package.json'), 'utf8'))
    expect(about).toBe(`StoryMaker ${release.version}\nRelease date ${release.releaseDate}`)

    await settings.getByLabel('Language').selectOption('zh-CN')
    await expect(settings.getByLabel('语言')).toHaveValue('zh-CN')
    await expect.poll(menu).toBe('关于 StoryMaker')
    await settings.getByLabel('语言').selectOption('en')
    await expect(settings.getByLabel('Language')).toHaveValue('en')
    expect(JSON.parse(fs.readFileSync(path.join(sm.userDataDir, 'locale.json'), 'utf8'))).toBe('en')
    await sm.restart()
    await sm.command('app.settings')
    const [restored] = await sm.windows({ typeId: 'settings' })
    await expect(sm.frame(restored.id).getByLabel('Language')).toHaveValue('en')
    await sm.page.getByRole('tab', { name: 'Settings' }).getByRole('button', { name: 'Close Settings' }).click()
    await expect(sm.page.getByRole('tab', { name: 'Settings' })).toHaveCount(0)
  } finally {
    await sm.dispose()
  }
})

test('自定义 API 模型可以从服务列表选择或自行填写', async () => {
  const requests: { url?: string; authorization?: string }[] = []
  const api = http.createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ data: [
      { id: 'provider-model', context_window: 65536, max_output_tokens: 8192 },
      { id: 'provider-model' },
      { id: 'gpt-5.4-mini' },
    ] }))
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  try {
    const sm = await StoryMakerApp.launch()
    try {
      const { port } = api.address() as { port: number }
      await sm.command('story.settings')
      const [window] = await sm.windows({ typeId: 'story-settings' })
      const story = sm.page.frameLocator(`iframe[data-tab-id="${window.tabs.find((tab) => tab.typeId === 'story-settings')!.id}"]`)
      const model = story.getByRole('group', { name: 'LLM 文本' })
      await model.getByLabel('提供商').selectOption('custom')
      await model.getByLabel('API 地址').fill(`http://127.0.0.1:${port}/v1/`)
      await model.getByLabel('API 密钥').fill('test-key')
      const fetch = model.getByRole('button', { name: '获取模型' })
      await fetch.scrollIntoViewIfNeeded()
      await fetch.click()
      await expect(model.getByRole('status')).toHaveText('已获取 2 个模型')
      const picker = model.getByRole('combobox', { name: '模型', exact: true })
      const manualName = model.getByRole('textbox', { name: '模型名称' })
      await picker.selectOption('provider-model')
      await expect(picker).toHaveValue('provider-model')
      await expect(manualName).toHaveCount(0)
      await expect(model.getByLabel('上下文窗口（token）')).toHaveValue('65536')
      await expect(model.getByLabel('最大输出（token）')).toHaveValue('8192')
      await picker.selectOption('gpt-5.4-mini')
      await expect(model.getByLabel('最大输出（token）')).toHaveValue('128000')
      await picker.selectOption({ label: '手动填写模型名称' })
      await manualName.fill('provider-model')
      await manualName.fill('manual-model')
      await expect(model.getByLabel('最大输出（token）')).toHaveValue('')
      await model.getByLabel('最大输出（token）').fill('4096')
      await story.getByRole('button', { name: '保存', exact: true }).click()
      await expect(story.getByText('已保存。新任务将使用已保存的模型配置。')).toBeVisible()
      await expect(manualName).toHaveValue('manual-model')
      await expect(model.getByLabel('最大输出（token）')).toHaveValue('4096')
      await model.getByRole('button', { name: '获取模型' }).click()
      await expect(model.getByRole('status')).toHaveText('已获取 2 个模型')
      await expect(picker).toHaveValue('')
      await expect(manualName).toHaveValue('manual-model')
      expect(requests).toEqual(Array.from({ length: 2 }, () => ({ url: '/v1/models', authorization: 'Bearer test-key' })))
    } finally {
      await sm.dispose()
    }
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()))
  }
})

test('编辑撤销和重做不切换设置分类', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('app.settings')
    const nav = sm.page.getByRole('navigation', { name: '设置分类' })
    const shortcuts = nav.getByRole('button', { name: '快捷键' })
    await shortcuts.click()
    await shortcuts.click()
    await sm.command('app.undo')
    await expect(shortcuts).toHaveAttribute('aria-current', 'page')
    await sm.command('app.redo')
    await expect(shortcuts).toHaveAttribute('aria-current', 'page')
  } finally { await sm.dispose() }
})

test('旧字体迁移后，界面和编辑器可分别预览、应用、重启并恢复', async () => {
  const sm = await StoryMakerApp.launch({
    prepare: root => fs.writeFileSync(path.join(root, 'font.json'), JSON.stringify('Arial')),
  })
  try {
    const appearance = async () => {
      // Use the same families on every OS, including machines without CJK fonts.
      await sm.page.evaluate(() => Object.defineProperty(window, 'queryLocalFonts', {
        configurable: true,
        value: async () => [
          { family: 'Georgia', fullName: 'Georgia', postscriptName: 'Georgia' },
          { family: 'Songti SC', fullName: '宋体-简 常规体', postscriptName: 'STSongti-SC-Regular' },
          { family: 'Songti SC', fullName: '宋体-简 粗体', postscriptName: 'STSongti-SC-Bold' },
        ],
      }))
      await sm.command('app.settings')
      const [group] = await sm.windows({ typeId: 'settings' })
      await sm.page.getByRole('button', { name: '外观', exact: true }).click()
      return sm.frame(group.id)
    }
    const textFile = path.join(sm.userDataDir, 'sample.txt')
    const markdownFile = path.join(sm.userDataDir, 'sample.md')
    fs.writeFileSync(textFile, 'Text')
    fs.writeFileSync(markdownFile, 'Markdown')
    const text = await sm.openEditor(textFile)
    const code = sm.page.frameLocator(`iframe[data-tab-id="${text.activeTabId}"]`).locator('.cm-content')
    await expect(code).toHaveCSS('font-family', /^Arial/)
    const panel = await appearance()
    await expect(panel.getByLabel('全局默认字体')).toHaveValue('Arial')
    await expect(panel.getByLabel('编辑器字体')).toHaveValue('Arial')
    const ui = panel.getByRole('combobox', { name: '全局默认字体' })
    const editor = panel.getByRole('combobox', { name: '编辑器字体' })
    await ui.fill('geo')
    await ui.press('Enter')
    await expect(ui).toHaveValue('Georgia')
    await panel.getByLabel('全局默认字号').fill('15')
    await editor.fill('宋体')
    await expect(panel.getByRole('option')).toHaveCount(1)
    await panel.getByRole('option', { name: 'Songti SC' }).click()
    await expect(editor).toHaveValue('Songti SC')
    await editor.fill('NotInstalled')
    await expect(panel.getByText('未找到匹配的字体')).toBeVisible()
    await editor.press('Escape')
    await expect(editor).toHaveValue('Songti SC')
    await panel.getByLabel('编辑器字号').fill('99')
    expect(await panel.getByLabel('编辑器字号').evaluate((e: HTMLInputElement) => e.validity.rangeOverflow)).toBe(true)
    await panel.getByLabel('编辑器字号').fill('23')
    await expect(panel.locator('.font-settings p').first()).toHaveCSS('font-family', /^Georgia/)
    await expect(panel.locator('.font-settings p').last()).toHaveCSS('font-size', '23px')
    await panel.getByText('应用字体').press('Enter')
    await expect(sm.page.locator('html')).toHaveCSS('font-family', /^Georgia/)
    await expect(sm.page.locator('html')).toHaveCSS('font-size', '15px')
    await expect(panel.locator('body')).toHaveCSS('font-size', '15px')
    await expect(code).toHaveCSS('font-size', '23px')
    await expect(code).toHaveCSS('font-family', /Songti SC/)
    const md = await sm.createWindow({ typeId: 'markdown', params: { filePath: markdownFile } })
    await expect(sm.frame(md.id).locator('.md-prose')).toHaveCSS('font-size', '23px')
    await expect(sm.frame(md.id).locator('.md-prose')).toHaveCSS('font-family', /Songti SC/)
    await sm.command('tutorial.open')
    const guide = sm.frame((await sm.windows({ typeId: 'tutorial' }))[0].id).locator('.guide')
    await expect(guide).toHaveCSS('font-family', /^Georgia/)
    await expect(guide).toHaveCSS('font-size', '16px')
    await sm.restart()
    const restored = await appearance()
    await expect(restored.getByLabel('全局默认字体')).toHaveValue('Georgia')
    await expect(restored.getByLabel('编辑器字体')).toHaveValue('Songti SC')
    await expect(restored.getByLabel('编辑器字号')).toHaveValue('23')
    await restored.getByText('恢复默认字体').press('Enter')
    await expect(sm.page.locator('html')).not.toHaveCSS('font-family', /^Georgia/)
    await expect(restored.getByLabel('全局默认字体')).toHaveValue('')
    await expect(restored.getByLabel('编辑器字号')).toHaveValue('')
  } finally {
    await sm.dispose()
  }
})

test('外观从当前系统读取字体，可用方向键选择并切回默认', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('app.settings')
    const panel = sm.frame((await sm.windows({ typeId: 'settings' }))[0].id)
    await sm.page.getByRole('button', { name: '外观', exact: true }).click()
    await sm.resizeMainWindow(900, 610)
    const combo = panel.getByRole('combobox', { name: '全局默认字体' })
    await combo.click()
    const options = panel.getByRole('option')
    await expect(options.nth(1)).toBeVisible()
    const first = await options.nth(1).locator('span').first().innerText()
    const installed = await sm.page.evaluate(async () => {
      return (await window.queryLocalFonts!()).map(face => face.family)
    })
    expect(installed).toContain(first)
    await combo.press('ArrowDown')
    await combo.press('Enter')
    await expect(combo).toHaveValue(first)
    await combo.press('ArrowUp')
    await panel.getByRole('option', { name: '使用默认字体' }).click()
    await expect(combo).toHaveValue('')
    await panel.getByRole('combobox', { name: '编辑器字体' }).click()
    await expect(panel.getByRole('listbox')).toBeInViewport({ ratio: 0.99 })
  } finally { await sm.dispose() }
})

test('无法读取系统字体时保留手动输入', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.page.evaluate(() => Object.defineProperty(window, 'queryLocalFonts', {
      value: async () => { throw new Error('Permission denied') },
    }))
    await sm.command('app.settings')
    const panel = sm.frame((await sm.windows({ typeId: 'settings' }))[0].id)
    await sm.page.getByRole('button', { name: '外观', exact: true }).click()
    await expect(panel.getByRole('status')).toContainText('手动输入')
    await panel.getByLabel('编辑器字体').fill('Georgia')
    await panel.getByText('应用字体').press('Enter')
    await expect.poll(() => sm.page.locator('html').evaluate(el => el.style.getPropertyValue('--sm-editor-font'))).toContain('Georgia')
  } finally { await sm.dispose() }
})
