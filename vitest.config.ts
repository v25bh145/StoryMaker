import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const resolveFromRoot = (relative: string): string =>
  fileURLToPath(new URL(relative, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@storymaker/manifest': resolveFromRoot('./packages/manifest/src/index.ts'),
      '@storymaker/framework': resolveFromRoot('./packages/framework/src/index.ts'),
      '@storymaker/plugin-sdk': resolveFromRoot('./packages/plugin-sdk/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'packages/**/test/**/*.test.ts',
      'apps/**/test/**/*.test.ts',
      'plugins/**/test/**/*.test.ts',
      'scripts/test/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
})
