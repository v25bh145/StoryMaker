import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

/** 1×1 的透明 PNG，够当真实图片用。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test.describe('markdown 图片', () => {
  test('从菜单插入图片：渲染为 asset 图，保存写回绝对路径', async ({ tmpDir }) => {
    const image = path.join(tmpDir, 'shot.png')
    fs.writeFileSync(image, Buffer.from(PNG_BASE64, 'base64'))
    const file = path.join(tmpDir, 'note.md')
    fs.writeFileSync(file, '# 图片\n', 'utf8')

    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_IMAGE: image },
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir], expanded: { [tmpDir]: true } })),
          'utf8',
        ),
    })
    try {
      await sm.frame('g1').locator(`.tree-row[title="${file}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(1)
      const [group] = await sm.windows({ typeId: 'markdown' })
      await sm.waitForReady(group!.id)
      const doc = sm.frame(group!.id)

      await doc.locator('.md-image').click()

      const img = doc.locator('.md-prose img')
      await expect(img).toHaveCount(1)
      const src = await img.getAttribute('src')
      expect(src).toMatch(/^asset:\/\/image\?path=/)
      // 协议层真的把图片喂进来了：宽高非零。
      await expect
        .poll(async () => img.evaluate((element) => (element as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0)

      await doc.locator('.md-save').click()
      await expect
        .poll(async () => fs.readFileSync(file, 'utf8'), { timeout: 10_000 })
        .toMatch(/!\[[^\]]*\]\(.*\/resource\/image\/img-.*\.png\)/)
    } finally {
      await sm.dispose()
    }
  })

  test('粘贴截图：落到资源目录并插入图片', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'paste.md')
    fs.writeFileSync(file, '', 'utf8')
    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir], expanded: { [tmpDir]: true } })),
          'utf8',
        ),
    })
    try {
      await sm.frame('g1').locator(`.tree-row[title="${file}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(1)
      const [group] = await sm.windows({ typeId: 'markdown' })
      await sm.waitForReady(group!.id)
      const doc = sm.frame(group!.id)

      await doc.locator('.md-prose').click()
      await doc.locator('.md-prose').evaluate((element, base64) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
        const file = new File([bytes], 'clipboard.png', { type: 'image/png' })
        const data = new DataTransfer()
        data.items.add(file)
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, PNG_BASE64)

      const img = doc.locator('.md-prose img')
      await expect(img).toHaveCount(1)

      const resources = path.join(sm.userDataDir, 'resource', 'image')
      await expect
        .poll(() => (fs.existsSync(resources) ? fs.readdirSync(resources).filter((name) => name.endsWith('.png')).length : 0))
        .toBeGreaterThan(0)

      await doc.locator('.md-save').click()
      await expect.poll(async () => fs.readFileSync(file, 'utf8'), { timeout: 10_000 }).toContain('![clipboard.png]')
    } finally {
      await sm.dispose()
    }
  })
})
