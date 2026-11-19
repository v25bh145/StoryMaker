import { defineConfig } from '@playwright/test'

/**
 * storyMaker 的端到端配置。
 *
 * - 每个用例都拉起一个真实的 Electron 实例（`apps/shell/dist`，所以跑之前先 `pnpm build`），
 *   各自用独立的临时 userData，串行执行。
 * - spec 只放在 `e2e/specs`（`*.spec.ts`），vitest 只收 `*.test.ts`，两者不重叠。
 * - 不用 `webServer`：被测进程由 fixture 自己启动和关闭。
 */
export default defineConfig({
  testDir: './e2e/specs',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list']],
})
