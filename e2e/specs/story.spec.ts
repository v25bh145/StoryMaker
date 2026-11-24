import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const hasPython = fs.existsSync(PYTHON)
const V23 = '/Users/v25bh145/Documents/storyDB/example/ai短剧-示例/重生归来：嫁给煞神做靠山 1.db'
const V20 = '/Users/v25bh145/Documents/storyDB/example/秒速五厘米/秒速五厘米.db'

function copyDb(source: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-db-'))
  const file = path.join(dir, path.basename(source))
  fs.copyFileSync(source, file)
  return { dir, file }
}

/** SQLite 头 offset 60 是 user_version（大端 4 字节），不用装 sqlite 驱动。 */
function userVersion(file: string): number {
  const buffer = Buffer.alloc(4)
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, buffer, 0, 4, 60)
  } finally {
    fs.closeSync(fd)
  }
  return buffer.readUInt32BE(0)
}

test.describe('story 故事窗口', () => {
  test('打开 v23 库：概览有数字、人物有行、点行出详情', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db.file,
      },
    })
    try {
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      expect(group).toBeTruthy()
      const frame = sm.frame(group.id)

      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
      await frame.locator('.rail-item').first().click()

      // 概览：entities 是 52 级别（示例库实测 52）。
      const entitiesStat = frame.locator('.stat', { hasText: '实体' }).first()
      await expect(entitiesStat.locator('.stat-value')).toHaveText(/^\d+$/, { timeout: 20_000 })
      const entities = Number(await entitiesStat.locator('.stat-value').innerText())
      expect(entities).toBeGreaterThanOrEqual(40)

      // 人物页：有行，点一行右栏出详情。
      await frame.locator('.tab', { hasText: '人物' }).click()
      const rows = frame.locator('.pane:not([hidden]) .row')
      await expect(rows.first()).toBeVisible({ timeout: 20_000 })
      const name = (await rows.first().locator('.row-main').innerText()).trim()
      expect(name.length).toBeGreaterThan(0)
      await rows.first().click()
      await expect(frame.locator('.detail-pane .detail h2')).toHaveText(name, { timeout: 20_000 })

      // 切标签再切回来：选中项还在（面板不卸载，滚动位置也一起留着）。
      await frame.locator('.tab', { hasText: '拍' }).click()
      await frame.locator('.tab', { hasText: '人物' }).click()
      await expect(frame.locator('.pane:not([hidden]) .row.active')).toContainText(name)
    } finally {
      await sm.dispose()
      fs.rmSync(db.dir, { recursive: true, force: true })
    }
  })

  test('打开 v20 库：出现版本提示条，不点升级就不写库', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V20)
    expect(userVersion(db.file)).toBe(20)
    const before = fs.statSync(db.file)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db.file,
      },
    })
    try {
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(group.id)

      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
      await frame.locator('.rail-item').first().click()

      const banner = frame.locator('.banner').first()
      await expect(banner).toContainText('v20', { timeout: 20_000 })
      await expect(banner.locator('button', { hasText: '升级到 v23' })).toBeVisible()

      // 只是打开不该写库：user_version 还是 20，mtime/size 都没变。
      expect(userVersion(db.file)).toBe(20)
      const after = fs.statSync(db.file)
      expect(after.size).toBe(before.size)
      expect(after.mtimeMs).toBe(before.mtimeMs)
    } finally {
      await sm.dispose()
      fs.rmSync(db.dir, { recursive: true, force: true })
    }
  })
})

test.describe('story 故事窗口（恢复与分页）', () => {
  test('重启应用：项目与标签恢复，窗口状态只存三个键', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db.file,
      },
    })
    try {
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(group.id)
      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
      await frame.locator('.rail-item').first().click()
      await frame.locator('.tab', { hasText: '人物' }).click()
      const rows = frame.locator('.pane:not([hidden]) .row')
      await expect(rows.first()).toBeVisible({ timeout: 20_000 })
      const name = (await rows.first().locator('.row-main').innerText()).trim()
      await rows.first().click()

      await sm.saveNow()
      const workspace = sm.readWorkspace()
      const storyTab = workspace?.groups
        .flatMap((group) => group.tabs)
        .find((candidate) => candidate.typeId === 'story')
      expect(storyTab).toBeTruthy()
      const state = storyTab?.sessionState as { projectId?: string; tab?: string; selectedId?: number }
      expect(state.projectId).toBe(db.file)
      expect(state.tab).toBe('entities')
      expect(typeof state.selectedId).toBe('number')
      // sessionState 上限 256KiB：只许三个键。
      expect(JSON.stringify(state).length).toBeLessThan(256 * 1024)
      expect(Object.keys(state).sort()).toEqual(['projectId', 'selectedId', 'tab'])

      // 关窗会连同会话状态一起丢掉（那正是「关掉」的语义）；要测恢复得整应用重启。
      await sm.dispose()

      const again = await StoryMakerApp.launch({
        userDataDir,
        env: {
          STORYMAKER_STORY_PYTHON: PYTHON,
          STORYMAKER_STORY_SKIP_IMPORT: '1',
          STORYMAKER_TEST_STORY_DB: db.file,
        },
      })
      try {
        const reopened = (await again.windows({ typeId: 'story' }))[0]
        expect(reopened).toBeTruthy()
        const frame2 = again.frame(reopened.id)
        await expect(frame2.locator('.rail-item.active')).toContainText(path.basename(db.file, '.db'), {
          timeout: 30_000,
        })
        await expect(frame2.locator('.tab.active')).toHaveText('人物')
        await expect(frame2.locator('.pane:not([hidden]) .row.active')).toContainText(name, { timeout: 20_000 })
      } finally {
        await again.dispose()
      }
    } finally {
      await sm.dispose()
      fs.rmSync(db.dir, { recursive: true, force: true })
    }
  })

  test('翻页：一次 100 行，加载更多不重复不丢行', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V20)
    execFileSync(
      PYTHON,
      [
        '-c',
        [
          'import sqlite3, sys',
          'conn = sqlite3.connect(sys.argv[1])',
          "for index in range(20):",
          "    conn.execute(\"INSERT INTO T1_2_entity (kind, name, description, importance) VALUES ('other', ?, 'e2e', 1)\", (f'分页测试 {index}',))",
          'conn.commit()',
        ].join('\n'),
        db.file,
      ],
      { stdio: 'pipe' },
    )
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db.file,
      },
    })
    try {
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(group.id)
      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
      await frame.locator('.rail-item').first().click()
      await frame.locator('.tab', { hasText: '人物' }).click()

      const rows = frame.locator('.pane:not([hidden]) .row')
      await expect(rows.first()).toBeVisible({ timeout: 20_000 })
      expect(await rows.count()).toBe(100)

      await frame.locator('.pane:not([hidden]) button', { hasText: '加载更多' }).click()
      await expect(rows).toHaveCount(120, { timeout: 20_000 })

      const names = await rows.locator('.row-main').allInnerTexts()
      expect(new Set(names).size).toBe(120)
    } finally {
      await sm.dispose()
      fs.rmSync(db.dir, { recursive: true, force: true })
    }
  })
})
