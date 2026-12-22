/** 服务层回包的类型：只声明 UI 真会读的字段，其余原样透传。 */

export interface Project {
  path: string
  name: string
  projectId: string
}

export interface Overview {
  title: string
  entities: number
  characters: number
  beats: number
  edges: number
  relations: number
  aliases: number
  foreshadows: number
  open_foreshadows: number
  facts: number
  knowledge_rows: number
  manuscripts: number
  episodes: number
  scenes: number
}

export interface EntityRow {
  id: number
  kind: string
  name: string
  importance: number | null
  description: string | null
}

export interface AliasRow {
  id: number
  alias: string
  from_entity_id: number | null
  target_entity_id: number | null
}

export interface RelationEdge {
  id: number
  from_name: string
  to_name: string
  kind: string
  label: string | null
  strength: number | null
  since_beat_id: number | null
  until_beat_id: number | null
}

export interface EntityBeat {
  id: number
  ordinal: number
  title: string
  role: string | null
  emotion: string | null
}

export interface EntityDetail {
  entity: EntityRow
  aliases: AliasRow[]
  relations: RelationEdge[]
  beats: EntityBeat[]
  profiles: Record<string, Record<string, unknown>>
}

export interface BeatRow {
  ordinal: number
  beat_id: number
  title: string
  function_tag: string | null
  value_from: string | null
  value_to: string | null
  emotion: string | null
  tension: number | null
  plotline: string | null
  timeline: string | null
  story_time_text: string | null
  location: string | null
  pov: string | null
  cast_size: number
}

export interface PlotlineRow {
  id: number
  kind: string
  name: string
  premise: string | null
  beats: number
}

export interface ManuscriptRow {
  id: number
  title: string
  logline: string | null
  form: string | null
  word_count: number
  episodes: number
}

export interface SceneRow {
  id: number
  episode_id: number
  ordinal: number
  slugline: string
  int_ext: string | null
  time_of_day: string | null
  summary: string | null
  duration_sec: number | null
  word_count: number | null
  beatIds: number[]
}

export interface EpisodeRow {
  id: number
  no: number
  title: string
  logline: string | null
  hook: string | null
  cliffhanger: string | null
  reversal: string | null
  duration_sec: number | null
  word_count: number | null
  scenes: SceneRow[]
}

export interface ManuscriptDetail {
  manuscript: ManuscriptRow
  episodes: EpisodeRow[]
}

export interface ReviewRow {
  source: string
  ref_id: number
  target_table: string
  target_id: number
  issue: string
  severity: string
  detail: string
}

export interface ReviewSummaryRow {
  issue: string
  severity: string
  count: number
}

export interface Page<T> {
  items: T[]
  next: number | null
}

export interface StoryState {
  projectId?: string | null
  tab?: TabId
  selectedId?: number | null
}

export type TabId = 'overview' | 'entities' | 'plotlines' | 'beats' | 'manuscripts' | 'review' | 'tasks'

export type SelectionKind = 'entity' | 'beat' | 'manuscript' | 'review' | 'plotline'
