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
    await expect(panel('story-settings').getByRole('group', { name: 'LLM · Text' })).toBeVisible()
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
      const model = story.getByRole('group', { name: 'LLM · 文本' })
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

test('外观可预览、应用和恢复自定义字体，新旧标签和重启后保持一致', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('app.settings')
    const [group] = await sm.windows({ typeId: 'settings' })
    const panel = sm.frame(group.id)
    await sm.page.getByRole('button', { name: '外观', exact: true }).click()
    const font = panel.getByLabel('界面与正文字体')
    await font.fill('Georgia')
    await expect(panel.locator('.font-settings p')).toHaveCSS('font-family', /^Georgia/)
    await panel.getByText('应用字体').click()
    await expect(sm.page.locator('html')).toHaveCSS('font-family', /^Georgia/)
    await expect(panel.locator('body')).toHaveCSS('font-family', /^Georgia/)
    await sm.command('tutorial.open')
    await expect(sm.frame(group.id).locator('.guide')).toHaveCSS('font-family', /^Georgia/)
    await sm.restart()
    await sm.command('app.settings')
    await sm.page.getByRole('button', { name: '外观', exact: true }).click()
    const restored = sm.frame((await sm.windows({ typeId: 'settings' }))[0].id)
    await expect(restored.getByLabel('界面与正文字体')).toHaveValue('Georgia')
    await restored.getByText('恢复默认字体').click()
    await expect(sm.page.locator('html')).not.toHaveCSS('font-family', /^Georgia/)
    await expect(restored.getByLabel('界面与正文字体')).toHaveValue('')
  } finally {
    await sm.dispose()
  }
})
