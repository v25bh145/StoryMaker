import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import type { Address } from '@storymaker/manifest'
import { expect, folderWorkspace, repoRoot, test, StoryMakerApp, type WindowGroupInfo } from '../support/fixtures'

/** 预置一个以 `root` 为根的 folder 窗口，用来测「folder 里点文件 → 开 editor」。 */
function seedWorkspace(root: string) {
  return folderWorkspace({ roots: [root] })
}

test.describe('插件桥', () => {
  test('macOS 开发启动器加载内置插件并恢复插件窗口', async ({ tmpDir }) => {
    test.skip(process.platform !== 'darwin', '校验 macOS 品牌化应用包的开发启动路径')
    const workspace = path.join(tmpDir, 'workspace')
    fs.mkdirSync(workspace)
    const root = fs.realpathSync(workspace)
    const file = path.join(root, 'launch.txt')
    fs.writeFileSync(file, 'StoryMaker\n')
    fs.writeFileSync(path.join(tmpDir, 'workspace.json'), JSON.stringify(seedWorkspace(root)))
    const child = spawn(process.execPath, ['scripts/start.mjs', '--remote-debugging-port=0'], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, STORYMAKER_TEST: '1', STORYMAKER_USER_DATA: tmpDir },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const exited = once(child, 'exit')
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data })
    const endpoint = () => stderr.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]
    let browser: Browser | undefined
    try {
      await expect.poll(endpoint).toBeTruthy()
      browser = await chromium.connectOverCDP(endpoint()!)
      const context = browser.contexts()[0]!
      const page = context.pages()[0] ?? await context.waitForEvent('page')
      await page.waitForFunction(() => window.__sm?.store.getState().phase === 'ready')
      const bootstrap = await page.evaluate(() => window.__sm!.store.getState().bootstrap)
      expect(bootstrap?.isPackaged).toBe(false)
      expect(bootstrap?.plugins).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'folder', enabled: true }),
        expect.objectContaining({ id: 'story', enabled: true }),
      ]))
      await expect.poll(() => page.evaluate(async () => {
        const group = await window.__sm!.hub.request('test' as Address, 'main', 'window.get', { id: 'g1' }) as WindowGroupInfo | null
        return group?.tabs.find((tab) => tab.id === 'w1')
      })).toMatchObject({ id: 'w1', pluginId: 'folder', ready: true })
      const read = await page.evaluate((dir) => window.__sm!.hub.request('test' as Address, 'plugin:folder', 'folder.readDir', { path: dir }), root)
      expect(read).toEqual([expect.objectContaining({ name: 'launch.txt', kind: 'file' })])
    } finally {
      await browser?.close()
      child.kill('SIGTERM')
      await exited
    }
  })

  test('在 folder 树里点文件 → 经总线让主进程开 editor 窗口', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'bridge.txt')
    fs.writeFileSync(file, '# bridge\n')
    const realFile = fs.realpathSync(file)

    const sm = await StoryMakerApp.launch({ prepare: (userDataDir) => {
      fs.writeFileSync(path.join(userDataDir, 'workspace.json'), JSON.stringify(seedWorkspace(tmpDir)), 'utf8')
    } })
    try {
      const frame = sm.frame('g1')
      await expect(frame.getByTitle(file, { exact: true })).toBeVisible()
      await frame.getByTitle(file, { exact: true }).click()

      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length, { message: 'folder 没有开出 editor 窗口' })
        .toBe(1)

      const [editor] = await sm.windows({ typeId: 'editor' })
      expect(editor.id).toBe('g1')
      const editorTab = editor.tabs.find(tab => tab.id === editor.activeTabId)!
      expect(editorTab.pluginId).toBe('editor')
      expect(editorTab.dedupeKey).toBe(`file:${realFile}`)
      expect(editor!.focused).toBe(true)

      await sm.waitForReady(editor!.id)
      await expect
        .poll(async () => (await sm.activeTab(editor!.id))!.title, { message: 'editor 没有加载到这个文件' })
        .toContain('bridge')
    } finally {
      await sm.dispose()
    }
  })
})
