import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

export default defineConfig({
  root: path.join(here, 'src', 'renderer'),
  base: './',
  resolve: {
    alias: {
      '@storymaker/manifest': path.join(repoRoot, 'packages/manifest/src/index.ts'),
      '@storymaker/framework': path.join(repoRoot, 'packages/framework/src/index.ts'),
      '@storymaker/plugin-sdk': path.join(repoRoot, 'packages/plugin-sdk/src/index.ts'),
    },
  },
  build: {
    outDir: path.join(here, 'dist', 'renderer'),
    emptyOutDir: true,
    target: 'chrome120',
    sourcemap: false,
  },
  server: {
    port: 5199,
  },
})
