import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { bridge } from '@storymaker/plugin-sdk'
import type { ThemeSource } from '@storymaker/manifest'
import './styles.css'

const sdk = bridge()
const themes: Array<{ value: ThemeSource; label: string }> = [
  { value: 'light', label: '亮色' }, { value: 'dark', label: '暗色' }, { value: 'system', label: '跟随系统' },
]

function Appearance() {
  const [theme, setTheme] = useState<ThemeSource>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void sdk.whenReady.then(() => sdk.request<ThemeSource>('main', 'settings.theme.get')).then(setTheme)
      .catch((cause) => setError(cause.message))
  }, [])
  const change = async (value: ThemeSource) => {
    setBusy(true)
    setError('')
    try { setTheme(await sdk.request<ThemeSource>('main', 'settings.theme.set', { theme: value })) }
    catch (cause) { setError((cause as Error).message) }
    finally { setBusy(false) }
  }
  return <main>
    <h1>外观</h1>
    <fieldset disabled={busy || !theme}>
      <legend>主题</legend>
      <div className="themes">
        {themes.map(({ value, label }) => <label key={value}>
          <span className={`theme-card ${value}`} aria-hidden="true"><i /><i /><i /></span>
          <span><input type="radio" name="theme" checked={theme === value} onChange={() => void change(value)} /> {label}</span>
        </label>)}
      </div>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </main>
}

createRoot(document.getElementById('root')!).render(<Appearance />)
