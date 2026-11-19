import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'apps/shell/dist')

await rm(path.join(outDir, 'main'), { recursive: true, force: true })
await rm(path.join(outDir, 'preload'), { recursive: true, force: true })
await mkdir(path.join(outDir, 'main'), { recursive: true })
await mkdir(path.join(outDir, 'preload'), { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['electron'],
  sourcemap: false,
  logLevel: 'info',
  absWorkingDir: root,
  tsconfig: path.join(root, 'tsconfig.json'),
}

await build({
  ...shared,
  entryPoints: [path.join(root, 'apps/shell/src/main/index.ts')],
  outfile: path.join(outDir, 'main/index.cjs'),
})

await build({
  ...shared,
  entryPoints: [path.join(root, 'apps/shell/src/preload/index.ts')],
  outfile: path.join(outDir, 'preload/index.cjs'),
})

console.log('main + preload built')
