import type { ReactElement } from 'react'
import { sdk } from './api'
import { ConversationApp } from './ConversationApp'
import { WorkspaceApp } from './WorkspaceApp'

export function App(): ReactElement {
  return sdk.typeId === 'agent-workspace' ? <WorkspaceApp /> : <ConversationApp />
}
