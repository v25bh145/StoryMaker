import type { AppLocale } from '@storymaker/manifest'

const states: Record<string, [string, string]> = {
  queued: ['排队中', 'Queued'],
  running: ['进行中', 'Running'],
  pausing: ['正在暂停', 'Pausing'],
  paused: ['已暂停', 'Paused'],
  succeeded: ['已完成', 'Completed'],
  failed: ['失败', 'Failed'],
  cancelled: ['已取消', 'Cancelled'],
  cancel_requested: ['取消中', 'Cancelling'],
}

const kinds: Record<string, [string, string]> = {
  init_story: ['创建空白故事库', 'Create blank story library'],
  build_text: ['从原文创建故事库', 'Build story library from text'],
  build_video: ['从视频创建故事库', 'Build story library from video'],
  video_add_episode: ['追加新视频作为新章节', 'Add new video as a new chapter'],
  arrange: ['编排故事', 'Arrange story'],
  render: ['生成正文', 'Write chapters'],
  template: ['处理故事模板', 'Process story template'],
  story_seed: ['生成开场方案', 'Generate opening ideas'],
  story_context: ['由llm预处理选择上下文', 'Select context'],
  story_generate: ['创作助手', 'Writing assistant'],
  beat_summary: ['分析情节摘要', 'Analyze beat summary'],
  continuity: ['连续性校验', 'Check continuity'],
  fake: ['测试任务', 'Test task'],
}

const phases: Record<string, string> = {
  准备任务: 'Preparing the task',
  创建空白故事库: 'Creating a blank story library',
  读取原文: 'Reading the source text',
  从原文提取人物与情节: 'Extracting characters and events from the source',
  合并零散情节: 'Combining related events',
  去除重复情节: 'Removing duplicate events',
  '合并重复人物、地点和物品': 'Merging duplicate characters, places, and items',
  '核对人物、地点和物品的名称': 'Checking the names of characters, places, and items',
  核对情节发生的地点: 'Checking story locations',
  '梳理时间线、关系与伏笔': 'Organizing the timeline, relationships, and foreshadowing',
  整理章节: 'Organizing chapters',
  整理场景: 'Organizing scenes',
  保存故事库: 'Saving the story library',
  读取视频: 'Reading the video',
  提取台词: 'Extracting dialogue',
  识别镜头: 'Detecting shots',
  分析画面内容: 'Analyzing the visuals',
  划分场景: 'Finding scene boundaries',
  提取关键情节: 'Extracting key events',
  整理故事资料: 'Organizing story details',
  合并新章节: 'Merging the new episode',
  读取故事情节和人物资料: 'Reading story events and character details',
  规划章节结构: 'Planning the chapter structure',
  编排章节: 'Arranging chapters',
  保存章节编排: 'Saving the chapter arrangement',
  读取章节编排和故事资料: 'Reading the chapter arrangement and story details',
  撰写章节正文: 'Writing chapter text',
  读取故事资料: 'Reading story details',
  提炼故事模板: 'Extracting a story template',
  保存模板: 'Saving the template',
  读取故事模板: 'Reading the story template',
  根据模板生成故事: 'Generating a story from the template',
  校验并保存故事库: 'Checking and saving the story library',
  读取情节和关联资料: 'Reading the event and related story details',
  分析摘要: 'Analyzing the summary',
  校验变更: 'Checking the proposed changes',
  生成变更预览: 'Preparing a preview of the changes',
  读取故事和连续性记录: 'Reading the story and continuity notes',
  检查故事连续性: 'Checking story continuity',
  校验完成: 'Continuity check complete',
  '校验结束，部分 AI 结果不可用': 'Check complete. Some AI results were unavailable.',
  构思开场方案: 'Drafting openings',
  生成开场故事图谱: 'Building opening story graphs',
  生成开场和故事图谱: 'Generating openings and story graphs',
  构思三个开场: 'Drafting three openings',
  读取故事库: 'Reading the story library',
  生成故事内容: 'Generating story content',
  等待审阅: 'Ready for review',
}

export function taskState(state: string, locale: AppLocale): string {
  return Object.hasOwn(states, state) ? states[state][locale === 'en' ? 1 : 0] : state
}

export function taskKind(kind: string, locale: AppLocale): string {
  return Object.hasOwn(kinds, kind) ? kinds[kind][locale === 'en' ? 1 : 0] : kind
}

export function taskActivity(task: { phase?: string; activity?: string; progress?: { note?: string } | null } | null, locale: AppLocale): string {
  if (!task) return ''
  const phase = task.phase ?? ''
  const label = locale === 'en' && Object.hasOwn(phases, phase) ? phases[phase] : phase
  const detail = task.activity || task.progress?.note
  return [label, detail === phase ? '' : detail].filter(Boolean).join(' ')
}
