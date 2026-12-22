import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function storydbSourceRevision(source) {
  const hash = createHash('sha256')
  const visit = (relative) => {
    const file = path.join(source, relative)
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (name !== '__pycache__' && !name.endsWith('.egg-info')) visit(path.join(relative, name))
      }
    } else {
      hash.update(relative.split(path.sep).join('/'))
      hash.update('\0')
      const content = fs.readFileSync(file)
      hash.update(String(content.length))
      hash.update('\0')
      hash.update(content)
    }
  }
  for (const file of ['pyproject.toml', 'src/storydb']) visit(file)
  for (const file of ['README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(source, file))) visit(file)
  }
  return hash.digest('hex')
}
