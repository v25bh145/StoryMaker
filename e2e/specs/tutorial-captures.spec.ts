import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect, type Locator } from '@playwright/test'
import { StoryMakerApp } from '../support/driver'
import { hasStoryTestPython, storyTestPython } from '../support/story-runtime'

// Recreate the guide's screenshots from the built application, without using any personal files.
for (const locale of ['zh-CN', 'en']) {
  test(`教程截图与实际操作同步 ${locale}`, async ({}, testInfo) => {
    const refresh = testInfo.config.updateSnapshots === 'all'
    if (refresh) expect(hasStoryTestPython, 'StoryDB Python is required to refresh screenshots').toBe(true)
    test.skip(!hasStoryTestPython)
    const en = locale === 'en'
    const dir = path.resolve('plugins/tutorial/ui/screens')
    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_STORY_PYTHON: storyTestPython, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_LOCALE: locale },
      prepare: root => writeFileSync(path.join(root, 'theme.json'), '"light"'),
    })
    const capture = async (name: string, element: Locator) => {
      await expect(element).toBeVisible()
      const file = path.join(dir, name + '-' + locale + '.png')
      if (!refresh) expect(existsSync(file), name).toBe(true)
      if (refresh) {
        mkdirSync(dir, { recursive: true })
        // Do not include the file header or a user's data paths in any capture.
        await expect(element).not.toContainText(sm.userDataDir)
        await sm.page.mouse.move(1, 1)
        await element.screenshot({ path: file, scale: 'css', animations: 'disabled', caret: 'hide' })
      }
    }
    try {
      await sm.resizeMainWindow(1300, 880)
      const db = path.join(sm.userDataDir, 'Practice.db')
      execFileSync(storyTestPython, ['-c', `
import sys
from storydb.serve.runners import run_init_story
run_init_story({"args": {"db_path": sys.argv[1], "title": "Practice", "kind": "script", "tutorial_locale": sys.argv[2]}})
`, db, locale])
      const graph = await sm.request<{ groupId: string; windowId: string }>('plugin:story', 'story.openGraph', { path: db, page: 'graph' })
      const frame = sm.frame(graph.groupId)
      const workspace = frame.locator('.story-workspace')
      await expect(frame.locator('.graph-meta')).toContainText('9 / 9')
      await expect(frame.locator('.graph-loading')).toHaveCount(0)
      await capture('graph', workspace)
      const query = frame.locator('.graph-search input')
      await query.fill(en ? 'Beat 01' : '拍 01')
      await expect(frame.locator('#graph-first-result')).toBeVisible()
      await query.press('Enter')
      await expect(frame.locator('.graph-selection strong')).toContainText('01')
      await capture('search', workspace)
      await frame.locator('.graph-search button').click()
      const canvas = frame.locator('.graph-app canvas')
      await canvas.press('Escape')
      const bounds = (await canvas.boundingBox())!
      const position = { x: bounds.width / 2, y: bounds.height / 2 }
      await canvas.dblclick({ position })
      await frame.getByRole('button', { name: en ? 'Related Graph' : '关联图谱', exact: true }).click()
      await frame.locator('.graph-toolbar > select').selectOption('2')
      await expect(frame.locator('.graph-loading')).toHaveCount(0)
      await expect(frame.locator('.graph-selection strong')).toContainText('01')
      await capture('related', frame.locator('.detail-graph'))
      await sm.focusWindow(graph.windowId)
      await canvas.click({ position, button: 'right' })
      const jump = frame.locator('.graph-menu button').first()
      await expect(jump).toHaveText(en ? 'Jump to Writing' : '跳转到正文')
      await capture('jump', workspace)
      await jump.click()
      const editor = frame.locator('.writing-editor')
      await expect(editor).toContainText(en ? 'Select this' : '选中这段')
      await expect(frame.locator('.writing-bar small').first()).not.toContainText('保存中')
      await capture('writing', workspace)
      await editor.click()
      await sm.page.keyboard.press('Control+f')
      await frame.getByPlaceholder('查找', { exact: true }).fill(en ? 'paragraph' : '改写')
      await expect(frame.locator('.chapter-find small')).toHaveText('1 / 1')
      await capture('find', workspace)
      await frame.getByPlaceholder('查找', { exact: true }).press('Escape')
      await editor.locator('p').first().click()
      await editor.evaluate(el => {
        const node = el.querySelector('p')!.firstChild!
        getSelection()!.setBaseAndExtent(node, 0, node, node.textContent!.length)
      })
      const note = frame.locator('.writing-bubble [aria-label=批注]')
      await expect(note).toBeVisible()
      await capture('selection', workspace)
      await note.click()
      await frame.getByPlaceholder('输入批注').fill(en ? 'Review this passage' : '核对这段正文')
      await frame.getByText('保存批注').click()
      await expect(editor.locator('.note-mark')).toBeVisible()
      await capture('note', workspace)
      await editor.locator('p').last().click()
      await sm.page.keyboard.press('End')
      await sm.page.keyboard.insertText(en ? ' Revised.' : '已修改。')
      const bar = frame.locator('.writing-bar')
      await bar.getByLabel('查看对比改动').click()
      await capture('compare', frame.locator('.compare'))
      await frame.locator('.compare .writing-close').press('Enter')
      await bar.getByLabel('整理入库').click()
      await capture('review', frame.locator('.review-body'))
      await frame.locator('.review-body .writing-close').press('Enter')
      await bar.getByLabel('创作助手').click()
      await capture('inline', frame.locator('.writing-panel'))
      await frame.locator('.writing-panel .writing-close').press('Enter')
      const nav = frame.locator('.story-sidebar')
      await nav.getByText(en ? 'Tracks' : '轨道', { exact: true }).click()
      await expect(frame.locator('.track-clip').first()).toBeVisible()
      await capture('tracks', workspace)
      await nav.getByText(en ? 'Arrangements' : '编排', { exact: true }).click()
      await expect(frame.locator('.story-table.tree tbody tr').first()).toBeVisible()
      await capture('order', workspace)
      await nav.getByText(en ? 'Writing Assistant' : '创作助手', { exact: true }).click()
      const prompt = frame.getByRole('textbox', { name: en ? 'Writing prompt' : '创作提示' })
      await prompt.fill(en ? 'Check continuity.' : '检查前后是否连贯。')
      await capture('assistant', workspace)
      const mode = frame.locator('.generate-story .field select').first()
      await mode.selectOption('reply')
      await capture('reply', workspace)
      await mode.selectOption('auto')
      await prompt.fill('#')
      await frame.getByRole('button', { name: en ? /Write Chapters/ : /^渲染 任务/ }).click()
      await capture('arrange', workspace)
      await sm.command('story.newProject')
      const create = sm.frame((await sm.windows({ typeId: 'story-new' }))[0].id)
      const modes = create.locator('.project-modes button')
      await expect(modes).toHaveText(en
        ? ['Blank Library', 'Start from a Premise', 'Import Text', 'Import Video', 'Create from Template', 'Extract Template']
        : ['空白故事库', '从一句话创建', '导入文本', '导入视频', '从模板创建', '抽模板'])
      for (const [i, name] of ['blank','seed','text','video','template','extract'].entries()) {
        await modes.nth(i).click()
        await expect(modes.nth(i)).toHaveAttribute('aria-pressed','true')
        await capture(name, create.locator('.new-story'))
      }
      await sm.command('story.settings')
      const [settings] = await sm.windows({ typeId: 'story-settings' })
      const story = sm.page.frameLocator(`iframe[data-tab-id="${settings.tabs.find(tab => tab.typeId === 'story-settings')!.id}"]`)
      await expect(story.locator('.model-settings').first()).toBeEnabled()
      await capture('models', story.locator('.model-settings').first())
      await capture('vision', story.locator('.model-settings').last())
      await capture('save', story.locator('.card .row').last())
      await sm.command('tasks.open')
      const tasks = sm.frame((await sm.windows({typeId:'tasks'}))[0].id)
      await capture('tasks', tasks.locator('.tasks-toolbar'))
    } finally { await sm.dispose() }
  })
}
