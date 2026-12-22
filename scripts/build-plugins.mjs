import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pluginsDir = path.join(root, 'plugins')

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

const ids = []
for (const entry of await readdir(pluginsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  if (await exists(path.join(pluginsDir, entry.name, 'manifest.json'))) ids.push(entry.name)
}

if (ids.length === 0) {
  console.log('no plugins to build')
  process.exit(0)
}

for (const id of ids) {
  const uiDir = path.join(pluginsDir, id, 'ui')
  if (!(await exists(path.join(uiDir, 'index.html')))) {
    console.log(`skip ${id}: no ui/index.html`)
    continue
  }
  const manifest = JSON.parse(await readFile(path.join(pluginsDir, id, 'manifest.json'), 'utf8'))
  const windowTypes = Array.isArray(manifest.contributes?.windowTypes)
    ? manifest.contributes.windowTypes
    : []
  const entry = windowTypes[0]?.entry ?? 'dist/index.html'
  const outDir = path.dirname(path.join(pluginsDir, id, entry))

  console.log(`building plugin UI: ${id} -> ${path.relative(root, outDir)}`)
  await build({
    root: uiDir,
    base: './',
    configFile: false,
    logLevel: 'warn',
    build: {
      outDir,
      emptyOutDir: true,
      target: 'chrome120',
      assetsInlineLimit: 0,
      rollupOptions: { input: path.join(uiDir, 'index.html') },
    },
    resolve: {
      alias: {
        '@storymaker/manifest': path.join(root, 'packages/manifest/src/index.ts'),
        '@storymaker/plugin-sdk': path.join(root, 'packages/plugin-sdk/src/index.ts'),
      },
    },
  })
}

console.log('plugin UI built')
