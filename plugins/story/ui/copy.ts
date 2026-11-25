export const NODE_LABELS: Record<string, string> = {
  entity: '实体',
  beat: '拍',
  relation: '关系',
  alias: '称谓',
  fact: '事实',
  knowledge: '知晓',
  timeline: '时间线',
  plotline: '情节线',
  theme: '主题',
  world_rule: '世界观',
  foreshadow: '伏笔',
  shot: '镜头',
  scene: '场景',
  episode: '章节',
  draft: '草稿',
}

export const NODE_TYPES = Object.keys(NODE_LABELS)

export function nodeLabel(type: string | undefined | null): string {
  return (type && NODE_LABELS[type]) || type || '节点'
}
