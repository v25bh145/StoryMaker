import { useEffect, useState } from 'react'
import { sdk } from './api'
import { useSkillDrop } from './Skills'
import { NewProject } from './NewProject'
import { SettingsApp } from './SettingsApp'
import type { NodeTarget } from './graph/Records'
import { GraphWindow } from './graph/Window'
import type { BodyLocation } from './writing/Backlinks'
import { DetailApp } from './detail/App'

export function App() {
  useSkillDrop()
  if (sdk.typeId === 'story-new') return <NewProject />
  if (sdk.typeId === 'story-settings') return <SettingsApp />
  if (sdk.typeId === 'story-graph') return <GraphWindowHost />
  if (sdk.typeId === 'story-detail') return <DetailApp />
  return <div style={{ padding: 24, fontSize: 12 }}>未知的故事窗口类型：{sdk.typeId}</div>
}

type GraphState = { dbPath?: string; focus?: NodeTarget; generation?: { jobId: string }; page?: 'graph' | 'writing'; bodyFocus?: BodyLocation }

function GraphWindowHost() {
  const [state, setState] = useState<GraphState | null>(null)
  useEffect(() => {
    void sdk.whenReady.then((init) => setState((init.state ?? {}) as GraphState))
  }, [])
  if (!state) return <div style={{ padding: 24, fontSize: 12 }}>正在读取…</div>
  if (!state.dbPath) return <div style={{ padding: 24, fontSize: 12 }}>这个窗口没有指定故事库。</div>
  return <GraphWindow dbPath={state.dbPath} focus={state.focus} generation={state.generation} initialPage={state.page} initialDestination={state.bodyFocus} />
}
