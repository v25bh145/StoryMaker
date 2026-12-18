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
  manuscript: '稿件',
}

const ENGLISH_NODES: Record<string, string> = {
  entity: 'Entity', beat: 'Beat', relation: 'Relationship', alias: 'Alias',
  fact: 'Fact', knowledge: 'Knowledge', state_change: 'State Change',
  timeline: 'Timeline', plotline: 'Plotline', theme: 'Theme', world_rule: 'World Rule',
  foreshadow: 'Foreshadowing', shot: 'Shot', scene: 'Scene', episode: 'Chapter', manuscript: 'Manuscript',
}

export function englishNodeLabel(type: string | undefined | null): string {
  return (type && Object.hasOwn(ENGLISH_NODES, type) && ENGLISH_NODES[type]) || type || 'Record'
}

export function englishFieldLabel(field: string): string {
  const label = field.replace(/_id$/, '').replaceAll('_', ' ')
  return label.charAt(0).toUpperCase() + label.slice(1)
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

export const FIELD_LABELS: Record<string, string> = {
  kind: '类型', name: '名称', description: '描述', importance: '重要度', original: '原创',
  from_entity_id: '起点实体', to_entity_id: '终点实体', label: '标签', directed: '有向', strength: '强度',
  target_entity_id: '目标实体', from: '起点', alias: '称谓', type: '类型',
  title: '标题', summary: '摘要', function_tag: '功能', goal: '目标', obstacle: '阻碍', outcome: '结果',
  value_from: '起始价值', value_to: '终了价值', emotion: '情绪', tension: '张力', timeline_id: '时间线',
  location_entity_id: '地点', pov_entity_id: '视角', story_time_text: '故事时间', story_time_order: '时间顺序',
  ordinal: '序号', statement: '陈述', truth: '真相', about_entity_id: '关于实体',
  reader_reveal_beat_id: '读者揭示拍', subject: '主题', premise: '前提', motif: '母题', slugline: '场标题',
  episode_id: '章节', manuscript_id: '稿件', location: '地点', time_of_day: '时段', int_ext: '内外景',
  bgm: '配乐', word_count: '字数', duration_sec: '时长（秒）', parent_manuscript_id: '父稿件', form: '形式',
  no: '章节号', target_form: '目标形式', language: '语言', created_at: '创建时间', updated_at: '修改时间',
  entity_id: '实体', beat_id: '拍', from_beat_id: '发起拍', to_beat_id: '后续拍', fact_id: '事实',
  since_beat_id: '从哪一拍开始', relation_id: '关系', alias_id: '称谓',
  foreshadow_id: '伏笔', plotline_id: '情节线', scene_id: '场景', learned_from: '获知途径',
  status: '事件', publicity: '公开程度', state: '知晓状态', field: '变化项目', old_value: '变化前', new_value: '变化后', cause: '变化原因',
  role: '角色', appearance: '外观与服装', occupation: '职业', identity: '身份', true_identity: '真实身份',
  want: '欲望', need: '需求', wound: '创伤', lie: '误信', arc_start: '弧光起点', arc_end: '弧光终点',
  voice: '说话方式', verbal_tics: '口头禅', backstory: '前史', parent_id: '上级地点', geography: '地理特征', atmosphere: '氛围',
  leader_entity_id: '领袖', territory_entity_id: '领地', ideology: '理念', resources: '资源', structure: '组织结构',
  logline: '一句话故事', theme_line: '主题句', hook: '开场钩子', cliffhanger: '章末悬念', reversal: '反转',
  start_ms: '起点（毫秒）', end_ms: '终点（毫秒）', shot_size: '景别', camera_pos: '机位', camera_mov: '运镜',
  camera_zoom: '镜头变焦', camera_angle: '机位角度', effect: '画面效果', rules_text: '内部规矩',
  type_before: '原类型', type_after: '新类型', duration_hint: '时长提示', names: '别名', author: '作者',
  body_md: '正文',

}

export const NODE_BY_TABLE: Record<string, string> = {
  T1_2_entity: 'entity', T1_7_relation: 'relation', T1_3_alias: 'alias', T1_1_timeline: 'timeline',
  T1_8_world_rule: 'world_rule', T1_9_plotline: 'plotline', T1_10_theme: 'theme', T2_1_beat: 'beat',
  T2_4_foreshadow: 'foreshadow', T2_7_state_change: 'state_change', T2_5_fact: 'fact', T2_6_knowledge: 'knowledge', T3_5_manuscript: 'manuscript',
  T3_1_episode: 'episode', T3_2_scene: 'scene', T3_4_shot: 'shot',
}
