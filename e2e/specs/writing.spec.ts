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
        suggestions: [
          { op: 'replace', paragraph: 3, original: '终于。', text: '终于到了。', reason: '写清动作' },
          { op: 'after', paragraph: 2, original: '船开了。', text: '海风很大。', reason: '补充环境' },
        ],
      }
    }
    return {
      placement: [1, 2, 3].map((paragraph) => ({ paragraph, owner: '@opening' })),
      operations: [
        {
          op: 'insert',
          table: 'T3_2_scene',
          ref: 'opening',
          values: { episode_id: 1, ordinal: 1, slugline: '登船' },
          reason: '开场地点',
        },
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
    await sm.page.keyboard.insertText('程青上船。')
    await sm.page.keyboard.press('Control+h')
    await frame.getByPlaceholder('查找', { exact: true }).fill('上船')
    await frame.getByPlaceholder('替换', { exact: true }).fill('登船')
    await frame.getByRole('button', { name: '全部替换', exact: true }).click()
    await expect(editor).toContainText('程青登船。')
    await frame.locator('.chapter-find [title^="关闭"]').click()
    await editor.click()
    await sm.page.keyboard.press('End')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('船开了。')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('终于。')
    await sm.page.keyboard.press('Control+f')
    const query = frame.getByPlaceholder('查找', { exact: true })
    await query.fill('船')
    await expect(frame.locator('.chapter-find small')).toHaveText('1 / 2')
    await query.press('Enter')
    await expect(frame.locator('.chapter-find small')).toHaveText('2 / 2')
    await query.fill('登船。\n船开')
    await expect(frame.locator('.chapter-find small')).toHaveText('1 / 1')
    await query.press('Control+h')
    await frame.getByPlaceholder('替换', { exact: true }).fill('登船。\n船出发')
    await frame.getByRole('button', { name: '替换', exact: true }).click()
    await expect(editor.locator('p')).toHaveText(['程青登船。', '船出发了。', '终于。'])
    await query.press('Escape')
    await sm.command('app.undo')
    await expect(editor.locator('p')).toHaveText(['程青登船。', '船开了。', '终于。'])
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
    const assistant = frame.getByRole('dialog', { name: '页内创作助手' })
    await expect(assistant.getByText('在任务管理中查看')).toBeVisible()
    await expect(assistant.getByRole('progressbar')).toHaveAttribute('value', '100')
    await expect(assistant.getByText('随请求发送本章原文与增量')).toHaveCount(0)
    await assistant.getByText('忽略', { exact: true }).last().click()
    await expect(assistant.locator('article.ignored')).toHaveCount(1)
    await expect(assistant.getByText('已忽略 1 条')).toBeVisible()
    await assistant.getByText('全部采纳').click()
    await expect(editor).not.toContainText('海风很大。')
    await assistant.getByText('取消忽略').click()
    await assistant.getByText('取消采纳').click()
    await expect(editor).toContainText('终于。')
    await assistant.getByText('全部采纳').click()
    await expect(editor).toContainText('海风很大。')
    await assistant.getByText('取消采纳').last().click()
    await expect(editor).not.toContainText('海风很大。')
    await assistant.getByText('取消采纳').click()
    await assistant.getByText('采纳', { exact: true }).first().click()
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
    await expect(frame.getByText('确认并写入')).toHaveCount(0)
    await expect(frame.getByText('不分析直接写入')).toBeVisible()
    await frame.getByText('分析入库内容').click()
    await expect(frame.locator('.review-body').getByText('在任务管理中查看')).toBeVisible()
    await expect(frame.getByText(/主角登船/)).toBeVisible({ timeout: 12000 })
    await frame.getByText('确认并写入').click()
    await expect(frame.locator('.review-body')).toHaveCount(0)
    await expect(frame.locator('.writing-boundary')).toHaveCount(0)
    await expect(editor.locator('.note-mark')).toHaveCount(2)
    const library = await sm.request<{ scenes: { body_md: string; slugline: string }[]; notes: unknown[] }>(
      'plugin:story',
      'story.library',
      { path: db }
    )
    expect(library.scenes[0].slugline).toBe('登船')
    expect(library.scenes[0].body_md).toBe('程青登船。\n\n船开了。\n\n终于到了。')
    expect(library.notes).toHaveLength(1)
    const record = await sm.request<{ fields: { name: string } }>('plugin:story', 'story.record', {
      path: db,
      type: 'entity',
      id: 1,
    })
    expect(record.fields.name).toBe('程青')
    await expect(frame.locator('.crumbs b.modified')).toHaveCount(0)
    await expect(editor.locator('[data-line]')).toHaveCount(3)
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
    await expect(restored.locator('.crumbs b.modified')).toHaveText('M')
    await expect(restored.locator('.writing-line.modify')).toHaveAttribute('data-line', '3')
    await restored.getByRole('button', { name: '查看对比改动' }).click()
    const compare = restored.getByRole('dialog', { name: '查看对比改动' })
    await expect(compare.locator('.minus')).toContainText('终于到了。')
    await expect(compare.locator('.plus')).toContainText('未入库')
    await expect(compare.locator('.compare-action small')).toHaveText(/\d{4}/)
    await compare.getByTitle('恢复到库中正文').click()
    await expect(restored.locator('.writing-editor')).not.toContainText('未入库')
    await expect(restored.locator('.crumbs b.modified')).toHaveCount(0)
    await compare.getByLabel('关闭').click()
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
    const body = restored.locator('.writing-editor')
    await body.locator('p').last().click()
    await sm.page.keyboard.press('End')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('临时段落')
    await expect(body.locator('.add')).toHaveAttribute('data-line', '4')
    await restored.getByRole('button', { name: '查看对比改动' }).click()
    await compare.getByTitle('恢复到库中正文').click()
    await compare.getByLabel('关闭').click()
    await expect(body.locator('p')).toHaveCount(3)
    await body.locator('p').last().click()
    await body.evaluate((el) => {
      const ps = el.querySelectorAll('p')
      el.ownerDocument.getSelection()!.setBaseAndExtent(ps[1], ps[1].childNodes.length, ps[2], ps[2].childNodes.length)
    })
    await sm.page.keyboard.press('Backspace')
    await expect(body.locator('.deleted-below')).toHaveAttribute('data-line', '2')
    await restored.getByRole('button', { name: '查看对比改动' }).click()
    await compare.getByTitle('恢复到库中正文').click()
    await compare.getByLabel('关闭').click()
    await expect(body.locator('p').last()).toHaveText('终于到了。')
    await expect(restored.locator('.crumbs b.modified')).toHaveCount(0)
    await body.locator('p').first().click()
    await sm.page.keyboard.press('End')
    await sm.page.keyboard.insertText('额外内容')
    await restored.getByRole('button', { name: '查看对比改动' }).click()
    await compare.getByTitle('恢复到库中正文').click()
    await compare.getByLabel('关闭').click()
    await expect(body.locator('.note-mark')).toHaveCount(2)
    await expect(body.locator('.link-mark')).toHaveCount(2)
    await expect(restored.locator('.crumbs b.modified')).toHaveCount(0)
    await restored.locator('.story-data-nav summary').click()
    await expect(restored.locator('.raw-table-nav button').first()).toBeVisible()
    const tables = await restored.locator('.raw-table-nav button').allTextContents()
    expect(tables).toEqual([...tables].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })))
    const [graph] = await sm.windows({ typeId: 'story-graph' })
    const tab = graph.tabs.find((t) => t.typeId === 'story-graph')!
    for (const i of [0, 1]) {
      await restored.locator('.crumb-title').nth(i).click()
      await expect
        .poll(
          async () =>
            (await sm.windows({ typeId: 'story-detail' }))
              .flatMap((w) => w.tabs)
              .filter((t) => t.typeId === 'story-detail').length
        )
        .toBe(i + 1)
      await sm.command('window.focus-tab:' + tab.id)
    }
  } finally {
    model.close()
    await sm.dispose()
  }
})

test('升级稿件保留拼音组合输入，直接写入后可从场定位原文', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(tmpDir, 'old.db')
  execFileSync(python, [
    '-c',
    `
from storydb.db import create_db
import sys
with create_db(sys.argv[1]) as db:
 db.executescript("""
 INSERT INTO T0_1_meta(title) VALUES ('旧稿');
 INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'迁移稿','novel');
 INSERT INTO T3_1_episode(id,no,manuscript_id,title) VALUES(1,1,1,'起航');
 INSERT INTO T3_2_scene(id,episode_id,ordinal) VALUES(1,1,1);
 DROP TRIGGER body_scene_guard;
 DROP TRIGGER body_first_shot;
 DROP TRIGGER body_last_shot;
 DROP TRIGGER body_move_shot;
 DROP TABLE _story_body_note;
 ALTER TABLE T3_2_scene DROP COLUMN body_md;
 ALTER TABLE T3_4_shot DROP COLUMN body_md;
 ALTER TABLE T3_1_episode RENAME COLUMN manuscript_id TO draft_id;
 ALTER TABLE T3_5_manuscript RENAME COLUMN parent_manuscript_id TO parent_draft_id;
 ALTER TABLE T3_5_manuscript RENAME TO T3_5_draft;
 PRAGMA user_version=25;
 """)
`,
    db,
  ])
  const sm = await StoryMakerApp.launch({
    userDataDir: tmpDir,
    env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_CONFIRM: '1' },
  })
  try {
    await sm.request('plugin:story', 'story.migrate', { path: db })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const editor = frame.locator('.writing-editor')
    await editor.click()
    const cdp = await sm.page.context().newCDPSession(sm.page)
    for (const text of ['w', 'wo']) {
      await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
      await expect(editor).toHaveText(text)
    }
    await cdp.send('Input.insertText', { text: '我' })
    await expect(editor).toHaveText('我')
    await frame.getByLabel('切换章节').click()
    await expect(frame.locator('.crumb-drop')).toBeVisible()
    await editor.click()
    await frame.locator('.writing-bar [aria-label=整理入库]').click()
    await frame.locator('.writing-shade').click({ position: { x: 15, y: 18 } })
    await expect(frame.locator('.review-body')).toHaveCount(0)
    await frame.locator('.writing-bar [aria-label=整理入库]').click()
    await frame.getByText('不分析直接写入').click()
    await expect(frame.locator('.review-body')).toHaveCount(0)
    await frame.getByRole('button', { name: '图谱', exact: true }).click()
    await sm.request('plugin:story', 'story.openGraph', { path: db, focus: { type: 'scene', id: 1, writing: true } })
    await expect(editor).toBeVisible()
    await expect.poll(() => editor.evaluate((el) => el.ownerDocument.getSelection()?.toString())).toBe('我')
  } finally {
    await sm.dispose()
  }
})
