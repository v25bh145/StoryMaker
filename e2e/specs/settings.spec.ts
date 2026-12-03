import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { StoryMakerApp } from '../support/driver'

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
  } finally {
    await sm.dispose()
  }
})

test('自定义 API 模型可以从服务列表选择或自行填写', async () => {
  const requests: { url?: string; authorization?: string }[] = []
  const api = http.createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ data: [{ id: 'provider-model' }, { id: 'provider-model' }] }))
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
      await expect(model.getByRole('status')).toHaveText('已获取 1 个模型')
      await expect(model.locator('datalist option')).toHaveAttribute('value', 'provider-model')
      await expect(model.getByLabel('模型', { exact: true })).toHaveAttribute('list', 'llm-custom-models')
      await model.getByLabel('模型', { exact: true }).fill('manual-model')
      await story.getByRole('button', { name: '保存', exact: true }).click()
      await expect(story.getByText('已保存。新任务将使用已保存的模型配置。')).toBeVisible()
      await expect(model.getByLabel('模型', { exact: true })).toHaveValue('manual-model')
      await model.getByRole('button', { name: '获取模型' }).click()
      await expect(model.getByRole('status')).toHaveText('已获取 1 个模型')
      expect(requests).toEqual(Array.from({ length: 2 }, () => ({ url: '/v1/models', authorization: 'Bearer test-key' })))
    } finally {
      await sm.dispose()
    }
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()))
  }
})
