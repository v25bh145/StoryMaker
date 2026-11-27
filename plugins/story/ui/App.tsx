import { useEffect, useState } from 'react'
import { sdk } from './api'
import { useSkillDrop } from './Skills'
import { NewProject } from './NewProject'
import { SettingsApp } from './SettingsApp'
import type { NodeTarget } from './graph/Records'
import { GraphWindow } from './graph/Window'
import { DetailApp } from './detail/App'

export function App() {
  useSkillDrop()
  if (sdk.typeId === 'story-new') return <NewProject />
  if (sdk.typeId === 'story-settings') return <SettingsApp />
  if (sdk.typeId === 'story-graph') return <GraphWindowHost />
  if (sdk.typeId === 'story-detail') return <DetailApp />
  return <div style={{ padding: 24, fontSize: 12 }}>未知的故事窗口类型：{sdk.typeId}</div>
}

function GraphWindowHost() {
  const [state, setState] = useState<{ dbPath?: string; focus?: NodeTarget; generation?: {jobId: string} } | null>(null)
  useEffect(() => {
    void sdk.whenReady.then((init) => setState((init.state ?? {}) as { dbPath?: string; focus?: NodeTarget; generation?: {jobId: string} }))
  }, [])
  if (!state) return <div style={{ padding: 24, fontSize: 12 }}>正在读取…</div>
  if (!state.dbPath) return <div style={{ padding: 24, fontSize: 12 }}>这个窗口没有指定故事库。</div>
  return <GraphWindow dbPath={state.dbPath} focus={state.focus} generation={state.generation} />
}
