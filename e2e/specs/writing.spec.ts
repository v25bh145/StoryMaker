import { fakeModel } from '../support/story-model'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'
import { storyTestPython as python, hasStoryTestPython } from '../support/story-runtime'

test('空库写作、跨段批注与关联、确认入库并重开', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(tmpDir, 'writing.db')
  execFileSync(python, [
    '-c',
    'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args":{"db_path":sys.argv[1],"title":"海雾"}})',
    db,
  ])
  const options = { userDataDir: tmpDir, env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' } }
  const sm = await StoryMakerApp.launch(options)
  let context = ''
  const model = await fakeModel((system, input) => {
    if (system.includes('页内写作助手')) {
      context = input
      return {
        reply: '可以照应前文。',
        suggestions: [{ op: 'replace', paragraph: 3, original: '终于。', text: '终于到了。', reason: '写清动作' }],
      }
    }
    return {
      operations: [
        { op: 'insert', table: 'T1_2_entity', values: { name: '程青', kind: 'character' }, reason: '主角登船' },
      ],
    }
  })
  sm.page.on('pageerror', (e) => console.error(e.message))
  try {
    await sm.request('plugin:story', 'story.settings.set', {
      llm: { model: 'model', baseUrl: model.baseUrl, key: 'test' },
    })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByPlaceholder('稿件标题').fill('海雾', { timeout: 15000 })
    await frame.getByPlaceholder('章节标题').fill('旧码头')
    await frame.getByText('创建并开始写作').click()
    const editor = frame.locator('.writing-editor')
    await expect(editor).toBeVisible()
    await editor.click()
    await sm.page.keyboard.insertText('程青登船。')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('船开了。')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('终于。')
    await editor.evaluate((el) => {
      const paragraphs = el.querySelectorAll('p')
      window.getSelection()!.setBaseAndExtent(paragraphs[0].firstChild!, 1, paragraphs[1].firstChild!, 2)
    })
    await frame.locator('.writing-bubble [aria-label=批注]').click({ timeout: 7000 })
    await frame.getByPlaceholder('输入批注').fill('检查时间')
    await frame.getByText('保存批注').click()
    await expect(editor.locator('.note-mark')).toHaveCount(2)
    await editor.evaluate((el) => {
      const marks = el.querySelectorAll('.note-mark')
      window.getSelection()!.setBaseAndExtent(marks[0].firstChild!, 0, marks[1].firstChild!, 2)
    })
    await frame.locator('.writing-bubble [aria-label=关联]').click({ timeout: 5000 })
    await expect(frame.locator('.writing-choice:disabled')).toHaveCount(2)
    await frame.locator('.writing-choice').filter({ hasText: '终于。' }).click()
    await frame.getByLabel('隐藏侧边栏').click()
    await frame.getByLabel('显示侧边栏').click()
    await frame.locator('.writing-bar [aria-label=创作助手]').click()
    await expect(frame.getByRole('dialog', { name: '页内创作助手' })).toBeVisible()
    await frame.locator('.writing-panel textarea').fill('检查本章')
    await frame.getByRole('button', { name: '发送', exact: true }).click()
    await expect(frame.getByText('可以照应前文。')).toBeVisible({ timeout: 12000 })
    expect(context).toContain('节点上下文')
    expect(context).toContain('delta')
    await frame.getByText('采纳', { exact: true }).click()
    await expect(editor).toContainText('终于到了。')
    await frame.locator('.writing-close').click()
    await sm.command('app.undo')
    await expect(editor).toContainText('终于。')
    await sm.command('app.redo')
    await expect(editor).toContainText('终于到了。')
    await frame.getByRole('button', { name: '锁定编辑' }).click()
    await expect(editor).toHaveAttribute('contenteditable', 'false')
    await expect(frame.locator('.writing-bar [aria-label=整理入库]')).toBeDisabled()
    await frame.getByRole('button', { name: '解除锁定' }).click()
    await frame.locator('.writing-bar [aria-label=整理入库]').click()
    await frame.getByText('分析增量与引用').click()
    await expect(frame.getByText(/主角登船/)).toBeVisible({ timeout: 12000 })
    await frame.getByText('确认并写入').click()
    await expect(frame.locator('.writing-boundary')).toContainText('场 1')
    await expect(editor.locator('.note-mark')).toHaveCount(2)
    const library = await sm.request<{ scenes: { body_md: string }[]; notes: unknown[] }>(
      'plugin:story',
      'story.library',
      { path: db }
    )
    expect(library.scenes[0].body_md).toBe('程青登船。\n\n船开了。\n\n终于到了。')
    expect(library.notes).toHaveLength(1)
    const record = await sm.request<{ fields: { name: string } }>('plugin:story', 'story.record', {
      path: db,
      type: 'entity',
      id: 1,
    })
    expect(record.fields.name).toBe('程青')
    await editor.locator('p').last().click()
    await sm.page.keyboard.press('End')
    await sm.page.keyboard.insertText('未入库')
    await expect
      .poll(async () => JSON.stringify(await sm.request('plugin:story', 'story.workspaceRead', { path: db })))
      .toContain('未入库')
    await sm.restart()
    const reopened = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const restored = sm.frame(reopened.groupId)
    await expect(restored.locator('.writing-editor')).toContainText('未入库')
    await expect(restored.locator('.writing-margin')).toContainText('检查时间')
    await expect(restored.locator('.link-mark')).toHaveCount(2)
    await expect(restored.locator('.writing-margin')).not.toContainText('目标已删除')
    await restored.locator('.writing-editor p').last().click()
    await expect(restored.locator('.body-links summary')).toHaveText('引用我的段落 · 1')
    await restored.locator('.body-links summary').click()
    await restored.locator('.body-links button').click()
    await expect
      .poll(() => restored.locator('.writing-editor').evaluate((el) => el.ownerDocument.getSelection()?.toString()))
      .toContain('青登船')
  } finally {
    model.close()
    await sm.dispose()
  }
})
