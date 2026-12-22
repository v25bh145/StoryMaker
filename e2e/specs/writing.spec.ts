import { fakeModel } from '../support/story-model'
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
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
    const picker = frame.getByRole('dialog', { name: '页内创作助手' }).locator('.story-memory')
    await picker.locator(':scope > summary').click()
    await expect(picker.getByLabel('传入正文')).toBeChecked()
    await expect(picker.getByRole('region', { name: '已固定节点' })).toContainText('旧码头')
    await picker.locator(':scope > summary').click()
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
    await sm.page.keyboard.press('ControlOrMeta+z')
    await expect(editor).toContainText('终于。')
    await expect(assistant.getByRole('button', { name: '取消采纳' })).toHaveCount(0)
    await sm.page.keyboard.press('ControlOrMeta+Shift+z')
    await expect(editor).toContainText('终于到了。')
    await expect(assistant.getByRole('button', { name: '取消采纳' })).toHaveCount(1)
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
    await expect(restored.locator('.body-links summary')).toHaveText('引用我的段落 1')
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
    await body.locator('p').last().click()
    await sm.page.keyboard.press('End')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.insertText('未保存的末段')
    await restored.getByRole('button', { name: '查看对比改动' }).click()
    await compare.getByRole('button', { name: '全部撤销' }).click()
    await expect(compare.getByRole('alertdialog')).toContainText('全部 2 处')
    await compare.getByRole('button', { name: '取消' }).click()
    await expect(body).toContainText('额外内容')
    await expect(body).toContainText('未保存的末段')
    await compare.getByRole('button', { name: '全部撤销' }).click()
    await compare.getByRole('button', { name: '确认全部撤销' }).click()
    await expect(compare.getByRole('button', { name: '全部撤销' })).toBeDisabled()
    await expect(body.locator('p')).toHaveText(['程青登船。', '船开了。', '终于到了。'])
    await compare.getByLabel('关闭').click()
    await sm.command('app.undo')
    await expect(body).toContainText('额外内容')
    await expect(body).toContainText('未保存的末段')
    await sm.command('app.redo')
    await expect(body.locator('p')).toHaveText(['程青登船。', '船开了。', '终于到了。'])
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
      const summary = restored.getByRole('dialog', { name: '节点简介' })
      await expect(summary.getByRole('button', { name: '在图谱上显示' })).toBeVisible()
      await expect(summary.getByRole('button', { name: '重命名' })).toBeVisible()
      await summary.getByRole('button', { name: '打开详情' }).click()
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

test('跨场景段首、段中和段尾拆段再合并，改动与段落归属恢复原状', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(tmpDir, 'paragraphs.db')
  execFileSync(python, ['-c', `
from storydb.db import create_db
import sys
with create_db(sys.argv[1]) as db:
 db.executescript("""
 INSERT INTO T0_1_meta(title) VALUES ('海雾');
 INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'海雾','novel');
 INSERT INTO T3_1_episode(id,no,manuscript_id,title) VALUES(1,1,1,'起航');
 INSERT INTO T3_2_scene(id,episode_id,ordinal,body_md) VALUES
 (1,1,1,'雾散了。'), (2,1,2,'船开了。'), (3,1,3,'船开了。'), (4,1,4,'到了**码头**。'),
 (5,1,5,'　　雾散了。'), (6,1,6,'——“你好吗？”'), (7,1,7,'风吹过。\n船开了。'), (8,1,8,'她说 &amp; 他答。'),
 (9,1,9,'船*开了。'), (10,1,10,'1.2 船到了。');
 """)
`, db])
  const sm = await StoryMakerApp.launch({
    userDataDir: tmpDir,
    env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const editor = frame.locator('.writing-editor')
    const paragraphs = editor.locator('p')
    await expect(paragraphs).toHaveCount(10)
    const expected = await paragraphs.allTextContents()
    expect(expected[6]).toBe('风吹过。\n船开了。')
    for (const [index, offset] of [[1, 0], [2, 2], [3, 1], [0, 4], [0, 0], [4, 2], [5, 1], [6, 2], [7, 1], [8, 1], [9, 1]]) {
      await paragraphs.nth(index).click({ position: { x: 2, y: 10 } })
      await sm.page.keyboard.press('Home')
      for (let i = 0; i < offset; i++) await sm.page.keyboard.press('ArrowRight')
      await sm.page.keyboard.press('Enter')
      await expect(paragraphs).toHaveCount(11)
      await sm.page.keyboard.press('Backspace')
      await expect(paragraphs).toHaveCount(10)
      await expect(paragraphs).toHaveText(expected, { timeout: 1500 })
      await expect(editor.locator('.modify, .add, .deleted-above, .deleted-below'), '段落 ' + (index + 1)).toHaveCount(0, { timeout: 1500 })
      await expect(frame.locator('.crumbs .modified')).toHaveCount(0)
    }
    await paragraphs.nth(6).click({ position: { x: 2, y: 10 } })
    await sm.page.keyboard.press('Home')
    await sm.page.keyboard.press('ArrowRight')
    await sm.page.keyboard.press('Enter')
    await sm.page.keyboard.press('ArrowLeft')
    await sm.page.keyboard.press('Delete')
    await expect(paragraphs).toHaveText(expected)
    await frame.getByRole('button', { name: '查看对比改动' }).click()
    await expect(frame.getByText('共 0 处改动')).toBeVisible()
    await frame.locator('.writing-close').click()
    await paragraphs.nth(1).click()
    await sm.page.keyboard.insertText('又')
    await expect(editor.locator('.modify')).toHaveAttribute('data-line', '2')
  } finally {
    await sm.dispose()
  }
})

test('插入章节、相邻导航和撤销各自定位正文，也能从批注和实体反查', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(realpathSync(tmpDir), 'chapters.db')
  execFileSync(python, ['-c', `
import sqlite3, sys
from storydb.serve.runners import run_init_story
run_init_story({"args":{"db_path":sys.argv[1],"title":"夜航"}})
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO T1_2_entity(name,kind) VALUES ('林舟','character')")
`, db])
  const sm = await StoryMakerApp.launch({ env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' } })
  try {
    const opened = await sm.request<{ groupId: string; windowId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(opened.groupId)
    const body = frame.locator('.writing-editor')
    const chapter = frame.locator('.crumb-title').nth(1)
    const submit = frame.getByRole('button', { name: '创建并开始写作' })
    const showChapters = () => frame.getByRole('button', { name: '切换章节' }).click()
    const createChapter = async (title: string, after?: string) => {
      await showChapters()
      await frame.getByRole('button', { name: '＋ 新建章节' }).click()
      await frame.getByPlaceholder('章节标题').fill(title)
      if (after) await frame.getByLabel('插入位置').selectOption({ label: after })
      await submit.click()
      await expect(chapter).toContainText(title)
    }
    await frame.getByPlaceholder('稿件标题').fill('夜航')
    await frame.getByPlaceholder('章节标题').fill('离港')
    await submit.click()
    await expect(chapter).toHaveText('第 1 章 离港')
    await body.click()
    await sm.page.keyboard.insertText('汽笛响起。')
    await createChapter('灯塔')
    await createChapter('潮汐', '在「1 离港」之后')
    await expect(chapter).toHaveText('第 2 章 潮汐')
    await body.click()
    await sm.page.keyboard.insertText('林舟望向海面。')
    await frame.getByRole('button', { name: '下一章' }).click()
    await expect(chapter).toHaveText('第 3 章 灯塔')
    await sm.command('app.undo')
    await expect(chapter).toHaveText('第 3 章 灯塔')
    await frame.getByRole('button', { name: '上一章' }).click()
    await expect(body).toHaveText('林舟望向海面。')
    await sm.command('app.undo')
    await expect(body).toHaveText('')
    await frame.getByRole('button', { name: '上一章' }).click()
    await expect(body).toHaveText('汽笛响起。')
    await frame.getByRole('button', { name: '下一章' }).click()
    await sm.command('app.redo')
    await expect(body).toHaveText('林舟望向海面。')

    await chapter.click()
    await frame.getByRole('dialog', { name: '节点简介' }).getByRole('button', { name: '重命名' }).click()
    await frame.getByRole('textbox', { name: '标题', exact: true }).fill('涨潮')
    await frame.locator('.writing-form').getByRole('button', { name: '保存' }).click()
    await expect(chapter).toHaveText('第 2 章 涨潮')

    const selectName = () => body.evaluate((element) => {
      const text = element.ownerDocument.createTreeWalker(element.querySelector('p')!, NodeFilter.SHOW_TEXT).nextNode()!
      window.getSelection()!.setBaseAndExtent(text, 0, text, 2)
    })
    await body.click()
    await selectName()
    await frame.locator('.writing-bubble [aria-label=批注]').click()
    await frame.getByPlaceholder('输入批注').fill('记下主角视线')
    await frame.getByRole('button', { name: '保存批注' }).click()
    await selectName()
    await frame.locator('.writing-bubble [aria-label=关联]').click()
    await frame.locator('.writing-choice').filter({ hasText: '林舟' }).first().click()
    await expect(frame.locator('.writing-margin')).toContainText('林舟')
    await expect(frame.getByRole('button', { name: '重新定位' })).toHaveCount(0)

    const sidebar = frame.getByRole('button', { name: '隐藏侧边栏' })
    const expandedIcon = await sidebar.locator('svg').innerHTML()
    await expect(sidebar).toHaveAttribute('title', /Alt\+B/)
    await body.press('Control+Alt+b')
    const collapsed = frame.getByRole('button', { name: '显示侧边栏' })
    await expect(collapsed).toBeVisible()
    expect(await collapsed.locator('svg').innerHTML()).not.toBe(expandedIcon)
    await collapsed.click()
    for (const name of ['创作助手', '整理入库', '查看对比改动', '锁定编辑'])
      await expect(frame.locator('.writing-bar').getByRole('button', { name })).toHaveAttribute('title', /Shift/)

    await sm.request('plugin:story', 'story.addAnnotation', {
      path: db, body: { nodeId: 1, type: 'entity', body: '人物设定' },
    })
    await frame.getByRole('button', { name: '批注', exact: true }).first().click()
    await expect(frame.locator('.annotation-manager-header')).toContainText('共 2 条批注')
    await expect(frame.locator('.annotation-library-row').filter({ hasText: '人物设定' })).toBeVisible()
    const note = frame.locator('.annotation-library-row').filter({ hasText: '记下主角视线' })
    await expect(note.locator('blockquote')).toHaveText('林舟')
    await frame.getByRole('searchbox', { name: '搜索批注' }).fill('主角视线')
    await expect(note).toBeVisible()
    await note.locator('.annotation-title-link').click()
    await expect(body.locator('.note-mark')).toHaveText('林舟')

    await frame.locator('.writing-card-target').filter({ hasText: '林舟' }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'story-detail' })).length).toBe(1)
    const [group] = await sm.windows({ typeId: 'story-detail' })
    const detail = sm.frame(group.id)
    await expect(detail.getByRole('button', { name: '正文', exact: true })).toHaveCount(0)
    await detail.getByRole('button', { name: '关联记录', exact: true }).click()
    await detail.getByRole('button', { name: '正文引用 1', exact: true }).click()
    const backlink = detail.locator('.detail-body-links li').filter({ hasText: '林舟' })
    await expect(backlink.locator('blockquote')).toHaveText('林舟')
    await backlink.getByRole('button', { name: /涨潮/ }).click()
    await expect.poll(async () => (await sm.windowById(opened.groupId))?.activeTabId).toBe(opened.windowId)
    await expect(frame.locator('.crumb-title').nth(1)).toContainText('涨潮')
    await expect.poll(() => body.evaluate((element) => element.ownerDocument.getSelection()?.toString())).toBe('林舟')

    await chapter.click()
    await frame.getByRole('dialog', { name: '节点简介' }).getByRole('button', { name: '在图谱上显示' }).click()
    await expect(frame.getByRole('button', { name: '图谱', exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(frame.locator('.graph-selection strong')).toContainText('涨潮')
  } finally {
    await sm.dispose()
  }
})

test('分批整理可切换同一字段的建议，更新与删除冲突时默认保留原记录', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(tmpDir, 'review.db')
  execFileSync(python, ['-c', `
from storydb.db import create_db
import sys
with create_db(sys.argv[1]) as db:
 db.executescript("""
 INSERT INTO T0_1_meta(title) VALUES ('海雾');
 INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'海雾','novel');
 INSERT INTO T3_1_episode(id,no,manuscript_id,title) VALUES(1,1,1,'起航');
 INSERT INTO T3_2_scene(id,episode_id,ordinal,slugline,body_md) VALUES
 (1,1,1,'港口','雾散了。'), (2,1,2,'海面','船开了。');
 """)
`, db])
  const sm = await StoryMakerApp.launch({
    userDataDir: tmpDir, env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  const model = await fakeModel((_, input) => {
    const range = JSON.parse(input)['本批范围']
    if (!range) return '{"operations":[["update","T3_2_scene'
    const first = range['改动序号'][0] === 1
    return {
      operations: [
        ['update', 'T3_2_scene', { id: 1 }, { slugline: first ? '码头' : '旧码头' }, '靠岸'],
        first ? ['delete', 'T3_2_scene', { id: 2 }, null, '离开海面']
          : ['update', 'T3_2_scene', { id: 2 }, { slugline: '外海' }, '船驶向外海'],
      ],
    }
  })
  try {
    await sm.request('plugin:story', 'story.settings.set', {
      llm: { model: 'model', baseUrl: model.baseUrl, key: 'test' },
    })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const paragraphs = frame.locator('.writing-editor p')
    await expect(paragraphs).toHaveCount(2)
    for (const p of [paragraphs.first(), paragraphs.last()]) {
      await p.click()
      await sm.page.keyboard.press('Home')
      await sm.page.keyboard.insertText('又')
    }
    await frame.locator('.writing-bar [aria-label=整理入库]').click()
    const review = frame.locator('.review-body')
    await review.getByText('分析入库内容').click()
    await expect(review.locator('.summary-variant select')).toBeVisible({ timeout: 15000 })
    const disputed = review.locator('.summary-change').filter({ hasText: '离开海面' })
    await expect(disputed.getByRole('checkbox')).not.toBeChecked()
    await review.locator('.summary-variant select').selectOption('1')
    await expect(review.locator('.after').filter({ hasText: '旧码头' })).toBeVisible()
    await review.getByText('确认并写入').click()
    await expect(review).toHaveCount(0)
    const library = await sm.request<{ scenes: { slugline: string }[] }>('plugin:story', 'story.library', { path: db })
    expect(library.scenes.map((s) => s.slugline)).toEqual(['旧码头', '海面'])
  } finally {
    model.close()
    await sm.dispose()
  }
})

test('侧边栏和页内助手共用正文建议，清空整场后直接写入不补空行', async ({ tmpDir }) => {
  test.skip(!hasStoryTestPython)
  const db = path.join(tmpDir, 'assistant.db')
  execFileSync(python, ['-c', `
from storydb.db import create_db
import sys
with create_db(sys.argv[1]) as db:
 db.executescript("""
 INSERT INTO T0_1_meta(title) VALUES ('渡口');
 INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'渡口','novel');
 INSERT INTO T3_1_episode(id,no,manuscript_id,title) VALUES(1,1,1,'开场');
 INSERT INTO T3_2_scene(id,episode_id,ordinal,body_md) VALUES
 (1,1,1,'天亮。'), (2,1,2,'登船。'), (3,1,3,'旧结尾。');
 """)
`, db])
  const sm = await StoryMakerApp.launch({
    userDataDir: tmpDir, env: { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' },
  })
  let input: Record<string, any> = {}
  const model = await fakeModel((_, raw) => {
    input = JSON.parse(raw)
    return {
      suggestions: [
        { paragraph: 1, op: 'before', text: '海风起。', reason: '环境' },
        { paragraph: 2, op: 'replace', text: '客人登船。', reason: '主语' },
        { paragraph: 3, op: 'delete', reason: '删除结尾' },
      ],
    }
  })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test' } })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const editor = frame.locator('.writing-editor')
    await expect(editor.locator('p')).toHaveCount(3)
    await frame.locator('.writing-bar [aria-label=创作助手]').click()
    const inline = frame.getByRole('dialog', { name: '页内创作助手' })
    await expect(inline.getByLabel('输出方式')).toHaveValue('edit')
    await expect(inline.getByLabel('输出方式').locator('option')).toHaveText(['修改内容', '仅回答', '自动'])
    const mode = inline.locator('.writing-mode')
    await expect(mode).toHaveCSS('flex-direction', 'row')
    const modeLabel = (await mode.locator('span').boundingBox())!
    const modeSelect = (await inline.getByLabel('输出方式').boundingBox())!
    expect(Math.abs(modeLabel.y + modeLabel.height / 2 - modeSelect.y - modeSelect.height / 2)).toBeLessThan(4)
    await inline.locator('.writing-close').click()
    await editor.locator('p').first().click()
    await sm.page.keyboard.press('Home')
    await sm.page.keyboard.insertText('等到')
    await frame.locator('.story-sidebar').getByRole('button', { name: '创作助手' }).click()
    const side = frame.locator('.generate-story')
    await expect(side.getByLabel('输出方式')).toHaveValue('edit')
    await expect(side.getByLabel('正文草稿')).toHaveValue('1')
    await side.getByRole('textbox', { name: '创作提示' }).fill('补充开场，改写登船，删掉结尾')
    await side.getByRole('button', { name: '发送', exact: true }).click()
    await expect(side.locator('.prose-suggestions article')).toHaveCount(3, { timeout: 15000 })
    expect(input['输出方式']).toBe('修改内容')
    expect(input['正文草稿'].current[0].md).toBe('等到天亮。')
    await side.getByText('全部采纳').click()
    await expect(side.getByText('取消采纳')).toHaveCount(3)
    await side.getByText('取消采纳').last().click()
    await side.getByText('采纳', { exact: true }).click()
    await side.getByText('查看章节正文').click()
    const expected = ['海风起。', '等到天亮。', '客人登船。']
    await expect(editor.locator('p')).toHaveText(expected)
    await sm.command('app.undo')
    await expect(editor.locator('p')).toHaveCount(4)
    await sm.command('app.redo')
    await expect(editor.locator('p')).toHaveText(expected)
    await frame.locator('.writing-bar [aria-label=整理入库]').click()
    await frame.getByText('不分析直接写入').click()
    await expect(frame.locator('.review-body')).toHaveCount(0)
    await expect(editor.locator('p')).toHaveText(expected)
    const lib = await sm.request<{ scenes: { body_md: string }[] }>('plugin:story', 'story.library', { path: db })
    expect(lib.scenes.map(s => s.body_md)).toEqual(['海风起。\n\n等到天亮。', '客人登船。', ''])
    await expect(frame.locator('.crumbs .modified')).toHaveCount(0)
  } finally {
    model.close()
    await sm.dispose()
  }
})
