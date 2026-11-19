import {
  MAX_SESSION_STATE_BYTES,
  WORKSPACE_VERSION,
  type DisplayState,
  type PersistedWindow,
  type Rect,
  type WindowRecord,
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
  return { version: WORKSPACE_VERSION, zCounter: 0, focusedId: null, windows: [] }
}

export function toPersistedWindow(record: WindowRecord): PersistedWindow {
  const persisted: PersistedWindow = {
    id: record.id,
    typeId: record.typeId,
    pluginId: record.pluginId,
    title: record.title,
    geometry: { ...record.geometry },
    displayState: record.displayState,
    z: record.z,
    dedupeKey: record.dedupeKey ?? null,
    sessionState: record.sessionState ?? null,
  }
  if (record.restoreGeometry) persisted.restoreGeometry = { ...record.restoreGeometry }
  return persisted
}

export function buildWorkspace(
  records: WindowRecord[],
  focusedId: string | null,
  zCounter: number,
  savedAt: Date = new Date(),
): WorkspaceSnapshot {
  const windows = [...records].sort((a, b) => a.z - b.z).map(toPersistedWindow)
  return {
    version: WORKSPACE_VERSION,
    savedAt: savedAt.toISOString(),
    zCounter,
    focusedId: windows.some((window) => window.id === focusedId) ? focusedId : null,
    windows,
  }
}

export function serializeWorkspace(snapshot: WorkspaceSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`
}

export interface WorkspaceParseResult {
  ok: boolean
  workspace?: WorkspaceSnapshot
  error?: string
}

/** 解析并规整 workspace 快照；未知字段忽略，缺失的可选字段补默认值。 */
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
  if (!Array.isArray(data.windows)) return { ok: false, error: 'workspace.windows 必须是数组' }

  const windows: PersistedWindow[] = []
  const seen = new Set<string>()
  for (const [index, item] of data.windows.entries()) {
    if (!isObject(item)) return { ok: false, error: `windows[${index}] 不是对象` }
    if (typeof item.id !== 'string' || !item.id) {
      return { ok: false, error: `windows[${index}].id 缺失` }
    }
    if (seen.has(item.id)) return { ok: false, error: `窗口 id 重复：${item.id}` }
    seen.add(item.id)
    if (typeof item.typeId !== 'string' || !item.typeId) {
      return { ok: false, error: `windows[${index}].typeId 缺失` }
    }
    if (typeof item.pluginId !== 'string' || !item.pluginId) {
      return { ok: false, error: `windows[${index}].pluginId 缺失` }
    }
    if (typeof item.title !== 'string') {
      return { ok: false, error: `windows[${index}].title 缺失` }
    }
    if (!isRect(item.geometry)) return { ok: false, error: `windows[${index}].geometry 非法` }
    if (!isDisplayState(item.displayState)) {
      return { ok: false, error: `windows[${index}].displayState 非法` }
    }
    if (!isFiniteNumber(item.z)) return { ok: false, error: `windows[${index}].z 非法` }
    if (item.dedupeKey !== null && item.dedupeKey !== undefined && typeof item.dedupeKey !== 'string') {
      return { ok: false, error: `windows[${index}].dedupeKey 非法` }
    }
    const state = checkSessionState(item.sessionState)
    if (!state.ok) return { ok: false, error: `windows[${index}].${state.error}` }

    const window: PersistedWindow = {
      id: item.id,
      typeId: item.typeId,
      pluginId: item.pluginId,
      title: item.title,
      geometry: { ...item.geometry },
      displayState: item.displayState,
      z: Math.round(item.z),
      dedupeKey: (item.dedupeKey as string | undefined) ?? null,
      sessionState: state.value,
    }
    if (item.restoreGeometry !== undefined && item.restoreGeometry !== null) {
      if (!isRect(item.restoreGeometry)) {
        return { ok: false, error: `windows[${index}].restoreGeometry 非法` }
      }
      window.restoreGeometry = { ...item.restoreGeometry }
    }
    windows.push(window)
  }

  const maxZ = windows.reduce((max, window) => Math.max(max, window.z), 0)
  const zCounter = isFiniteNumber(data.zCounter) ? Math.max(Math.round(data.zCounter), maxZ, 0) : maxZ
  const focusedId =
    typeof data.focusedId === 'string' && seen.has(data.focusedId) ? data.focusedId : null

  const workspace: WorkspaceSnapshot = {
    version: expectedVersion,
    zCounter,
    focusedId,
    windows,
  }
  if (typeof data.savedAt === 'string') workspace.savedAt = data.savedAt
  return { ok: true, workspace }
}
