/** 极简 semver：只覆盖插件 engines 门禁需要的范围语法。 */

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/

export function parseVersion(input: string): ParsedVersion | null {
  const m = VERSION_RE.exec(input.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  }
}

export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) throw new Error(`invalid version: ${a} / ${b}`)
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (va[key] !== vb[key]) return va[key] < vb[key] ? -1 : 1
  }
  if (va.prerelease === vb.prerelease) return 0
  if (!va.prerelease) return 1
  if (!vb.prerelease) return -1
  return va.prerelease < vb.prerelease ? -1 : 1
}

interface Comparator {
  op: '=' | '>' | '>=' | '<' | '<='
  version: string
}

function comparatorsFor(token: string): Comparator[] {
  const t = token.trim()
  if (!t || t === '*' || t === 'x') return []
  if (t.startsWith('^')) {
    const v = parseVersion(t.slice(1))
    if (!v) return [{ op: '=', version: '0.0.0' }]
    const lower = `${v.major}.${v.minor}.${v.patch}`
    let upper: string
    if (v.major > 0) upper = `${v.major + 1}.0.0`
    else if (v.minor > 0) upper = `0.${v.minor + 1}.0`
    else upper = `0.0.${v.patch + 1}`
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper },
    ]
  }
  if (t.startsWith('~')) {
    const v = parseVersion(t.slice(1))
    if (!v) return [{ op: '=', version: '0.0.0' }]
    return [
      { op: '>=', version: `${v.major}.${v.minor}.${v.patch}` },
      { op: '<', version: `${v.major}.${v.minor + 1}.0` },
    ]
  }
  const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(t)
  if (!m) return []
  const op = (m[1] ?? '=') as Comparator['op']
  const v = parseVersion(m[2])
  if (!v) return [{ op: '=', version: '0.0.0' }]
  return [{ op, version: `${v.major}.${v.minor}.${v.patch}` }]
}

function testComparator(version: string, c: Comparator): boolean {
  const cmp = compareVersions(version, c.version)
  switch (c.op) {
    case '=':
      return cmp === 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
  }
}

/** 版本是否满足范围；`^0.1.0`、`~0.1.0`、`>=0.1.0`、`*` 与空格组合都支持。 */
export function satisfies(version: string, range: string): boolean {
  if (!parseVersion(version)) return false
  const alternatives = range.split('||')
  return alternatives.some((alt) =>
    alt
      .split(/\s+/)
      .filter(Boolean)
      .every((token) => comparatorsFor(token).every((c) => testComparator(version, c))),
  )
}
