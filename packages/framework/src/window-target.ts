/**
 * 新窗口该落到哪里。
 *
 * 组与标签拆开之后，「开一个窗口」不再只有一种结果：可能只是激活一个已有标签，
 * 也可能挂到某个组末尾，或者另起一组。这段判断只依赖入参，方便单测。
 */

export interface CreateRoutingRequest {
  typeId: string
  /** 单例类型（例如 folder）：整类只允许存在一个标签。 */
  singleton: boolean
  /** 内容身份（例如 `file:/tmp/a.txt`），同值只允许存在一个标签。 */
  dedupeKey?: string
  /** 调用方指定的组；组不存在时按后面的规则回落。 */
  groupId?: string
}

export interface RoutingTab {
  id: string
  typeId: string
  dedupeKey?: string
}

export interface RoutingGroup {
  id: string
  tabs: RoutingTab[]
}

export type CreateTarget =
  /** 已经有这个标签了：只激活它。 */
  | { kind: 'tab'; groupId: string; tabId: string }
  /** 追加到已存在的组末尾。 */
  | { kind: 'group'; groupId: string }
  /** 另起一组。 */
  | { kind: 'new' }

/**
 * 判定顺序（见 docs/specs/window-groups.md 的创建路由）：
 * 1. 去重命中 → 激活已有标签；
 * 2. 指定了存在的组 → 追加到该组；
 * 3. 已有同类型的组 → 追加到序号最前（`groups` 顺序）的那组；
 * 4. 都没有 → 新组。
 *
 * `groups` 必须按组的序号排好（调用方负责），这里不再排序。
 */
export function resolveCreateTarget(
  request: CreateRoutingRequest,
  groups: readonly RoutingGroup[],
): CreateTarget {
  for (const group of groups) {
    for (const tab of group.tabs) {
      if (tab.typeId !== request.typeId) continue
      const matched = request.singleton
        ? true
        : request.dedupeKey !== undefined && tab.dedupeKey === request.dedupeKey
      if (matched) return { kind: 'tab', groupId: group.id, tabId: tab.id }
    }
  }

  if (request.groupId !== undefined) {
    const named = groups.find((group) => group.id === request.groupId)
    if (named) return { kind: 'group', groupId: named.id }
  }

  const sameType = groups.find((group) => group.tabs.some((tab) => tab.typeId === request.typeId))
  if (sameType) return { kind: 'group', groupId: sameType.id }

  return { kind: 'new' }
}
