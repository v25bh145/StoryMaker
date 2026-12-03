import { useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { bridge, type AppLocale } from '@storymaker/plugin-sdk'
import type { ThemeSource } from '@storymaker/manifest'
import './styles.css'

const sdk = bridge()
const themes: Array<{ value: ThemeSource; zh: string; en: string }> = [
  { value: 'light', zh: '亮色', en: 'Light' },
  { value: 'dark', zh: '暗色', en: 'Dark' },
  { value: 'system', zh: '跟随系统', en: 'System' },
]

function Settings() {
  const section = useSyncExternalStore(sdk.onSettingsSectionChanged, sdk.getSettingsSection)
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const [theme, setTheme] = useState<ThemeSource>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const t = (zh: string, en: string) => locale === 'en' ? en : zh

  useEffect(() => {
    void sdk.whenReady.then(() => sdk.request<ThemeSource>('main', 'settings.theme.get')).then(setTheme)
      .catch((cause) => setError(cause.message))
  }, [])

  const changeTheme = async (value: ThemeSource) => {
    setBusy(true)
    setError('')
    try { setTheme(await sdk.request<ThemeSource>('main', 'settings.theme.set', { theme: value })) }
    catch (cause) { setError((cause as Error).message) }
    finally { setBusy(false) }
  }

  const changeLocale = async (value: AppLocale) => {
    setBusy(true)
    setError('')
    try { await sdk.request<AppLocale>('main', 'settings.locale.set', { locale: value }) }
    catch (cause) { setError((cause as Error).message) }
    finally { setBusy(false) }
  }

  return <main>
    {section === 'system' ? <>
      <h1>{t('系统', 'System')}</h1>
      <label className="language">
        <span>{t('语言', 'Language')}</span>
        <select value={locale} disabled={busy || !theme} onChange={(event) => void changeLocale(event.target.value as AppLocale)}>
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
        </select>
      </label>
    </> : <>
      <h1>{t('外观', 'Appearance')}</h1>
      <fieldset disabled={busy || !theme}>
        <legend>{t('主题', 'Theme')}</legend>
        <div className="themes">
          {themes.map(({ value, zh, en }) => <label key={value}>
            <span className={`theme-card ${value}`} aria-hidden="true"><i /><i /><i /></span>
            <span><input type="radio" name="theme" checked={theme === value} onChange={() => void changeTheme(value)} /> {t(zh, en)}</span>
          </label>)}
        </div>
      </fieldset>
    </>}
    {error && <p role="alert">{error}</p>}
  </main>
}

createRoot(document.getElementById('root')!).render(<Settings />)
