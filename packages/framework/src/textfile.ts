/**
 * 文本文件判定（SPEC §9.2）：
 * 1. 扩展名白名单直接算文本；
 * 2. 白名单外，文件 ≤ 5MB 且前 8KB 没有 NUL 字节，也算文本；
 * 3. 超过 5MB 一律不按文本打开。
 */

export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024
export const TEXT_SCAN_BYTES = 8 * 1024

const EXTENSION_WHITELIST = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.mdx',
  '.json',
  '.jsonc',
  '.json5',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
  '.htm',
  '.xml',
  '.svg',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.conf',
  '.cfg',
  '.properties',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.lua',
  '.pl',
  '.r',
  '.sql',
  '.graphql',
  '.gql',
  '.proto',
  '.env',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.log',
  '.csv',
  '.tsv',
  '.vue',
  '.svelte',
  '.astro',
  '.tex',
  '.dockerfile',
  '.makefile',
])

const SPECIAL_FILENAMES = new Set([
  'Makefile',
  'Dockerfile',
  'LICENSE',
  'LICENCE',
  'README',
  'CHANGELOG',
  'AUTHORS',
  'NOTICE',
  'Procfile',
  'Gemfile',
  'Rakefile',
  'CMakeLists.txt',
])

export function isTextExtension(nameOrPath: string): boolean {
  const base = nameOrPath.split(/[\\/]/).pop() ?? nameOrPath
  if (SPECIAL_FILENAMES.has(base)) return true
  const dot = base.lastIndexOf('.')
  const extension = dot >= 0 ? base.slice(dot).toLowerCase() : ''
  return EXTENSION_WHITELIST.has(extension)
}

export function isProbablyText(head: Uint8Array): boolean {
  const scan = head.subarray(0, TEXT_SCAN_BYTES)
  for (const byte of scan) {
    if (byte === 0) return false
  }
  return true
}

export type TextFileReason = 'too-large' | 'binary' | 'not-file'

export interface TextFileInput {
  name: string
  size: number
  isFile: boolean
  /** 白名单外需要给出文件头（最多 8KB）。 */
  head?: Uint8Array
}

export type TextFileDecision = { ok: true; engine: 'whitelist' | 'sniff' } | { ok: false; reason: TextFileReason }

export function decideTextFile(input: TextFileInput): TextFileDecision {
  if (!input.isFile) return { ok: false, reason: 'not-file' }
  if (input.size > MAX_TEXT_FILE_BYTES) return { ok: false, reason: 'too-large' }
  if (isTextExtension(input.name)) return { ok: true, engine: 'whitelist' }
  if (!input.head) return { ok: false, reason: 'binary' }
  if (!isProbablyText(input.head)) return { ok: false, reason: 'binary' }
  return { ok: true, engine: 'sniff' }
}

export function describeTextFileReason(reason: TextFileReason): string {
  switch (reason) {
    case 'too-large':
      return `文件超过 ${Math.round(MAX_TEXT_FILE_BYTES / 1024 / 1024)}MB，不按文本打开`
    case 'binary':
      return '看起来是二进制文件，不按文本打开'
    case 'not-file':
      return '不是文件'
  }
}
