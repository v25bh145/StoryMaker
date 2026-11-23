import fs from 'node:fs'
import path from 'node:path'
import {
  expect,
  folderWorkspace,
  StoryMakerApp,
  test,
  type SeedFolderOptions,
  type WindowGroupInfo,
} from '../support/fixtures'

const fixture = path.join(process.cwd(), 'plugins/agent/test/fixtures/fake-acp-server.js')

interface AgentState {
  state: { folders: Array<{ path: string; name: string }> }
}

/** 工作区登记的文件夹（路径按树里给的原始写法，插件不做归一）。 */
async function readAgentState(app: StoryMakerApp): Promise<AgentState> {
  return app.request<AgentState>('plugin:agent', 'agent.state.get')
}

interface Fixture {
  root: string
  app: StoryMakerApp
}

/** 起一个只开着一个文件夹窗口的实例；`env` 用来预置确认框的选择。 */
async function launch(
  tmpDir: string,
  options: SeedFolderOptions,
  env: Record<string, string> = {},
): Promise<Fixture> {
  const workspace = folderWorkspace(options)
  const app = await StoryMakerApp.launch({
    env,
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
  })
  await app.waitForReady('g1')
  return { root: options.roots[0]!, app }
}

/** 源目录里一个文件 + 一个用来接东西的文件夹。 */
function plainTree(tmpDir: string): { root: string; inbox: string; file: string } {
  const root = path.join(tmpDir, 'root')
  const inbox = path.join(root, 'inbox')
  fs.mkdirSync(inbox, { recursive: true })
  const file = path.join(root, 'a.md')
  fs.writeFileSync(file, '# a\n')
  return { root, inbox, file }
}

async function windowById(app: StoryMakerApp, id: string): Promise<WindowGroupInfo> {
  const group = await app.windowById(id)
  if (!group) throw new Error(`找不到组 ${id}`)
  return group
}

async function groupOf(app: StoryMakerApp, predicate: (group: WindowGroupInfo) => boolean): Promise<WindowGroupInfo> {
  const groups = await app.windows()
  const found = groups.find(predicate)
  if (!found) throw new Error('找不到目标组')
  return found
}

test.describe('文件拖拽', () => {
  test('E1 同窗口移动：确认后文件落到目标文件夹', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', file, point.x, point.y)

      await expect.poll(() => fs.existsSync(path.join(inbox, 'a.md'))).toBe(true)
      expect(fs.existsSync(file)).toBe(false)
      // 树自己刷新：目标文件夹里能点到它。
      await app.frame('g1').locator(`.tree-row[data-path="${path.join(inbox, 'a.md')}"]`).waitFor()
    } finally {
      await app.dispose()
    }
  })

  test('E2 取消确认框：文件原地不动', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', file, point.x, point.y)
      await app.page.waitForTimeout(600)

      expect(fs.existsSync(file)).toBe(true)
      expect(fs.existsSync(path.join(inbox, 'a.md'))).toBe(false)
    } finally {
      await app.dispose()
    }
  })

  test('E4 no-op：目标就是现在的父目录时不弹确认', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      // 全是「取消」：真弹了框就会取消，文件应该还在原处且不被搬走。
      { STORYMAKER_TEST_CONFIRM: '' },
    )
    try {
      const point = await app.rowCenter('g1', root)
      await app.dragFileTo('g1', file, point.x, point.y)
      await app.page.waitForTimeout(600)
      expect(fs.existsSync(file)).toBe(true)
      expect(fs.existsSync(path.join(inbox, 'a.md'))).toBe(false)
    } finally {
      await app.dispose()
    }
  })

  test('E5 子树内：文件夹拖进自己里面被拒绝', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    fs.mkdirSync(path.join(inbox, 'sub'), { recursive: true })
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true, [inbox]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const point = await app.rowCenter('g1', path.join(inbox, 'sub'))
      await app.beginFileDrag('g1', inbox)
      await app.moveDragTo(point.x, point.y)
      const drag = (await app.dragState()) as { drop?: { accept?: boolean } } | null
      expect(drag?.drop?.accept).toBe(false)
      await app.dropDrag()
      await app.page.waitForTimeout(400)
      expect(fs.existsSync(inbox)).toBe(true)
      expect(fs.existsSync(path.join(inbox, 'sub'))).toBe(true)
      expect(fs.existsSync(file)).toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test('E8 拖到别的组标题栏：在那个组里打开', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const other = path.join(root, 'b.md')
    fs.writeFileSync(other, '# b\n')
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const editor = await app.openEditor(other)
      const point = await app.titlebarPoint(editor.id)
      await app.dragFileTo('g1', file, point.x, point.y)

      await expect
        .poll(async () => (await app.windowById(editor.id))!.tabs.map((tab) => tab.title))
        .toContain('a.md')
      // 磁盘不动。
      expect(fs.existsSync(file)).toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test('E9 去重命中：已经开着就只激活它', async ({ tmpDir }) => {
    const { root } = plainTree(tmpDir)
    const file = path.join(root, 'notes.txt')
    fs.writeFileSync(file, 'notes\n')
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const editor = await app.openEditor(file)
      const before = await app.windowById(editor.id)
      expect(before!.tabs).toHaveLength(1)
      const point = await app.titlebarPoint(editor.id)
      await app.dragFileTo('g1', file, point.x, point.y)
      await app.page.waitForTimeout(500)

      const after = await app.windowById(editor.id)
      expect(after!.tabs).toHaveLength(1)
      expect(after!.activeTabId).toBe(before!.tabs[0]!.id)
    } finally {
      await app.dispose()
    }
  })

  test('E10 拖到桌面背景：在松手处新建组并打开', async ({ tmpDir }) => {
    const { root } = plainTree(tmpDir)
    // 用编辑器窗口（窄一些）：markdown 窗口 900 宽，落在右下角会被桌面边界推回来。
    const file = path.join(root, 'notes.txt')
    fs.writeFileSync(file, 'notes\n')
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const desktop = await app.desktop()
      const x = Math.round(desktop.width / 2) + 80
      const y = 120
      await app.dragFileTo('g1', file, x, y)

      await expect.poll(async () => (await app.windows()).length).toBe(2)
      const opened = await groupOf(app, (group) =>
        group.tabs.some((tab) => (tab.dedupeKey ?? '').endsWith('/notes.txt')),
      )
      // 落点会被桌面边界推回来（clamp），推到哪儿是确定的。
      const expectedX = Math.min(x, desktop.width - opened.geometry.width)
      const expectedY = Math.min(y, desktop.height - opened.geometry.height)
      expect(Math.abs(opened.geometry.x - expectedX)).toBeLessThanOrEqual(2)
      expect(Math.abs(opened.geometry.y - expectedY)).toBeLessThanOrEqual(2)
    } finally {
      await app.dispose()
    }
  })

  test('E11 文件夹拖到标题栏：拒绝，不新建标签', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const editor = await app.openEditor(path.join(root, 'a.md'))
      const before = await app.windowById(editor.id)
      const point = await app.titlebarPoint(editor.id)
      await app.dragFileTo('g1', inbox, point.x, point.y)
      await app.page.waitForTimeout(500)

      const after = await app.windowById(editor.id)
      expect(after!.tabs.map((tab) => tab.id)).toEqual(before!.tabs.map((tab) => tab.id))
      expect((await app.windows()).length).toBe(2)
    } finally {
      await app.dispose()
    }
  })

  test('E21 阈值：移动 2px 松手还是点击选中', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const row = app.frame('g1').locator(`.tree-row[data-path="${inbox}"]`)
      const box = (await row.boundingBox())!
      await app.page.mouse.move(box.x + 40, box.y + box.height / 2)
      await app.page.mouse.down()
      await app.page.mouse.move(box.x + 42, box.y + box.height / 2)
      await app.page.mouse.up()

      expect(await app.dragGhost()).toBeNull()
      expect(await app.dragState()).toBeNull()
      await expect(row).toHaveClass(/selected/)
    } finally {
      await app.dispose()
    }
  })

  test('E3 空白落点：上方最近一行是文件夹就放进它', async ({ tmpDir }) => {
    const first = path.join(tmpDir, 'first')
    const second = path.join(tmpDir, 'second')
    fs.mkdirSync(path.join(first, 'inbox'), { recursive: true })
    fs.mkdirSync(second, { recursive: true })
    const file = path.join(first, 'a.md')
    fs.writeFileSync(file, '# a\n')
    const { app } = await launch(
      tmpDir,
      // 第二个根不展开：树里最后一行就是它的根行（文件夹），空白落在它下面。
      { roots: [first, second], expanded: { [first]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const point = await app.treeEmptyPoint('g1')
      await app.beginFileDrag('g1', file)
      await app.moveDragTo(point.x, point.y)
      await expect.poll(async () => (await app.dragState())?.drop).toMatchObject({
        kind: 'entries',
        targetPath: second,
      })
      await app.dropDrag()
      await expect.poll(() => fs.existsSync(path.join(second, 'a.md'))).toBe(true)
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      await app.dispose()
    }
  })

  test('E3b 空白落点：上方最近一行是文件就取它的父目录', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const point = await app.treeEmptyPoint('g1')
      await app.beginFileDrag('g1', file)
      await app.moveDragTo(point.x, point.y)
      await expect.poll(async () => (await app.dragState())?.drop).toMatchObject({
        kind: 'entries',
        targetPath: root,
      })
      await app.cancelDrag()
      expect(fs.existsSync(file)).toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test('E6 撞名：确认替换后目标进废纸篓、源落到目标名下', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'root')
    const inbox = path.join(root, 'inbox')
    const trash = path.join(tmpDir, 'trash')
    fs.mkdirSync(inbox, { recursive: true })
    fs.mkdirSync(trash, { recursive: true })
    const source = path.join(root, 'a.md')
    const target = path.join(inbox, 'a.md')
    fs.writeFileSync(source, '# source\n')
    fs.writeFileSync(target, '# target\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true, [inbox]: true } },
      // 第一问「移动」→ 移动，第二问「替换」→ 替换。
      { STORYMAKER_TEST_CONFIRM: '2,1', STORYMAKER_TEST_TRASH: trash },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', source, point.x, point.y)
      await expect.poll(() => fs.readFileSync(target, 'utf8')).toBe('# source\n')
      expect(fs.existsSync(source)).toBe(false)
      // 被换掉的那份不是删掉，是进了废纸篓：还能找回来。
      await expect
        .poll(() =>
          fs.readdirSync(trash).some((name) => fs.readFileSync(path.join(trash, name), 'utf8') === '# target\n'),
        )
        .toBe(true)
    } finally {
      await app.dispose()
    }
  })

  test('E7 撞名后取消替换：两边都不动', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'root')
    const inbox = path.join(root, 'inbox')
    fs.mkdirSync(inbox, { recursive: true })
    const source = path.join(root, 'a.md')
    const target = path.join(inbox, 'a.md')
    fs.writeFileSync(source, '# source\n')
    fs.writeFileSync(target, '# target\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true, [inbox]: true } },
      { STORYMAKER_TEST_CONFIRM: '2,0' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', source, point.x, point.y)
      await app.page.waitForTimeout(600)
      expect(fs.readFileSync(source, 'utf8')).toBe('# source\n')
      expect(fs.readFileSync(target, 'utf8')).toBe('# target\n')
    } finally {
      await app.dispose()
    }
  })

  test('E12 拖文件夹到 agent 工作区：加入工作区，再拖一次不重复', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`, STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      await app.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      const workspace = await app.createWindow({
        typeId: 'agent-workspace',
        geometry: { x: 760, y: 40, width: 420, height: 600 },
      })
      await app.waitForReady(workspace.id)
      const target = { x: 760 + 210, y: 40 + 300 }
      const source = await app.rowCenter('g1', inbox)
      await app.beginFileDrag('g1', inbox)
      await app.moveDragTo(target.x, target.y)
      await expect.poll(async () => (await app.dragState())?.drop?.kind).toBe('agent-workspace')
      await app.dropDrag()
      const folderPath = inbox
      await expect
        .poll(async () => {
          const snapshot = await readAgentState(app)
          return snapshot.state.folders.map((folder) => folder.path)
        })
        .toContain(folderPath)

      // 再拖一次：同一个文件夹不会在树里出现第二遍。
      await app.beginFileDrag('g1', inbox)
      await app.moveDragTo(target.x, target.y)
      await app.dropDrag()
      await app.page.waitForTimeout(400)
      const again = await readAgentState(app)
      expect(again.state.folders.filter((folder) => folder.path === folderPath)).toHaveLength(1)
      expect(source.x).toBeGreaterThan(0)
    } finally {
      await app.dispose()
    }
  })

  test('E13 拖文件到 agent 对话：进附件区并随消息发出', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`, STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      await app.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await app.request('plugin:agent', 'agent.folders.add', { paths: [root] })
      await app.request('plugin:agent', 'agent.draft.start', { folderPath: root })
      const conversation = await app.createWindow({
        typeId: 'agent-conversation',
        geometry: { x: 480, y: 20, width: 760, height: 700 },
      })
      await app.waitForReady(conversation.id)

      await app.beginFileDrag('g1', file)
      await app.moveDragTo(480 + 380, 20 + 300)
      await expect.poll(async () => (await app.dragState())?.drop?.kind).toBe('agent-conversation')
      await app.dropDrag()

      const chips = app.frame(conversation.id).locator('.attachment[data-attachment]')
      await expect(chips).toHaveCount(1)
      await expect(chips.first()).toContainText('a.md')

      const input = app.frame(conversation.id).locator('.composer-input')
      await input.fill('看这个')
      await input.press('Enter')
      await expect(app.frame(conversation.id).locator('.attachment')).toHaveCount(0)
      // 假 ACP 服务把 resource_link 的名字念回来，证明附件确实随 prompt 发出去了。
      await expect(app.frame(conversation.id).locator('.markdown').last()).toContainText('附件：a.md')
    } finally {
      await app.dispose()
    }
  })

  test('E14 类型不对：文件进不了工作区、文件夹不会变成附件', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`, STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      await app.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await app.request('plugin:agent', 'agent.folders.add', { paths: [root] })
      await app.request('plugin:agent', 'agent.draft.start', { folderPath: root })
      const workspace = await app.createWindow({
        typeId: 'agent-workspace',
        geometry: { x: 760, y: 40, width: 420, height: 600 },
      })
      await app.waitForReady(workspace.id)

      // 文件拖到工作区：悬停就标「不收」，松手什么都不发生。
      await app.beginFileDrag('g1', file)
      await app.moveDragTo(760 + 210, 40 + 300)
      await expect.poll(async () => (await app.dragState())?.drop).toMatchObject({
        kind: 'agent-workspace',
        accept: false,
      })
      await app.dropDrag()
      await app.page.waitForTimeout(400)
      const workspaceState = await readAgentState(app)
      expect(workspaceState.state.folders.map((folder) => folder.path)).toEqual([root])

      // 文件夹拖到对话：悬停也标「不收」，不会变成附件。
      const conversation = await app.createWindow({
        typeId: 'agent-conversation',
        geometry: { x: 480, y: 20, width: 760, height: 700 },
      })
      await app.waitForReady(conversation.id)
      await app.beginFileDrag('g1', inbox)
      await app.moveDragTo(480 + 380, 20 + 300)
      await expect.poll(async () => (await app.dragState())?.drop).toMatchObject({
        kind: 'agent-conversation',
        accept: false,
      })
      await app.dropDrag()
      await expect(app.frame(conversation.id).locator('.attachment')).toHaveCount(0)
    } finally {
      await app.dispose()
    }
  })

  test('E15 已删除的文件：标签标出来，保存时另存', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const rescued = path.join(tmpDir, 'rescued.md')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '2', STORYMAKER_TEST_SAVE_FILE: rescued },
    )
    try {
      const editor = await app.openEditor(file)
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', file, point.x, point.y)
      await expect.poll(() => fs.existsSync(path.join(inbox, 'a.md'))).toBe(true)

      const title = app.page.locator(`[data-window-id="${editor.id}"] .window-title-text`)
      await expect(title).toContainText('(已删除)')

      await app.focusWindow(editor.id)
      await app.command('editor.save')
      await expect.poll(() => fs.existsSync(rescued)).toBe(true)
      expect(fs.readFileSync(rescued, 'utf8')).toBe('# a\n')
      // 不往旧路径重建：文件留在被移去的地方。
      expect(fs.existsSync(file)).toBe(false)
      expect(fs.existsSync(path.join(inbox, 'a.md'))).toBe(true)
      await expect(title).not.toContainText('(已删除)')
    } finally {
      await app.dispose()
    }
  })

  test('E16 拖标签时有拖影跟着指针，松手后消失', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const other = path.join(root, 'b.md')
    fs.writeFileSync(other, '# b\n')
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      const first = await app.createWindow({ typeId: 'editor', params: { filePath: file } })
      await app.createWindow({ typeId: 'editor', params: { filePath: other }, groupId: first.id })
      const group = await windowById(app, first.id)
      const tab = group.tabs.at(-1)!
      await app.beginTabDrag(first.id, tab.id)
      await app.page.mouse.move(700, 600)
      const ghost = app.page.locator('.drag-ghost')
      await expect(ghost).toBeVisible()
      await expect(ghost).toContainText('b.md')
      await app.page.mouse.up()
      await expect(ghost).toHaveCount(0)
    } finally {
      await app.dispose()
    }
  })

  test('E17 拖标签悬停：停在某个标签上就切过去，移开不还原', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const other = path.join(root, 'b.md')
    const extra = path.join(root, 'c.md')
    fs.writeFileSync(other, '# b\n')
    fs.writeFileSync(extra, '# c\n')
    const { app } = await launch(tmpDir, { roots: [root], expanded: { [root]: true } })
    try {
      // 两个窗口摆开：重叠的话指针会先命中上面那个窗口，测不到悬停。
      const source = await app.createWindow({
        typeId: 'editor',
        params: { filePath: file },
        geometry: { x: 40, y: 40, width: 400, height: 460 },
      })
      await app.createWindow({
        typeId: 'editor',
        params: { filePath: other },
        geometry: { x: 40, y: 40, width: 400, height: 460 },
        groupId: source.id,
      })
      const target = await app.createWindow({
        typeId: 'markdown',
        params: { filePath: other },
        geometry: { x: 520, y: 40, width: 700, height: 600 },
      })
      await app.createWindow({
        typeId: 'markdown',
        params: { filePath: extra },
        geometry: { x: 520, y: 40, width: 700, height: 600 },
        groupId: target.id,
      })
      const group = await windowById(app, target.id)
      const hovered = group.tabs.at(-1)!
      // 先把焦点放回第一个标签（新建的标签默认就是激活的）。
      await app.page.locator(`[data-window-id="${group.id}"] .window-tab[data-tab-id="${group.tabs[0]!.id}"]`).click()
      expect((await app.activeTab(group.id))?.id).toBe(group.tabs[0]!.id)

      const sourceGroup = await windowById(app, source.id)
      const dragged = sourceGroup.tabs.at(-1)!
      await app.beginTabDrag(source.id, dragged.id)
      // 拖起来之后再量目标标签：标签条会因为「投放目标」而出现或换行。
      const box = await app.page
        .locator(`[data-window-id="${group.id}"] .window-tab[data-tab-id="${hovered.id}"]`)
        .boundingBox()
      if (!box) throw new Error('目标标签不可见')
      await app.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await expect.poll(async () => (await app.activeTab(group.id))?.id, { timeout: 4000 }).toBe(hovered.id)

      // 移开之后停在切换后的标签上：不还原。
      await app.page.mouse.move(box.x + box.width / 2, box.y + box.height + 200)
      await app.page.waitForTimeout(700)
      expect((await app.activeTab(group.id))?.id).toBe(hovered.id)
      await app.page.keyboard.press('Escape')
      await app.page.mouse.up()
    } finally {
      await app.dispose()
    }
  })

  test('E18 从 Finder 拖文件进来：默认复制，源还在', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const outside = path.join(tmpDir, 'outside.md')
    fs.writeFileSync(outside, '# outside\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '1' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.simulateExternalDrop([outside], point.x, point.y)
      await expect.poll(() => fs.existsSync(path.join(inbox, 'outside.md'))).toBe(true)
      expect(fs.existsSync(outside)).toBe(true)
      await expect(app.page.locator('.toast')).toContainText('已复制 1 项')
    } finally {
      await app.dispose()
    }
  })

  test('E19 从 Finder 拖文件进来选「移动」：源消失', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const outside = path.join(tmpDir, 'outside.md')
    fs.writeFileSync(outside, '# outside\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.simulateExternalDrop([outside], point.x, point.y)
      await expect.poll(() => fs.existsSync(path.join(inbox, 'outside.md'))).toBe(true)
      expect(fs.existsSync(outside)).toBe(false)
    } finally {
      await app.dispose()
    }
  })

  test('E20 从 Finder 复制进来撞名：确认替换，目标进废纸篓', async ({ tmpDir }) => {
    const { root, inbox } = plainTree(tmpDir)
    const outside = path.join(tmpDir, 'incoming.md')
    const trash = path.join(tmpDir, 'trash')
    fs.writeFileSync(outside, '# incoming\n')
    fs.writeFileSync(path.join(inbox, 'incoming.md'), '# existing\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '1,1', STORYMAKER_TEST_TRASH: trash },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.simulateExternalDrop([outside], point.x, point.y)
      await expect
        .poll(() => fs.readFileSync(path.join(inbox, 'incoming.md'), 'utf8'))
        .toBe('# incoming\n')
      // 复制不确认就不该覆盖，所以问过「替换」之后旧的那个要进废纸篓、还能找回来。
      expect(fs.existsSync(outside)).toBe(true)
      await expect.poll(() => fs.readdirSync(trash).length).toBe(1)
      expect(fs.readFileSync(path.join(trash, fs.readdirSync(trash)[0]!), 'utf8')).toBe('# existing\n')
    } finally {
      await app.dispose()
    }
  })
  test('E22 拖带文件的窗口进对话：拖影换成文件名，窗口回原位', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`, STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      await app.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await app.request('plugin:agent', 'agent.folders.add', { paths: [root] })
      await app.request('plugin:agent', 'agent.draft.start', { folderPath: root })
      const conversation = await app.createWindow({
        typeId: 'agent-conversation',
        geometry: { x: 620, y: 40, width: 620, height: 700 },
      })
      await app.waitForReady(conversation.id)
      const editor = await app.createWindow({
        typeId: 'editor',
        params: { filePath: file },
        dedupeKey: `file:${fs.realpathSync(file)}`,
        geometry: { x: 40, y: 40, width: 480, height: 420 },
      })
      await app.waitForReady(editor.id)
      const before = (await windowById(app, editor.id))!.geometry

      await app.beginWindowDrag(editor.id)
      await app.moveWindowDrag(620 + 300, 40 + 300)
      // 指针进了对话的内容区：这一下是在拖文件，拖影该换成文件名。
      await expect.poll(async () => (await app.dragState())?.drop?.kind).toBe('agent-conversation')
      await expect(app.page.locator('.drag-ghost-label')).toHaveText('a.md')
      await app.endWindowDrag()

      await expect(
        app.frame(conversation.id).locator('.attachment[data-attachment]'),
      ).toHaveCount(1)
      // 投文件不该顺手把窗口搬走。
      expect((await windowById(app, editor.id))!.geometry).toEqual(before)
    } finally {
      await app.dispose()
    }
  })

  test('E23 拖带文件的窗口到文件夹树：移动磁盘文件', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      const editor = await app.createWindow({
        typeId: 'editor',
        params: { filePath: file },
        dedupeKey: `file:${fs.realpathSync(file)}`,
        geometry: { x: 620, y: 40, width: 480, height: 420 },
      })
      await app.waitForReady(editor.id)
      const point = await app.rowCenter('g1', inbox)
      await app.beginWindowDrag(editor.id)
      await app.moveWindowDrag(point.x, point.y)
      await expect.poll(async () => (await app.dragState())?.drop?.kind).toBe('entries')
      await app.endWindowDrag()
      await expect.poll(() => fs.existsSync(path.join(inbox, 'a.md'))).toBe(true)
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      await app.dispose()
    }
  })

  test('E24 拖文件时选「复制」：源还在，目标多一份', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '1' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', file, point.x, point.y)
      await expect.poll(() => fs.existsSync(path.join(inbox, 'a.md'))).toBe(true)
      expect(fs.existsSync(file)).toBe(true)
      await expect(app.page.locator('.toast')).toContainText('已复制 1 项')
    } finally {
      await app.dispose()
    }
  })

  test('E25 复制撞名后取消替换：两边都不动', async ({ tmpDir }) => {
    const { root, inbox, file } = plainTree(tmpDir)
    fs.writeFileSync(path.join(inbox, 'a.md'), '# existing\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '1,0' },
    )
    try {
      const point = await app.rowCenter('g1', inbox)
      await app.dragFileTo('g1', file, point.x, point.y)
      await app.page.waitForTimeout(300)
      expect(fs.readFileSync(path.join(inbox, 'a.md'), 'utf8')).toBe('# existing\n')
      expect(fs.readFileSync(file, 'utf8')).toBe('# a\n')
    } finally {
      await app.dispose()
    }
  })

  test('E26 拖文件时悬停标签也会切过去', async ({ tmpDir }) => {
    const { root, file } = plainTree(tmpDir)
    fs.writeFileSync(path.join(root, 'b.md'), '# b\n')
    const { app } = await launch(
      tmpDir,
      { roots: [root], expanded: { [root]: true } },
      { STORYMAKER_TEST_CONFIRM: '0' },
    )
    try {
      const first = await app.createWindow({
        typeId: 'markdown',
        params: { filePath: path.join(root, 'b.md') },
        dedupeKey: `md:${fs.realpathSync(path.join(root, 'b.md'))}`,
        geometry: { x: 520, y: 40, width: 700, height: 600 },
      })
      await app.waitForReady(first.id)
      const second = await app.createWindow({
        typeId: 'markdown',
        params: { filePath: path.join(root, 'b.md') },
        dedupeKey: `md:${fs.realpathSync(path.join(root, 'b.md'))}-second`,
        geometry: { x: 520, y: 40, width: 700, height: 600 },
        groupId: first.id,
      })
      await app.waitForReady(second.id)
      const group = (await windowById(app, first.id))!
      const [tabA, tabB] = group.tabs
      await app.page
        .locator(`[data-window-id="${group.id}"] .window-tab[data-tab-id="${tabA!.id}"]`)
        .click()
      await expect.poll(async () => (await app.activeTab(group.id))?.id).toBe(tabA!.id)

      const box = await app.page
        .locator(`[data-window-id="${group.id}"] .window-tab[data-tab-id="${tabB!.id}"]`)
        .boundingBox()
      if (!box) throw new Error('看不到第二个标签')
      await app.beginFileDrag('g1', file)
      await app.moveDragTo(box.x + box.width / 2, box.y + box.height / 2)
      // 停半秒就该切过去——拖的可以是文件，不只是标签。
      await expect.poll(async () => (await app.activeTab(group.id))?.id, { timeout: 3000 }).toBe(tabB!.id)
      await app.cancelDrag()
    } finally {
      await app.dispose()
    }
  })

  test('E27 根行可以拖：拖进别的根的子目录就搬过去，拖进自己里面被拒', async ({ tmpDir }) => {
    const first = path.join(tmpDir, 'first')
    const second = path.join(tmpDir, 'second')
    fs.mkdirSync(path.join(first, 'inbox'), { recursive: true })
    fs.mkdirSync(second, { recursive: true })
    fs.writeFileSync(path.join(second, 'keep.md'), '# keep\n')
    const { app } = await launch(
      tmpDir,
      { roots: [first, second], expanded: { [first]: true } },
      { STORYMAKER_TEST_CONFIRM: '2' },
    )
    try {
      // 先试「拖进自己里面」：不该弹框、也不该动。
      const inboxPoint = await app.rowCenter('g1', path.join(first, 'inbox'))
      await app.beginFileDrag('g1', first)
      await app.moveDragTo(inboxPoint.x, inboxPoint.y)
      await expect.poll(async () => (await app.dragState())?.drop?.accept).toBe(false)
      await app.cancelDrag()
      expect(fs.existsSync(path.join(first, 'inbox', 'first'))).toBe(false)

      await app.dragFileTo('g1', second, inboxPoint.x, inboxPoint.y)
      await expect.poll(() => fs.existsSync(path.join(first, 'inbox', 'second', 'keep.md'))).toBe(true)
      expect(fs.existsSync(second)).toBe(false)
    } finally {
      await app.dispose()
    }
  })
})
