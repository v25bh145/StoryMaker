import { sdk } from './api'
import { SettingsApp } from './SettingsApp'
import { StoryApp } from './StoryApp'

export function App() {
  return sdk.typeId === 'story-settings' ? <SettingsApp /> : <StoryApp />
}
