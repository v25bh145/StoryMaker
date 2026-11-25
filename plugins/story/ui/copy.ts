export const NODE_LABELS: Record<string, string> = {
  entity: '实体',
  beat: '拍',
  relation: '关系',
  alias: '称谓',
  fact: '事实',
  knowledge: '知晓',
  state_change: '状态变化',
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

export const GRAPH_FIELDS: Record<string, string> = {
  kind: '类别', type: '子类型', importance: '重要度', original: '原创', emotion: '情绪',
  tension: '张力', timeline_id: '时间线', location_entity_id: '地点', pov_entity_id: '视角',
  strength: '强度', directed: '有向', truth: '真假', state: '状态', field: '变化字段',
  old_value: '变化前', new_value: '变化后', function_tag: '功能', value_from: '起始价值',
  value_to: '终了价值', ordinal: '序号', no: '章节号', form: '体裁', shot_size: '景别',
  camera_mov: '运镜', camera_angle: '机位', int_ext: '内外景', time_of_day: '时段',
}
