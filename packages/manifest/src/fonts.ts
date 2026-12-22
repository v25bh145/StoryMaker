export type FontPreference = { family: string; size: number | null }
export type FontSettings = { ui: FontPreference; editor: FontPreference }
export const fontSizes = { ui: { min: 11, max: 20 }, editor: { min: 10, max: 48 } }
export const defaultFonts: FontSettings = { ui: { family: '', size: null }, editor: { family: '', size: null } }

export type LocalFontFace = { family: string; fullName: string; postscriptName: string }
export type SystemFont = { family: string; aliases: string[] }

function validFamily(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name)
}

export function parseFonts(value: unknown): FontSettings | undefined {
  // Older releases stored one name and used it for both the interface and the manuscript.
  if (typeof value === 'string') value = { ui: { family: value, size: null }, editor: { family: value, size: null } }
  const result = { ...defaultFonts }
  for (const key of ['ui', 'editor'] as const) {
    const item = (value as Partial<FontSettings> | null)?.[key]
    if (!item || !validFamily(item.family)) return
    const { min, max } = fontSizes[key]
    if (item.size !== null && (!Number.isInteger(item.size) || item.size < min || item.size > max)) return
    result[key] = { family: item.family.trim(), size: item.size }
  }
  return result
}

// Chromium returns one entry per face. Persist a CSS family, and use localized
// full names and PostScript names only for searching.
export function groupFontFaces(faces: LocalFontFace[]): SystemFont[] {
  const families = new Map<string, SystemFont>()
  for (const face of faces) {
    const family = face.family.trim()
    if (!validFamily(family) || !family || family.startsWith('@')) continue
    const key = family.toLowerCase()
    let entry = families.get(key)
    if (!entry) {
      entry = { family, aliases: [] }
      families.set(key, entry)
    }
    for (const name of [face.fullName, face.postscriptName]) {
      if (name && name !== family && !entry.aliases.includes(name)) entry.aliases.push(name)
    }
  }
  return [...families.values()]
}
