import { expect, test } from '../support/fixtures'

test('任务管理是单例窗口，无 provider 时显示空态', async ({ sm }) => {
  await sm.command('tasks.open')
  await expect.poll(async () => (await sm.windows({ typeId: 'tasks' })).length).toBe(1)
  const [group] = await sm.windows({ typeId: 'tasks' })
  await sm.waitForReady(group!.id)
  const frame = sm.frame(group!.id)
  await expect(frame.locator('.tasks-head h1')).toHaveText('任务管理')
  await expect(frame.locator('.task-list .empty')).toContainText('还没有任务')

  await sm.command('tasks.open')
  await expect.poll(async () => (await sm.windows({ typeId: 'tasks' })).length).toBe(1)
})
