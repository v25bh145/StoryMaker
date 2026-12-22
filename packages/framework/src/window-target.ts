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
  /** 普通打开操作发起者所在的组。 */
  openerGroupId?: string
}

export interface RoutingTab {
  id: string
  typeId: string
  dedupeKey?: string
  activity?: number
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
 * 3. 已有同类型的标签 → 加入最近使用的同类标签所在组；
 * 4. 打开者所在的组 → 加入该组；
 * 5. 都没有 → 新组。
 *
 * 没有访问记录时，优先选择最近分配的同类标签。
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

  let sameType: { groupId: string; activity: number; sequence: number } | undefined
  for (const group of groups) {
    for (const tab of group.tabs) {
      if (tab.typeId !== request.typeId) continue
      const activity = tab.activity ?? 0
      const sequence = Number(tab.id.slice(1)) || 0
      if (!sameType || activity > sameType.activity || (activity === sameType.activity && sequence > sameType.sequence)) {
        sameType = { groupId: group.id, activity, sequence }
      }
    }
  }
  if (sameType) return { kind: 'group', groupId: sameType.groupId }

  const opener = groups.find((group) => group.id === request.openerGroupId)
  if (opener) return { kind: 'group', groupId: opener.id }

  return { kind: 'new' }
}
