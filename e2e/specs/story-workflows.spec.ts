import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { repoRoot, StoryMakerApp } from '../support/driver'

const storydb = path.resolve(repoRoot, '../storyDB')
const python = process.env.STORYMAKER_TEST_STORY_PYTHON || path.join(storydb, '.venv/bin/python')
const env = { STORYMAKER_STORY_PYTHON: python, STORYMAKER_STORY_SKIP_IMPORT: '1' }

async function fakeModel(reply: (system: string) => unknown | Promise<unknown>) {
  const server = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const input = JSON.parse(Buffer.concat(chunks).toString())
      const result = await reply(input.messages[0].content)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] }))
    } catch {
      response.writeHead(400).end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${endpoint.port}/v1`, close: () => server.close() }
}

test('从拍列表生成，拖入文本技能，确认写入，再从列表删除拍', async () => {
  test.skip(!fs.existsSync(python), '缺少 storyDB Python')
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-generate-'))
  const db = path.join(userDataDir, '故事.db')
  const skill = path.join(userDataDir, '编剧技能.txt')
  fs.writeFileSync(skill, '写一个动作明确的拍。')
  execFileSync(python, ['-c', 'import sys; from storydb.serve.runners import run_init_story; run_init_story({"args": {"db_path": sys.argv[1], "title": "测试"}})', db])
  const model = await fakeModel(() => ({ operations: [
    { op: 'insert', table: 'T2_1_beat', ref: 'beat', values: { title: '在车站等人', emotion: -2, tension: 7 }, reason: '补充等待情节' },
    { op: 'insert', table: 'T1_2_entity', ref: 'actor', values: { name: '姜黎', kind: 'character' }, reason: '记录出场人物' },
    { op: 'insert', table: 'T2_2_beat_entity', values: { beat_id: { ref: 'beat' }, entity_id: { ref: 'actor' } }, reason: '写入出场关联' },
  ] }))
  const sm = await StoryMakerApp.launch({ userDataDir, env: { ...env, STORYMAKER_TEST_CONFIRM: '0,1' } })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: db })
    const frame = sm.frame(groupId)
    const beats = frame.getByRole('button', { name: '拍', exact: true })
    await beats.click()
    await frame.getByRole('button', { name: '由提示词生成' }).click()
    await frame.getByLabel('创作提示').fill('让姜黎在车站等人。')
    await frame.getByRole('region', { name: '提示词生成' }).getByText('提示技能', { exact: true }).click()
    const picker = frame.getByRole('button', { name: '选择技能文件…' })
    const box = (await picker.boundingBox())!
    await sm.simulateExternalDrop([skill], box.x + box.width / 2, box.y + box.height / 2)
    await expect(frame.getByText('编剧技能.txt', { exact: false }).first()).toBeVisible()
    await frame.getByRole('button', { name: '生成变更预览' }).click()
    await expect(frame.getByRole('heading', { name: '核对 3 项变更' })).toBeVisible({ timeout: 25_000 })
    await frame.getByRole('button', { name: '确认并写入' }).click()
    const summary = async () => (await sm.request<{ counts: { beats: number } }>('plugin:story', 'story.stats', { path: db })).counts.beats
    expect(await summary()).toBe(0)
    await frame.getByRole('button', { name: '确认并写入' }).click()
    await expect(frame.getByRole('region', { name: '提示词生成' }).getByRole('status')).toHaveText('已写入 3 项变更')
    await beats.click()
    await expect(frame.getByRole('img', { name: /情绪随列表/ })).toBeVisible()
    const row = frame.getByRole('row', { name: /在车站等人/ })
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
print(json.dumps(data))
`, source], { cwd: storydb, encoding: 'utf8' }))
  let release = () => {}
  const waiting = new Promise<void>((resolve) => { release = resolve })
  const model = await fakeModel(async () => { await waiting; return fixture })
  const sm = await StoryMakerApp.launch({ userDataDir, env: {
    ...env, STORYMAKER_TEST_OPEN_FILE: source, STORYMAKER_TEST_SAVE_FILE: output,
  } })
  try {
    await sm.request('plugin:story', 'story.settings.set', { llm: { model: 'model', baseUrl: model.baseUrl, key: 'test-key' } })
    const folder = await sm.createWindow({ typeId: 'folder', geometry: { x: 20, y: 100, width: 360, height: 470 } })
    await sm.command('story.newProject')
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
    await expect(frame.getByLabel('创作要求')).toHaveValue('改成码头故事')
    await expect(frame.getByRole('progressbar', { name: '创建故事库进度' })).toBeVisible()
    release()
    await expect(frame.getByRole('status')).toHaveText('故事库已创建', { timeout: 25_000 })
    await expect(frame.getByRole('region', { name: '输出文件' })).toContainText(output)
    expect(fs.existsSync(output)).toBe(true)
  } finally {
    release()
    await sm.dispose()
    model.close()
  }
})

test('设置聚合插件页面并保存主题，开发者工具以独立窗口打开', async () => {
  const sm = await StoryMakerApp.launch()
  try {
    await sm.command('app.settings')
    const [settings] = await sm.windows({ typeId: 'settings' })
    expect(settings.tabs.map((tab) => tab.typeId)).toEqual(['settings', 'story-settings', 'tasks-settings'])
    const frame = sm.frame(settings.id)
    const dark = frame.getByRole('radio', { name: '暗色' })
    await dark.click()
    await expect(dark).toBeChecked()
    await expect.poll(() => sm.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark')
    await expect(frame.locator('html')).toHaveCSS('color-scheme', 'dark')
    expect(JSON.parse(fs.readFileSync(path.join(sm.userDataDir, 'theme.json'), 'utf8'))).toBe('dark')
    const prior = settings.geometry
    await sm.app.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('app.devTools')!.click(undefined, BrowserWindow.getAllWindows()[0]!, {} as Electron.Event)
    })
    await expect.poll(() => sm.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.webContents.isDevToolsOpened()))).toBe(true)
    expect((await sm.windows({ typeId: 'settings' }))[0].geometry).toEqual(prior)
  } finally { await sm.dispose() }
})
