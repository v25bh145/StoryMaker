import {
  MAX_SESSION_STATE_BYTES,
  WORKSPACE_VERSION,
  type DisplayState,
  type GroupRecord,
  type LayoutPreset,
  type PersistedGroup,
  type PersistedTab,
  type Rect,
  type WorkspaceSnapshot,
} from '@storymaker/manifest'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isRect = (value: unknown): value is Rect =>
  isObject(value) &&
  isFiniteNumber(value.x) &&
  isFiniteNumber(value.y) &&
  isFiniteNumber(value.width) &&
  value.width > 0 &&
  isFiniteNumber(value.height) &&
  value.height > 0

const isDisplayState = (value: unknown): value is DisplayState =>
  value === 'normal' || value === 'maximized'

export function sessionStateBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return 0
    return new TextEncoder().encode(encoded).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

export interface SessionStateCheck {
  ok: boolean
  value: unknown
  error?: string
}

export function checkSessionState(value: unknown): SessionStateCheck {
  const normalized = value === undefined ? null : value
  const bytes = sessionStateBytes(normalized)
  if (bytes > MAX_SESSION_STATE_BYTES) {
    return {
      ok: false,
      value: null,
      error: `会话状态 ${bytes} 字节，超过 ${MAX_SESSION_STATE_BYTES} 字节上限`,
    }
  }
  return { ok: true, value: normalized }
}

export function createEmptyWorkspace(): WorkspaceSnapshot {
  return { version: WORKSPACE_VERSION, zCounter: 0, focusedId: null, groups: [], presets: [] }
}

export function toPersistedTab(tab: GroupRecord['tabs'][number]): PersistedTab {
  return {
    id: tab.id,
    typeId: tab.typeId,
    pluginId: tab.pluginId,
    title: tab.title,
    dedupeKey: tab.dedupeKey ?? null,
    sessionState: tab.sessionState ?? null,
    ...(tab.files && tab.files.length > 0 ? { files: tab.files } : {}),
  }
}

export function toPersistedGroup(group: GroupRecord): PersistedGroup {
  const persisted: PersistedGroup = {
    id: group.id,
    geometry: { ...group.geometry },
    displayState: group.displayState,
    z: group.z,
    activeTabId: group.activeTabId,
    tabs: group.tabs.map(toPersistedTab),
  }
  if (group.recentTabIds?.length) persisted.recentTabIds = [...group.recentTabIds]
  if (group.restoreGeometry) persisted.restoreGeometry = { ...group.restoreGeometry }
  return persisted
}

export function buildWorkspace(
  groups: GroupRecord[],
  focusedId: string | null,
  zCounter: number,
  savedAt: Date = new Date(),
  presets: LayoutPreset[] = [],
  desktop?: { width: number; height: number },
): WorkspaceSnapshot {
  const persisted = [...groups].sort((a, b) => a.z - b.z).map(toPersistedGroup)
  const snapshot: WorkspaceSnapshot = {
    version: WORKSPACE_VERSION,
    savedAt: savedAt.toISOString(),
    zCounter,
    focusedId: persisted.some((group) => group.id === focusedId) ? focusedId : null,
    groups: persisted,
    presets,
  }
  if (desktop && desktop.width > 0 && desktop.height > 0) {
    snapshot.desktop = { width: Math.round(desktop.width), height: Math.round(desktop.height) }
  }
  return snapshot
}

export function serializeWorkspace(snapshot: WorkspaceSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`
}

export interface WorkspaceParseResult {
  ok: boolean
  workspace?: WorkspaceSnapshot
  error?: string
}

/* ------------------------------ 解析与迁移 ------------------------------ */

interface TabParseResult {
  ok: boolean
  tab?: PersistedTab
  error?: string
}

function parseTab(raw: unknown, label: string): TabParseResult {
  if (!isObject(raw)) return { ok: false, error: `${label} 不是对象` }
  if (typeof raw.id !== 'string' || !raw.id) return { ok: false, error: `${label}.id 缺失` }
  if (typeof raw.typeId !== 'string' || !raw.typeId) return { ok: false, error: `${label}.typeId 缺失` }
  if (typeof raw.pluginId !== 'string' || !raw.pluginId) {
    return { ok: false, error: `${label}.pluginId 缺失` }
  }
  if (typeof raw.title !== 'string') return { ok: false, error: `${label}.title 缺失` }
  if (raw.dedupeKey !== null && raw.dedupeKey !== undefined && typeof raw.dedupeKey !== 'string') {
    return { ok: false, error: `${label}.dedupeKey 非法` }
  }
  const state = checkSessionState(raw.sessionState)
  if (!state.ok) return { ok: false, error: `${label}.${state.error}` }
  return {
    ok: true,
    tab: {
      id: raw.id,
      typeId: raw.typeId,
      pluginId: raw.pluginId,
      title: raw.title,
      dedupeKey: (raw.dedupeKey as string | undefined) ?? null,
      sessionState: state.value,
    },
  }
}

interface GroupParseResult {
  ok: boolean
  group?: PersistedGroup
  error?: string
}

function parseGroup(raw: unknown, label: string): GroupParseResult {
  if (!isObject(raw)) return { ok: false, error: `${label} 不是对象` }
  if (typeof raw.id !== 'string' || !raw.id) return { ok: false, error: `${label}.id 缺失` }
  if (!isRect(raw.geometry)) return { ok: false, error: `${label}.geometry 非法` }
  if (!isDisplayState(raw.displayState)) return { ok: false, error: `${label}.displayState 非法` }
  if (!isFiniteNumber(raw.z)) return { ok: false, error: `${label}.z 非法` }
  if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) {
    return { ok: false, error: `${label}.tabs 必须是非空数组` }
  }
  const tabs: PersistedTab[] = []
  for (const [index, item] of raw.tabs.entries()) {
    const parsed = parseTab(item, `${label}.tabs[${index}]`)
    if (!parsed.ok || !parsed.tab) return { ok: false, error: parsed.error }
    tabs.push(parsed.tab)
  }
  const activeTabId =
    typeof raw.activeTabId === 'string' && tabs.some((tab) => tab.id === raw.activeTabId)
      ? raw.activeTabId
      : tabs[0]!.id
  const group: PersistedGroup = {
    id: raw.id,
    geometry: { ...raw.geometry },
    displayState: raw.displayState,
    z: Math.round(raw.z),
    activeTabId,
    tabs,
  }
  if (Array.isArray(raw.recentTabIds)) {
    const valid = new Set(tabs.map((tab) => tab.id))
    valid.delete(activeTabId)
    group.recentTabIds = [...new Set(raw.recentTabIds.filter((id): id is string => valid.has(id)))]
  }
  if (raw.restoreGeometry !== undefined && raw.restoreGeometry !== null) {
    if (!isRect(raw.restoreGeometry)) return { ok: false, error: `${label}.restoreGeometry 非法` }
    group.restoreGeometry = { ...raw.restoreGeometry }
  }
  return { ok: true, group }
}

/**
 * v1 的扁平窗口迁移成「一个窗口一个组、组里一个标签」。
 * 组 id 另开 gN 命名空间，标签保留原 id —— 这样 `win:<id>` 端点在升级后仍然是同一个地址。
 */
function migrateV1(windows: unknown[]): PersistedGroup[] {
  const groups: PersistedGroup[] = []
  let index = 0
  for (const raw of windows) {
    index += 1
    if (!isObject(raw) || typeof raw.id !== 'string') continue
    const tab = parseTab(raw, `windows[${index - 1}]`)
    if (!tab.ok || !tab.tab) continue
    if (!isRect(raw.geometry)) continue
    if (!isDisplayState(raw.displayState)) continue
    if (!isFiniteNumber(raw.z)) continue
    const group: PersistedGroup = {
      id: `g${index}`,
      geometry: { ...raw.geometry },
      displayState: raw.displayState,
      z: Math.round(raw.z),
      activeTabId: tab.tab.id,
      tabs: [tab.tab],
    }
    if (isRect(raw.restoreGeometry)) group.restoreGeometry = { ...raw.restoreGeometry }
    groups.push(group)
  }
  return groups
}

export function normalizeSkillHistory(paths: unknown): string[] {
  if (!Array.isArray(paths)) return []
  return [...new Set(paths.filter((item): item is string => typeof item === 'string' && item.length <= 4096
    && /^(?:[\\/]|[a-z]:[\\/])/i.test(item) && /\.(md|txt)$/i.test(item)))].slice(0, 50)
}

/** 解析并规整 workspace 快照；v1 自动迁移为 v2（组 + 标签）。未知字段忽略。 */
export function parseWorkspace(raw: unknown, expectedVersion = WORKSPACE_VERSION): WorkspaceParseResult {
  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch (error) {
      return { ok: false, error: `JSON 解析失败：${(error as Error).message}` }
    }
  }
  if (!isObject(data)) return { ok: false, error: 'workspace 必须是对象' }
  if (!isFiniteNumber(data.version) || !Number.isInteger(data.version) || data.version < 1) {
    return { ok: false, error: 'workspace.version 缺失或非法' }
  }
  if (data.version > expectedVersion) {
    return { ok: false, error: `workspace 版本 ${data.version} 高于当前支持的 ${expectedVersion}` }
  }

  let groups: PersistedGroup[]
  if (data.version === 1) {
    if (!Array.isArray(data.windows)) return { ok: false, error: 'workspace.windows 必须是数组' }
    groups = migrateV1(data.windows)
  } else {
    if (!Array.isArray(data.groups)) return { ok: false, error: 'workspace.groups 必须是数组' }
    groups = []
    for (const [index, item] of data.groups.entries()) {
      const parsed = parseGroup(item, `groups[${index}]`)
      if (!parsed.ok || !parsed.group) return { ok: false, error: parsed.error }
      groups.push(parsed.group)
    }
  }

  const groupIds = new Set<string>()
  const tabIds = new Set<string>()
  for (const group of groups) {
    if (groupIds.has(group.id)) return { ok: false, error: `组 id 重复：${group.id}` }
    groupIds.add(group.id)
    for (const tab of group.tabs) {
      if (tabIds.has(tab.id)) return { ok: false, error: `标签 id 重复：${tab.id}` }
      tabIds.add(tab.id)
    }
  }

  const presets: LayoutPreset[] = []
  if (Array.isArray(data.presets)) {
    // 预设是用户数据：坏一条不该让整个工作区起不来，逐条校验、坏的直接丢弃。
    for (const [index, item] of data.presets.entries()) {
      if (!isObject(item) || typeof item.id !== 'string' || typeof item.name !== 'string') continue
      if (!Array.isArray(item.groups)) continue
      const presetGroups: PersistedGroup[] = []
      let broken = false
      for (const [groupIndex, group] of item.groups.entries()) {
        const parsed = parseGroup(group, `presets[${index}].groups[${groupIndex}]`)
        if (!parsed.ok || !parsed.group) {
          broken = true
          break
        }
        presetGroups.push(parsed.group)
      }
      if (broken) continue
      presets.push({
        id: item.id,
        name: item.name,
        savedAt: typeof item.savedAt === 'string' ? item.savedAt : new Date(0).toISOString(),
        focusedId: typeof item.focusedId === 'string' ? item.focusedId : null,
        zCounter: isFiniteNumber(item.zCounter) ? Math.round(item.zCounter) : 0,
        groups: presetGroups,
      })
    }
  }

  const maxZ = groups.reduce((max, group) => Math.max(max, group.z), 0)
  const zCounter = isFiniteNumber(data.zCounter) ? Math.max(Math.round(data.zCounter), maxZ, 0) : maxZ
  // v1 的 focusedId 是标签 id，迁移后要落到它所在的组。
  const legacyFocusedGroup =
    typeof data.focusedId === 'string'
      ? groups.find((group) => group.tabs.some((tab) => tab.id === data.focusedId))?.id ?? null
      : null
  const focusedId =
    typeof data.focusedId === 'string' && groupIds.has(data.focusedId)
      ? data.focusedId
      : legacyFocusedGroup

  const workspace: WorkspaceSnapshot = {
    version: expectedVersion,
    zCounter,
    focusedId,
    groups,
    presets,
  }
  if (Array.isArray(data.skillHistory)) workspace.skillHistory = normalizeSkillHistory(data.skillHistory)
  if (typeof data.savedAt === 'string') workspace.savedAt = data.savedAt
  if (isObject(data.desktop) && isFiniteNumber(data.desktop.width) && isFiniteNumber(data.desktop.height)) {
    const width = Math.round(data.desktop.width)
    const height = Math.round(data.desktop.height)
    if (width > 0 && height > 0) workspace.desktop = { width, height }
  }
  return { ok: true, workspace }
}
