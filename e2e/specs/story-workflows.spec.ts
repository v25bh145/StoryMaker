import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import {fakeModel} from '../support/story-model'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { folderWorkspace, StoryMakerApp } from '../support/driver'
import { storyTestPython as python, storydbSource as storydb } from '../support/story-runtime'

const env = { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' }

async function chooseStoryTask(frame: import('@playwright/test').FrameLocator, task: string, prompt = '') {
  await frame.getByRole('textbox', { name: '创作提示' }).fill(`${prompt ? prompt + ' ' : ''}#${task}`)
  await frame.getByRole('group', { name: '选择创作任务' }).getByRole('button', { name: `${task} 任务`, exact: true }).click()
}

test('从拍列表生成，拖入文本技能，确认写入，再从列表删除拍', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-generate-'))
  const db = path.join(userDataDir, '故事.db')
  const skill = path.join(userDataDir, '编剧技能.txt')
  const secondSkill = path.join(userDataDir, '节奏技能.md')
  fs.writeFileSync(skill, '写一个动作明确的拍。')
  fs.writeFileSync(secondSkill, '集中写等待的动作。')
  execFileSync(python, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', db])
  let modelInput = ''
  const model = await fakeModel((_system, input) => {
    modelInput = input
    return { operations: [
      { op: 'insert', table: 'T2_1_beat', ref: 'beat', values: { title: '在车站等人', emotion: -2, tension: 7 }, reason: '补充等待情节' },
      { op: 'insert', table: 'T1_2_entity', ref: 'actor', values: { name: '姜黎', kind: 'character' }, reason: '记录出场人物' },
      { op: 'insert', table: 'T2_2_beat_entity', values: { beat_id: { ref: 'beat' }, entity_id: { ref: 'actor' } }, reason: '写入出场关联' },
    ] }
  })
  const sm = await StoryMakerApp.launch({ userDataDir, env: { ...env, STORYMAKER_TEST_CONFIRM: '0,1' } })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    await sm.request('plugin:story', 'story.createRecord', {
      path: db, type: 'entity', body: { fields: { name: '排除的证人', kind: 'character' } },
    })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const beats = frame.getByRole('button', { name: '拍', exact: true })
    await beats.click()
    await frame.getByRole('navigation', { name: '故事页面' }).getByRole('button', { name: '创作助手' }).click()
    const prompt = frame.getByRole('textbox', { name: '创作提示' })
    await prompt.fill('/主线')
    await frame.getByRole('group', { name: '引用故事节点或批注' }).getByRole('button', { name: '主线 时间线' }).click()
    await expect(prompt.getByRole('button', { name: '移除引用 主线' })).toBeVisible()
    await prompt.press('End')
    await prompt.press('Space')
    await prompt.press('A')
    await frame.getByText('上下文控制', { exact: true }).click()
    const memory = frame.locator('.story-memory')
    const list = memory.getByRole('region', { name: '节点列表' })
    const pinned = memory.getByRole('region', { name: '已固定节点' })
    const removed = memory.getByRole('region', { name: '已删除节点' })
    const type = list.getByLabel('节点类型')
    await expect(type.locator('option')).toHaveCount(17)
    await type.selectOption('timeline')
    await expect(list.getByText('排除的证人', { exact: true })).toHaveCount(0)
    await list.getByRole('searchbox', { name: '搜索节点' }).fill('主线')
    const timeline = list.locator('.memory-row', { hasText: '主线' })
    await timeline.getByRole('button', { name: '添加并固定' }).click()
    await expect(timeline).toHaveCount(0)
    await pinned.getByRole('button', { name: '修改' }).click()
    await pinned.getByLabel('名称', { exact: true }).fill('任务中的主线')
    await pinned.getByRole('button', { name: '保存上下文修改' }).click()
    const fixedTimeline = pinned.locator('summary strong').filter({ hasText: '任务中的主线' })
    await expect(fixedTimeline).toBeVisible()
    await pinned.getByRole('button', { name: '删除' }).click()
    await expect(fixedTimeline).toHaveCount(0)
    await removed.getByRole('button', { name: '恢复', exact: true }).click()
    await expect(fixedTimeline).toBeVisible()
    await type.selectOption('entity')
    await list.getByRole('searchbox', { name: '搜索节点' }).fill('证人')
    const witness = list.locator('.memory-row', { hasText: '排除的证人' })
    await witness.getByRole('button', { name: '删除' }).click()
    await expect(witness).toHaveCount(0)
    await removed.getByRole('button', { name: '恢复', exact: true }).click()
    await witness.getByRole('button', { name: '删除' }).click()
    await expect(removed.getByText('排除的证人', { exact: true })).toBeVisible()
    await memory.locator(':scope > summary').click()
    await frame.getByRole('region', { name: '创作提示与回答', exact: true }).getByText('提示技能', { exact: true }).click()
    const picker = frame.getByRole('button', { name: '选择技能文件…' })
    const box = (await picker.boundingBox())!
    await sm.simulateExternalDrop([skill, secondSkill], box.x + box.width / 2, box.y + box.height / 2)
    await expect(frame.getByText('编剧技能.txt', { exact: false }).first()).toBeVisible()
    const workspace = path.join(userDataDir, 'workspace.json')
    await expect.poll(() => fs.existsSync(workspace) ? JSON.parse(fs.readFileSync(workspace, 'utf8')).skillHistory : undefined)
      .toEqual([skill, secondSkill])
    await frame.getByRole('button', { name: '移除技能 编剧技能.txt' }).click()
    await frame.getByRole('button', { name: '移除技能 节奏技能.md' }).click()
    const skills = frame.locator('.generate-story .skill-picker')
    const history = skills.getByText('历史技能', { exact: true })
    if (!await history.isVisible()) await skills.locator(':scope > summary').click()
    await history.click()
    await skills.getByRole('checkbox', { name: /编剧技能.txt/ }).check()
    await skills.getByRole('checkbox', { name: /节奏技能.md/ }).check()
    await skills.getByRole('button', { name: '添加所选历史技能' }).click()
    await skills.getByRole('button', { name: '删除历史技能 节奏技能.md' }).click()
    await expect(skills.getByRole('checkbox', { name: /节奏技能.md/ })).toHaveCount(0)
    await expect(skills.getByRole('checkbox', { name: /编剧技能.txt/ })).toBeVisible()
    await expect(skills.getByRole('button', { name: '移除技能 节奏技能.md' })).toBeVisible()
    await expect.poll(() => JSON.parse(fs.readFileSync(workspace, 'utf8')).skillHistory).toEqual([skill])
    expect(fs.readFileSync(secondSkill, 'utf8')).toBe('集中写等待的动作。')
    await frame.getByRole('button', { name: '发送', exact: true }).click()
    await expect(frame.getByRole('heading', { name: '核对 3 项变更' })).toBeVisible({ timeout: 25_000 })
    await expect(frame.getByRole('region', { name: '节点', exact: true }).getByText('新增拍', { exact: true })).toBeVisible()
    await expect(frame.getByRole('region', { name: '关联', exact: true }).getByText('新增出场与参与', { exact: true })).toBeVisible()
    const submitted = JSON.parse(modelInput)
    expect(submitted['显式引用']).toEqual([{ type: 'timeline', id: 1, label: '任务中的主线' }])
    expect(submitted['本次故事记忆'].entries).toContainEqual(expect.objectContaining({
      key: 'timeline:1', details: expect.objectContaining({ name: '任务中的主线' }),
    }))
    expect(submitted['现有记录'].T1_1_timeline[0].name).toBe('任务中的主线')
    expect(submitted['现有记录'].T1_2_entity).toEqual([])
    const timelineSource = await sm.request<{ fields: { name: string } }>('plugin:story', 'story.record', {
      path: db, type: 'timeline', id: 1,
    })
    expect(timelineSource.fields.name).toBe('主线')
    await memory.locator(':scope > summary').click()
    await memory.getByLabel('查看上次任务实际使用的记忆').check()
    await expect(memory.getByRole('region', { name: '上次实际使用的记忆' })).toContainText('任务中的主线')
    await expect(list).toHaveCount(0)
    await memory.locator(':scope > summary').click()
    expect(JSON.parse(modelInput)['用户选用的技能']).toContain('写一个动作明确的拍。')
    expect(JSON.parse(modelInput)['用户选用的技能']).toContain('集中写等待的动作。')
    await frame.getByLabel('修改标题', { exact: true }).fill('在车站等证人')
    await frame.getByRole('button', { name: /返回变更顶部/ }).click()
    await expect(frame.locator('.generate-preview-head')).toBeFocused()
    await frame.getByRole('button', { name: '确认并写入' }).click()
    const summary = async () => (await sm.request<{ counts: { beats: number } }>('plugin:story', 'story.stats', { path: db })).counts.beats
    expect(await summary()).toBe(0)
    await frame.getByRole('button', { name: '确认并写入' }).click()
    await expect(frame.getByRole('region', { name: '创作提示与回答', exact: true })
      .getByRole('status').filter({ hasText: '已写入 3 项变更' })).toBeVisible()
    await beats.click()
    await expect(frame.getByRole('img', { name: /情绪随列表/ })).toBeVisible()
    const row = frame.getByRole('row', { name: /在车站等证人/ })
    await row.click({ button: 'right' })
    await frame.getByRole('button', { name: '删除节点…' }).click()
    const confirm = frame.getByRole('dialog', { name: '删除确认' })
    await expect(confirm).toContainText('级联删除 1 行')
    expect(await summary()).toBe(1)
    await confirm.getByRole('button', { name: '确认删除' }).click()
    await expect(row).toHaveCount(0)
    expect(await summary()).toBe(0)
  } finally {
    await sm.dispose()
    model.close()
  }
})

test('上下文管理可传入选中节点正文，筛选结果可批量增删且固定删除节点同样可筛选', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-memory-'))
  const db = path.join(userDataDir, '故事.db')
  execFileSync(python, ['-c', `
import sys
from storydb.db.database import open_db
from storydb.serve.runners import run_init_story
run_init_story({"args": {"db_path": sys.argv[1], "title": "上下文"}})
with open_db(sys.argv[1]) as db, db.transaction():
    db.execute("INSERT INTO T1_2_entity(name, kind) VALUES ('批量甲','character'), ('批量乙','character'), ('甲','character'), ('乙','character')")
    for n in range(205):
        db.execute("INSERT INTO T1_2_entity(name,kind) VALUES (?,'item')", (f'测试物品{n}',))
    db.execute("INSERT INTO T3_5_manuscript(id, title, form) VALUES (1,'测试稿件','novel')")
    db.execute("INSERT INTO T3_1_episode(id, no, title, manuscript_id) VALUES (1,1,'第一章',1)")
    db.execute("INSERT INTO T3_2_scene(id, episode_id, ordinal, body_md) VALUES (1,1,1,'场景甲的正文')")
    db.execute("INSERT INTO T3_2_scene(id, episode_id, ordinal) VALUES (2,1,2)")
    db.execute("INSERT INTO T3_4_shot(id, scene_id, ordinal, start_ms, end_ms, time_ms) VALUES (1,2,1,0,10,10)")
    db.execute("UPDATE T3_4_shot SET body_md='镜头正文' WHERE id=1")
    db.execute("INSERT INTO T2_1_beat(id, ordinal, title) VALUES (1,1,'开场'), (2,2,'第二拍')")
    db.execute("INSERT INTO T3_3_scene_beat(scene_id, beat_id) VALUES (1,1), (2,2)")
`, db])
  let modelInput = ''
  const model = await fakeModel((system, input) => {
    if (system.includes('自动选择上下文')) return { keys: ['entity:1', 'entity:1', 'entity:9999'] }
    modelInput = input
    return { reply: '收到。' }
  })
  const sm = await StoryMakerApp.launch({ userDataDir, env })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('navigation', { name: '故事页面' }).getByRole('button', { name: '创作助手' }).click()
    await frame.getByText('上下文控制', { exact: true }).click()
    const memory = frame.locator('.story-memory')
    const list = memory.getByRole('region', { name: '节点列表' })
    const pinned = memory.getByRole('region', { name: '已固定节点' })
    const removed = memory.getByRole('region', { name: '已删除节点' })
    const type = list.getByLabel('节点类型')
    const search = list.getByRole('searchbox', { name: '搜索节点' })
    await type.selectOption('entity')
    await search.fill('测试物品')
    await list.getByRole('button', { name: '全部添加 (205)' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(40)
    await pinned.getByRole('button', { name: '全部取消固定 (205)' }).click()
    await list.getByRole('button', { name: '全部删除 (205)' }).click()
    await removed.getByRole('button', { name: '全部恢复 (205)' }).click()
    await search.fill('批量')
    await expect(list.locator('.memory-row')).toHaveCount(2)
    await list.getByRole('button', { name: '全部添加 (2)' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(2)
    const pinQuery = pinned.getByRole('searchbox')
    await pinQuery.fill('批量甲')
    await expect(search).toHaveValue('批量')
    await expect(pinned.locator('.memory-row')).toHaveCount(1)
    await pinned.getByRole('button', { name: '全部取消固定 (1)' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(0)
    await pinQuery.fill('')
    await expect(pinned.locator('.memory-row')).toHaveCount(1)
    await search.fill('乙')
    await list.getByRole('button', { name: '全部删除' }).click()
    await expect(removed.locator('.memory-row')).toHaveCount(1)
    await removed.getByRole('searchbox').fill('批量')
    await expect(removed.locator('.memory-row')).toHaveCount(0)
    await expect(removed.getByText('没有符合条件的节点。')).toBeVisible()
    await removed.getByRole('searchbox').fill('')
    await removed.getByRole('button', { name: '全部恢复 (1)' }).click()
    await expect(removed.locator('.memory-row')).toHaveCount(0)
    await expect(list.locator('.memory-row')).toHaveCount(1)
    const pinType = pinned.getByLabel('节点类型')
    await pinType.selectOption('beat')
    await type.selectOption('beat')
    await search.fill('')
    await expect(list.locator('.memory-row')).toHaveCount(2)
    await list.getByRole('button', { name: '全部删除' }).click()
    await expect(removed.locator('.memory-row')).toHaveCount(2)
    await removed.getByRole('button', { name: '全部恢复 (2)' }).click()
    await expect(removed.locator('.memory-row')).toHaveCount(0)
    await list.getByRole('button', { name: '全部添加' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(2)
    const checkbox = memory.getByRole('checkbox', { name: '传入正文' })
    await expect(checkbox).not.toBeChecked()
    const firstBeat = pinned.locator('.memory-row').filter({ hasText: '开场' })
    await firstBeat.locator('summary').click()
    await expect(firstBeat.locator('dd').filter({ hasText: '场景甲的正文' })).toHaveCount(0)
    await checkbox.check()
    await expect(firstBeat.locator('dd').filter({ hasText: '场景甲的正文' })).toBeVisible()
    await checkbox.uncheck()
    await expect(firstBeat.locator('dd').filter({ hasText: '场景甲的正文' })).toHaveCount(0)
    await checkbox.check()
    await pinType.selectOption('scene')
    await type.selectOption('scene')
    await expect(list.locator('.memory-row')).toHaveCount(2)
    await list.getByRole('button', { name: '全部添加' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(2)
    for (const row of await pinned.locator('.memory-row').all()) await row.locator('summary').click()
    await expect(pinned.locator('dd').filter({ hasText: '场景甲的正文' })).toHaveCount(1)
    await expect(pinned.locator('dd').filter({ hasText: '镜头正文' })).toHaveCount(1)
    await pinType.selectOption('shot')
    await type.selectOption('shot')
    await list.getByRole('button', { name: '全部添加' }).click()
    await expect(pinned.locator('.memory-row')).toHaveCount(1)
    await pinned.locator('summary').click()
    await expect(pinned.locator('dd').filter({ hasText: '镜头正文' })).toBeVisible()
    for (const kind of ['episode', 'manuscript']) {
      await type.selectOption(kind)
      await list.getByRole('button', { name: '全部添加 (1)' }).click()
      await pinType.selectOption(kind)
      await pinned.locator('summary').click()
      await expect(pinned.locator('dd').filter({ hasText: /场景甲的正文|镜头正文/ })).toHaveCount(0)
    }
    await pinType.selectOption('entity')
    await memory.getByRole('button', { name: '由llm预处理选择上下文' }).click()
    await expect(memory.getByText('预处理新增固定节点 1 个。')).toBeVisible()
    await expect(pinned.locator('.memory-row')).toHaveCount(2)
    const prompt = frame.getByRole('textbox', { name: '创作提示' })
    await prompt.fill('总结前面的内容')
    await frame.getByLabel('输出方式').selectOption('reply')
    await frame.getByRole('button', { name: '发送问题' }).click()
    await expect(frame.getByLabel('助手回答')).toHaveText('收到。')
    const entries = JSON.parse(modelInput)['本次故事记忆'].entries as Array<{ key: string; details?: Record<string, string> }>
    const body = (key: string) => entries.find((entry) => entry.key === key)?.details?.body_md
    expect(body('beat:1')).toBeUndefined()
    expect(body('beat:2')).toBeUndefined()
    expect(body('scene:1')).toBe('场景甲的正文')
    expect(body('scene:2')).toBeUndefined()
    expect(body('shot:1')).toBe('镜头正文')
    expect(body('episode:1')).toBeUndefined()
    expect(body('manuscript:1')).toBeUndefined()
  } finally {
    await sm.dispose()
    model.close()
  }
})

test('建库任务运行时可移动窗口，模板补全字段并显示产物地址', async () => {
  test.skip(!fs.existsSync(python) || !fs.existsSync(path.join(storydb, 'tests/test_template.py')), '缺少 storyDB 模板测试素材')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-template-'))
  const source = path.join(userDataDir, '模板.db')
  const output = path.join(userDataDir, '新故事.db')
  const fixture = JSON.parse(execFileSync(python, ['-c', `
import json, sys
from storydb.template.convert import prototype_from_output
from storydb.db.persist import persist
from tests.test_template import _template_output, _instance_output
persist(prototype_from_output(_template_output(), template=True), None, sys.argv[1], story=False)
data = _instance_output()
del data["beats"][0]["story_time_order"]
del data["edges"][0]["kind"]
del data["foreshadows"][0]["importance"]
print(json.dumps(data))
`, source], { cwd: storydb, encoding: 'utf8' }))
  let release = () => {}
  const waiting = new Promise<void>((resolve) => { release = resolve })
  const invalid = structuredClone(fixture)
  invalid.beats[0].characters.push({ key: '钻探队工友', role: 'actor' })
  fixture.entities.push({
    key: 'crew', name: '钻探队工友', kind: 'organization', description: '卸设备的钻探班组', importance: 2,
  })
  fixture.beats[0].characters.push({ key: 'crew', role: 'actor' })
  let generationCalls = 0
  const model = await fakeModel(async (system) => {
    await waiting
    if (system.startsWith('你是故事设计师')) {
      generationCalls += 1
      if (generationCalls === 1) return '仅返回正文说明'
      if (generationCalls === 2) return invalid
    }
    return fixture
  })
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { ...env, STORYMAKER_TEST_OPEN_FILE: source, STORYMAKER_TEST_SAVE_FILE: output },
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(folderWorkspace({
      roots: [], geometry: { x: 20, y: 100, width: 360, height: 470 },
    }))),
  })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    const folder = await sm.createWindow({ typeId: 'folder', geometry: { x: 20, y: 100, width: 360, height: 470 } })
    // Start with separate groups to exercise dragging during a running job.
    await sm.createWindow({ typeId: 'story-new', geometry: { x: 420, y: 80, width: 660, height: 640 } })
    await sm.command('window.show:story-new')
    expect(await sm.windows({ typeId: 'story-new' })).toHaveLength(1)
    const [group] = await sm.windows({ typeId: 'story-new' })
    await sm.waitForReady(group.id)
    const frame = sm.frame(group.id)
    const templateMode = frame.getByRole('button', { name: '从模板创建' })
    await templateMode.press('Space')
    await expect(templateMode).toHaveAttribute('aria-pressed', 'true')
    await frame.getByRole('button', { name: '选择模板…' }).click()
    await frame.getByLabel('创作要求').fill('改成码头故事')
    await frame.getByRole('button', { name: '保存位置…' }).click()
    await frame.getByRole('button', { name: '创建故事库', exact: true }).click()
    await expect(frame.getByRole('progressbar', { name: '创建故事库进度' })).toBeVisible({ timeout: 20_000 })
    const target = (await sm.windows()).find((window) => window.id === folder.id)!
    await sm.dragWindowTo(group.id, target.geometry.x + 100, target.geometry.y + 12)
    await expect.poll(async () => (await sm.windows({ typeId: 'story-new' }))[0]?.id).toBe(folder.id)
    const merged = (await sm.windows({ typeId: 'story-new' }))[0]
    expect(merged.tabs.map((tab) => tab.typeId)).toEqual(['folder', 'story-new'])
    await sm.waitForReady(merged.id)
    const mergedFrame = sm.frame(merged.id)
    await expect(mergedFrame.getByLabel('创作要求')).toHaveValue('改成码头故事')
    await expect(mergedFrame.getByRole('progressbar', { name: '创建故事库进度' })).toBeVisible()
    release()
    await expect(mergedFrame.getByRole('status')).toHaveText('故事库已创建', { timeout: 25_000 })
    await expect(mergedFrame.getByRole('region', { name: '输出文件' })).toContainText(output)
    expect(fs.existsSync(output)).toBe(true)
    expect(generationCalls).toBe(3)
    const importance = execFileSync(python, ['-c', 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT importance FROM T2_4_foreshadow").fetchone()[0])', output], { encoding: 'utf8' })
    expect(importance.trim()).toBe('3')
    const body = execFileSync(python, [
      '-c', 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT sum(length(body_md)) FROM T3_2_scene").fetchone()[0])', output,
    ], { encoding: 'utf8' })
    expect(Number(body.trim())).toBeGreaterThan(0)
  } finally {
    release()
    await sm.dispose()
    model.close()
  }
})

test('设置聚合插件页面并保存主题，开发者工具以独立窗口打开', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('window.show:settings')
    await sm.command('app.settings')
    expect(await sm.windows({ typeId: 'settings' })).toHaveLength(1)
    const folder = await sm.createWindow({ typeId: 'folder', geometry: { x: 20, y: 90, width: 360, height: 470 } })
    const [settings] = await sm.windows({ typeId: 'settings' })
    expect(settings.tabs.map((tab) => tab.typeId)).toEqual(['settings', 'story-settings', 'tasks-settings', 'story-new'])
    const window = sm.page.locator(`[data-window-id="${settings.id}"]`)
    const sidebar = window.getByRole('navigation', { name: '设置分类' })
    await expect(sidebar.getByRole('button')).toHaveText(['系统', '外观', '快捷键'])
    const notifyTab = settings.tabs.find((tab) => tab.typeId === 'tasks-settings')!
    const notify = window.frameLocator(`iframe[data-tab-id="${notifyTab.id}"]`)
    await expect(notify.getByRole('checkbox', { name: '任务结束时显示通知' })).toBeVisible()
    await sidebar.getByRole('button', { name: '外观' }).click()
    const frame = sm.frame(settings.id)
    await sidebar.getByRole('button', { name: '快捷键' }).click()
    await frame.getByLabel('锁定编辑').press('Control+Shift+J')
    await expect(frame.getByRole('alert')).toContainText('已用于')
    await frame.getByLabel('锁定编辑').press('Control+Shift+U')
    await expect(frame.getByLabel('锁定编辑')).toHaveValue('Mod+Shift+U')
    await frame.getByText('全部恢复默认').click()
    await frame.getByText('确认恢复').click()
    await expect(frame.getByLabel('锁定编辑')).toHaveValue('Mod+Shift+L')
    await sidebar.getByRole('button', { name: '外观' }).click()
    const dark = frame.getByRole('radio', { name: '暗色' })
    await expect(dark).toBeInViewport()
    await dark.click()
    await expect(dark).toBeChecked()
    await expect.poll(() => sm.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark')
    await expect(frame.locator('html')).toHaveCSS('color-scheme', 'dark')
    expect(JSON.parse(fs.readFileSync(path.join(sm.userDataDir, 'theme.json'), 'utf8'))).toBe('dark')
    await sidebar.getByRole('button', { name: '系统' }).click()
    const storyTab = settings.tabs.find((tab) => tab.typeId === 'story-settings')!
    await sm.command(`window.focus-tab:${storyTab.id}`)
    const story = window.frameLocator(`iframe[data-tab-id="${storyTab.id}"]`)
    const llm = story.getByRole('group', { name: 'LLM 文本' })
    const vlm = story.getByRole('group', { name: 'VLM 视觉' })
    await llm.getByLabel('提供商').selectOption('openai')
    await expect(llm.getByLabel('模型', { exact: true })).toHaveValue('gpt-5.4-mini')
    await llm.getByLabel('思考强度').selectOption('high')
    await vlm.getByLabel('提供商').selectOption('deepseek')
    await expect(vlm.getByLabel('模型', { exact: true })).toHaveValue('deepseek-flash')
    await vlm.getByLabel('思考强度').selectOption('none')
    await story.getByRole('button', { name: '保存', exact: true }).click()
    await expect(story.getByText('已保存。新任务将使用已保存的模型配置。')).toBeVisible()
    const { settings: configured } = await sm.request<{ settings: {
      llm: { provider: string; model: string; reasoning: string }, vlm: { provider: string; model: string; reasoning: string }
    } }>('plugin:story', 'story.settings.get')
    expect(configured.llm).toMatchObject({ provider: 'openai', model: 'gpt-5.4-mini', reasoning: 'high' })
    expect(configured.vlm).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash', reasoning: 'none' })
    const target = (await sm.windows()).find((item) => item.id === folder.id)!
    await sm.command(`window.focus-tab:${storyTab.id}`)
    await sm.dragWindowTo(settings.id, target.geometry.x + 100, target.geometry.y + 12)
    await expect.poll(async () => (await sm.windows({ typeId: 'settings' }))[0]?.id).toBe(folder.id)
    await sm.command('app.settings')
    const [merged] = await sm.windows({ typeId: 'settings' })
    expect(merged.tabs.map((tab) => tab.typeId)).toEqual(['folder', 'settings', 'story-settings', 'tasks-settings', 'story-new'])
    const prior = merged.geometry
    await sm.app.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('app.devTools')!.click(undefined, BrowserWindow.getAllWindows()[0]!, {} as Electron.Event)
    })
    await expect.poll(() => sm.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.webContents.isDevToolsOpened()))).toBe(true)
    expect((await sm.windows({ typeId: 'settings' }))[0].geometry).toEqual(prior)
  } finally { await sm.dispose() }
})

test('详情依拍序切换，创作助手不再提供渲染任务', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-destinations-'))
  const db = path.join(userDataDir, '故事.db')
  execFileSync(python, ['-c', `
import sys
from storydb.db.database import open_db
from storydb.serve.runners import run_init_story
run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})
with open_db(sys.argv[1]) as db, db.transaction():
    db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (3,10,'先发生'), (1,20,'后发生')")
    db.execute("INSERT INTO T3_5_manuscript(title, form) VALUES ('测试稿件', 'novel')")
`, db])
  const sm = await StoryMakerApp.launch({ userDataDir, env })
  try {
    const graph = await sm.request<{ groupId: string; windowId: string }>('plugin:story', 'story.openGraph', { path: db })
    const detail = await sm.request<{ groupId: string }>('plugin:story', 'story.openDetail', { path: db, type: 'beat', id: 3 })
    const frame = sm.frame(detail.groupId)
    await expect(frame.getByRole('button', { name: '上一个' })).toBeDisabled()
    await frame.getByRole('button', { name: '下一个' }).click()
    await expect(frame.locator('[data-field="title"] input, [data-field="title"] textarea')).toHaveValue('后发生')
    await expect(frame.getByRole('button', { name: '下一个' })).toBeDisabled()
    await frame.getByRole('button', { name: '上一个' }).click()
    await expect(frame.locator('[data-field="title"] input, [data-field="title"] textarea')).toHaveValue('先发生')

    await sm.command(`window.focus-tab:${graph.windowId}`)
    const graphFrame = sm.frame(graph.groupId)
    await graphFrame.getByRole('button', { name: '创作助手', exact: true }).click()
    const submit = graphFrame.getByRole('button', { name: '提交任务' })
    const prompt = graphFrame.getByRole('textbox', { name: '创作提示' })
    await prompt.fill('#')
    const menu = graphFrame.getByRole('group', { name: '选择创作任务' })
    await expect(menu.getByRole('button', { name: '追加新视频作为新章节 任务', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '连续性校验 任务', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '渲染 任务', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('button')).toHaveCount(2)
    await expect(menu.getByRole('button', { name: /编排|抽模板|追加一集/ })).toHaveCount(0)
    await prompt.press('Escape')
    await chooseStoryTask(graphFrame, '连续性校验')
    await expect(submit).toBeEnabled()
    await expect(graphFrame.getByRole('button', { name: '选择输出目录…' })).toHaveCount(0)
  } finally { await sm.dispose() }
})

test('创作助手提供新任务名称，新建故事库在从模板创建右侧提供抽模板', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-task-menu-'))
  const db = path.join(userDataDir, '故事.db')
  execFileSync(python, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', db])
  const sm = await StoryMakerApp.launch({ userDataDir, env })
  try {
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('navigation', { name: '故事页面' }).getByRole('button', { name: '创作助手' }).click()
    await frame.getByRole('textbox', { name: '创作提示' }).fill('#')
    const menu = frame.getByRole('group', { name: '选择创作任务' })
    await expect(menu.getByRole('button', { name: '追加新视频作为新章节 任务', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '连续性校验 任务', exact: true })).toBeVisible()
    await expect(menu.getByRole('button', { name: '渲染 任务', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('button')).toHaveCount(2)
    await expect(menu.getByRole('button', { name: /编排|抽模板|追加一集/ })).toHaveCount(0)

    await sm.command('window.show:story-new')
    const [created] = await sm.windows({ typeId: 'story-new' })
    await sm.waitForReady(created.id)
    const createFrame = sm.frame(created.id)
    const modes = await createFrame.locator('.project-modes button').allTextContents()
    expect(modes).toEqual(['空白故事库', '从一句话创建', '导入文本', '导入视频', '从模板创建', '抽模板'])
    await createFrame.getByRole('button', { name: '抽模板', exact: true }).click()
    await expect(createFrame.getByRole('button', { name: '抽模板', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(createFrame.getByRole('button', { name: '选择故事库…' })).toBeVisible()
    await expect(createFrame.getByRole('button', { name: '创建故事库', exact: true })).toBeDisabled()
  } finally { await sm.dispose() }
})

test('新建故事库的抽模板模式抽象故事库并生成模板文件', async () => {
  test.skip(!fs.existsSync(python) || !fs.existsSync(path.join(storydb, 'tests/test_template.py')), '缺少 storyDB 模板测试素材')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-extract-'))
  const source = path.join(userDataDir, '源故事.db')
  const output = path.join(userDataDir, '结构模板.db')
  execFileSync(python, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', source])
  const fixture = JSON.parse(execFileSync(python, ['-c', `
import json
from tests.test_template import _template_output
print(json.dumps(_template_output()))
`], { cwd: storydb, encoding: 'utf8' }))
  const model = await fakeModel(async () => fixture)
  const sm = await StoryMakerApp.launch({
    userDataDir,
    env: { ...env, STORYMAKER_TEST_OPEN_FILE: source, STORYMAKER_TEST_SAVE_FILE: output },
  })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    await sm.command('window.show:story-new')
    const [group] = await sm.windows({ typeId: 'story-new' })
    await sm.waitForReady(group.id)
    const frame = sm.frame(group.id)
    await frame.getByRole('button', { name: '抽模板', exact: true }).click()
    await frame.getByRole('button', { name: '选择故事库…' }).click()
    await expect(frame.getByText('源故事.db', { exact: true })).toBeVisible()
    await frame.getByRole('button', { name: '保存位置…' }).click()
    await frame.getByRole('button', { name: '创建故事库', exact: true }).click()
    await expect(frame.getByRole('status')).toHaveText('模板已创建', { timeout: 30_000 })
    await expect(frame.getByRole('button', { name: '打开故事库', exact: true })).toHaveCount(0)
    expect(fs.existsSync(output)).toBe(true)
    const created = JSON.parse(execFileSync(python, ['-c', `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps([
        db.execute("SELECT kind FROM T0_1_meta WHERE id=1").fetchone()[0],
        db.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0],
    ]))
`, output], { encoding: 'utf8' }))
    expect(created).toEqual(['template', 10])
  } finally {
    await sm.dispose()
    model.close()
  }
})

test('一句话创建支持 16 个开场和完整图谱，落库后可继续校验与改稿', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-creative-'))
  const db = path.join(userDataDir, '雾港.db')
  const skill = path.join(userDataDir, '开场.md')
  fs.writeFileSync(skill, '用一封信驱动冲突。')
  const calls: Array<Record<string, unknown>> = []
  const titles = Array.from({ length: 16 }, (_, index) => `码头方案 ${index + 1}`)
  const model = await fakeModel((system, input) => {
    const body = JSON.parse(input)
    calls.push(body)
    if (body['方案序号']) {
      expect(system).toContain('你是故事创作助手')
      const title = titles[body['方案序号'] - 1]
      const detailed = title === titles.at(-1)
      const needsRecovery = title === titles.at(-2)
      const name = detailed ? '林遥' : `码头邮差 ${body['方案序号']}`
      return {
        title,
        reply: `**${title}**：${name}撬开错装的箱子。\n\n- 箱里只有一封信。`,
        beats: [['发现线索', detailed ? '**清点货物**时发现异常。' : `发现第 ${body['方案序号']} 份遗失的货物。`, [1]]],
        entities: [['character', name, '码头调度员']],
        protagonists: [1],
        ...(detailed ? { extra: [
          { table: 'T1_2_entity', values: { kind: 'character', name: '吴双' }, ref: 'witness' },
          { table: 'T1_7_relation', values: { from_entity_id: '@e1', to_entity_id: '@witness', kind: '同事' }, ref: 'relation' },
          { table: 'T2_9_relation_beat', values: { relation_id: '@relation', beat_id: '@b1', status: 'start' } },
          ...Array.from({ length: 81 }, (_, index) => ({ table: 'T1_2_entity', values: { kind: 'item', name: `货物 ${index + 1}` } })),
        ] } : {}),
        ...(needsRecovery ? { extra: [
          { table: 'T3_3_scene_beat', values: { scene_id: 1, beat_id: '@missing' } },
        ] } : {}),
      }
    }
    if (body['待检查拍']) return {
      findings: [{ kind: 'timeline_conflict', beatId: 1, evidenceBeatIds: [1], detail: '时间未交代', suggestion: '明确何时取信' }],
    }
    return { operations: [{ op: 'delete', table: 'T2_1_beat', pk: { id: 1 }, reason: '按用户要求清理该拍' }] }
  })
  const sm = await StoryMakerApp.launch({ userDataDir, env: {
    ...env, STORYMAKER_TEST_SAVE_FILE: db, STORYMAKER_TEST_CONFIRM: '1',
  } })
  try {
    expect(await sm.app.evaluate(({ app }) => app.getName())).toBe('StoryMaker')
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    await sm.command('window.show:story-new')
    const [newProject] = await sm.windows({ typeId: 'story-new' })
    await sm.waitForReady(newProject.id)
    const seed = sm.frame(newProject.id)
    const seedMode = seed.getByRole('button', { name: '从一句话创建' })
    await seedMode.press('Enter')
    await expect(seedMode).toHaveAttribute('aria-pressed', 'true')
    await seed.getByLabel('一句话设想').fill('邮差在码头捡到一封寄给明天的信。')
    await expect(seed.getByLabel('开场方案数量')).toHaveValue('3')
    await seed.getByLabel('开场方案数量').selectOption('16')
    await seed.getByText('提示技能', { exact: true }).click()
    const picker = seed.getByRole('button', { name: '选择技能文件…' })
    const box = (await picker.boundingBox())!
    await sm.simulateExternalDrop([skill], box.x + box.width / 2, box.y + box.height / 2)
    await expect(seed.getByText('开场.md', { exact: false }).first()).toBeVisible()
    await seed.getByRole('button', { name: '生成开场方案' }).click()
    await expect(seed.getByRole('heading', { name: '选择并编辑开场' })).toBeVisible()
    expect(calls[0]?.['用户选用的技能']).toContain('用一封信驱动冲突')
    expect(calls[0]?.['开场数量']).toBe(16)
    expect(calls).toHaveLength(17)
    expect(new Set(calls.map((input) => input['方案序号'])).size).toBe(16)
    expect(calls.filter((input) => input['方案序号'] === 15)).toHaveLength(2)
    await expect(seed.locator('.opening-preview button[aria-pressed]')).toHaveCount(16)
    await seed.getByRole('button', { name: '码头方案 15', exact: true }).click()
    await expect(seed.getByRole('status').filter({ hasText: '部分补充节点或关联未通过校验' })).toBeVisible()
    expect(fs.existsSync(db)).toBe(false)
    await seed.getByLabel('一句话设想').fill('修改设想，保留已有开场')
    await expect(seed.getByRole('heading', { name: '选择并编辑开场' })).toBeVisible()
    await seed.getByRole('button', { name: '空白故事库' }).click()
    await seedMode.click()
    await expect(seed.getByRole('heading', { name: '选择并编辑开场' })).toBeVisible()
    await seed.getByRole('button', { name: '码头方案 16', exact: true }).click()
    await seed.getByLabel('故事标题').fill('改稿后的码头故事')
    await expect(seed.getByLabel('首场标题')).toHaveCount(0)
    await expect(seed.getByLabel('首场摘要')).toHaveCount(0)
    const reply = seed.getByRole('article', { name: '助手回答' })
    await expect(reply.locator('strong')).toHaveText('码头方案 16')
    await expect(reply.getByRole('listitem')).toHaveText('箱里只有一封信。')
    await seed.getByText('查看或编辑 88 项节点和关联').click()
    const nodes = seed.getByRole('region', { name: '节点', exact: true })
    const links = seed.getByRole('region', { name: '关联', exact: true })
    await expect(links.getByRole('heading', { name: '关系事件 1' })).toBeVisible()
    await expect(links.getByRole('heading', { name: '场景中的拍 1' })).toBeVisible()
    await nodes.getByText('新增拍', { exact: true }).click()
    const summary = nodes.getByLabel('修改摘要', { exact: true })
    await expect(summary).toHaveValue('**清点货物**时发现异常。')
    const diff = nodes.locator('.summary-diff').filter({ has: seed.getByLabel('修改摘要', { exact: true }) })
    await diff.getByText('Markdown 预览', { exact: true }).click()
    await expect(diff.locator('.result-markdown strong')).toHaveText('清点货物')
    await summary.fill('清点时发现一箱货物被调包。')
    await seed.getByRole('button', { name: '保存位置…' }).click()
    await seed.getByRole('button', { name: '确认开场并创建故事库' }).click()
    await expect(seed.getByText('故事库已创建')).toBeVisible()
    const rows = async (table: string) => (await sm.request<{ rows: Array<Record<string, unknown>> }>(
      'plugin:story', 'story.rows', { path: db, table, limit: 100 },
    )).rows
    expect(await rows('T1_2_entity')).toHaveLength(83)
    expect(await rows('T1_7_relation')).toMatchObject([{ from_entity_id: 1, to_entity_id: 2 }])
    expect(await rows('T2_9_relation_beat')).toMatchObject([{ relation_id: 1, beat_id: 1 }])
    expect(await rows('T3_3_scene_beat')).toMatchObject([{ scene_id: 1, beat_id: 1 }])
    expect(await rows('T2_1_beat')).toMatchObject([{ summary: '清点时发现一箱货物被调包。' }])
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    await frame.getByRole('button', { name: '创作助手', exact: true }).click()
    await chooseStoryTask(frame, '连续性校验')
    await frame.getByRole('button', { name: '提交任务', exact: true }).click()
    await expect(frame.getByText('时间未交代')).toBeVisible()
    await frame.getByRole('button', { name: '采用建议生成变更' }).click()
    const prompt = frame.getByRole('textbox', { name: '创作提示' })
    await expect(prompt).toContainText('明确何时取信')
    await frame.getByText('上下文控制', { exact: true }).click()
    const position = frame.getByLabel('叙事位置')
    await expect(position).toHaveValue('')
    await position.selectOption('end')
    await position.selectOption('')
    await expect(frame.locator('.memory-entry summary strong').filter({ hasText: '林遥' })).toBeVisible()
    await prompt.fill('删除第一拍和相关关联')
    await frame.getByRole('button', { name: '发送', exact: true }).click()
    await expect(frame.getByRole('heading', { name: '核对 1 项变更' })).toBeVisible()
    await expect(frame.getByText('级联删除 1 行', { exact: false }).first()).toBeVisible()
    await frame.getByRole('button', { name: '确认并写入' }).click()
    await expect(frame.getByText('已写入 1 项变更')).toBeVisible()
    const data = await sm.request<{ rows: Array<{ title: string }> }>('plugin:story', 'story.rows', { path: db, table: 'T0_1_meta' })
    expect(data.rows[0]?.title).toBe('改稿后的码头故事')
  } finally {
    await sm.dispose()
    model.close()
  }
})

test('文字批注可在列表和图谱中查看，并可供创作助手引用后仅回答', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-annotations-'))
  const db = path.join(userDataDir, '批注故事.db')
  execFileSync(python, ['-c', `
import sys
from storydb.db.database import open_db
from storydb.serve.runners import run_init_story
run_init_story({"args": {"db_path": sys.argv[1], "title": "批注故事"}})
with open_db(sys.argv[1]) as db, db.transaction():
    db.execute("INSERT INTO T2_1_beat(id, ordinal, title, summary) VALUES (1,1,'空公交车','窗外的江面上满是迷雾。')")
`, db])
  let modelInput = ''
  const model = await fakeModel((_system, input) => {
    modelInput = input
    return { reply: '**迷雾**呼应少年失去方向的处境。' }
  })
  const sm = await StoryMakerApp.launch({ userDataDir, env })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    const graph = await sm.request<{ groupId: string; windowId: string }>('plugin:story', 'story.openGraph', { path: db })
    const detail = await sm.request<{ groupId: string }>('plugin:story', 'story.openDetail', { path: db, type: 'beat', id: 1 })
    const frame = sm.frame(detail.groupId)
    const summary = frame.getByRole('textbox', { name: '摘要', exact: true })
    await expect(summary).toHaveText('窗外的江面上满是迷雾。')
    await summary.evaluate((editor) => {
      editor.focus()
      const paragraph = editor.querySelector('p')!
      const text = paragraph.firstChild!
      const end = text.textContent!.length
      const range = document.createRange()
      range.setStart(text, end - 3)
      range.setEnd(text, end)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    await summary.dispatchEvent('contextmenu', { bubbles: true, button: 2, clientX: 400, clientY: 320 })
    await frame.getByRole('menuitem', { name: '批注所选文字' }).click()
    await frame.getByRole('textbox', { name: '批注内容' }).fill('迷雾对应少年的困惑')
    await frame.getByRole('button', { name: '保存批注' }).click()
    const saveNote = async (body: string) => {
      await frame.getByRole('textbox', { name: '批注内容' }).fill(body)
      await frame.getByRole('button', { name: '保存批注' }).click()
      await expect(frame.getByRole('dialog')).toHaveCount(0)
    }
    await frame.locator('.detail-top h1').click({ button: 'right' })
    await frame.getByRole('menuitem', { name: '批注整个节点' }).click()
    await saveNote('需要复核这一拍')
    await frame.locator('[data-field="title"] .annotation-field-label').click({ button: 'right' })
    await frame.getByRole('menuitem', { name: '批注栏目' }).click()
    await saveNote('标题保留公交车')
    await expect(frame.getByLabel('当前页面有 3 条批注')).toBeVisible()
    await expect(frame.locator('.annotation-highlight')).toHaveCount(0)
    await frame.getByRole('button', { name: '展示批注' }).click()
    await expect(frame.locator('.annotation-highlight')).toHaveText('迷雾。')
    const graphFrame = sm.frame(graph.groupId)
    await sm.command(`window.focus-tab:${graph.windowId}`)
    await graphFrame.getByRole('button', { name: '拍', exact: true }).click()
    await expect(graphFrame.getByLabel('当前页面有 3 条批注')).toBeVisible()
    await expect(graphFrame.locator('.story-table .annotation-body')).toHaveCount(0)
    await graphFrame.getByRole('button', { name: '展示批注' }).click()
    await expect(graphFrame.locator('.story-table .annotation-body')).toHaveCount(3)
    await graphFrame.getByRole('button', { name: '批注', exact: true }).click()
    const notes = graphFrame.locator('.annotation-library-row')
    await notes.filter({ hasText: '标题保留公交车' }).getByRole('button', { name: '空公交车' }).click()
    await expect(frame.getByRole('heading', { name: '空公交车' })).toBeVisible()
    await sm.command(`window.focus-tab:${graph.windowId}`)
    const search = graphFrame.getByRole('searchbox', { name: '搜索批注' })
    await search.fill('需要复核')
    await notes.locator('.annotation-body').dblclick()
    await expect(graphFrame.getByRole('dialog', { name: '修改批注' })).toBeVisible()
    await saveNote('需要复核节奏')
    await notes.click({ button: 'right' })
    await graphFrame.getByRole('menuitem', { name: '删除批注' }).click()
    await expect(notes).toHaveCount(0)
    await search.fill('困惑')
    await notes.click({ button: 'right' })
    await graphFrame.getByRole('menuitem', { name: '在全图中查看' }).click()
    const foundNote = graphFrame.locator('.graph-annotation-node').filter({ hasText: '迷雾对应少年的困惑' })
    await expect(foundNote).toBeVisible()
    const noteId = await foundNote.getAttribute('data-annotation-id')
    const noteNode = graphFrame.locator(`.graph-annotation-node[data-annotation-id="${noteId}"]`)
    await noteNode.getByRole('button', { name: '折叠批注内容' }).click()
    await expect(noteNode.locator('.graph-annotation-content')).toHaveCount(0)
    await noteNode.getByRole('button', { name: '展开批注内容' }).click()
    await graphFrame.getByRole('complementary', { name: '图谱筛选' }).getByRole('button', { name: /批注/ }).click()
    await graphFrame.getByRole('textbox', { name: '搜索节点' }).fill('迷雾对应')
    await expect(graphFrame.locator('.graph-annotation-node')).toHaveCount(1)
    await expect(noteNode).toContainText('迷雾对应少年的困惑')
    await graphFrame.locator('.story-sidebar').getByRole('button', { name: '创作助手' }).click()
    const prompt = graphFrame.getByRole('textbox', { name: '创作提示' })
    await prompt.fill('如何用环境呼应失忆？ /困惑')
    await graphFrame.getByRole('group', { name: '引用故事节点或批注' }).getByRole('button', { name: '迷雾对应少年的困惑 批注' }).click()
    await graphFrame.getByLabel('输出方式').selectOption('reply')
    await graphFrame.getByRole('button', { name: '发送问题' }).click()
    const reply = graphFrame.getByLabel('助手回答')
    await expect(reply).toHaveText('迷雾呼应少年失去方向的处境。')
    await expect(reply.locator('strong')).toHaveText('迷雾')
    const request = JSON.parse(modelInput)
    expect(request['用户要求']).toBe('如何用环境呼应失忆？')
    expect(request['引用的作者批注']).toEqual([
      expect.objectContaining({ body: '迷雾对应少年的困惑', quote: '迷雾。' }),
    ])
    await expect(graphFrame.getByRole('button', { name: '确认并写入' })).toHaveCount(0)
  } finally {
    await sm.dispose()
    model.close()
  }
})
