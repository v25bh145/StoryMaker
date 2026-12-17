import { defaults, labels, combo, type Keys } from './commands'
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
  const t = (zh: string, en: string) => (locale === 'en' ? en : zh)

  useEffect(() => {
    void sdk.whenReady
      .then(() => sdk.request<ThemeSource>('main', 'settings.theme.get'))
      .then(setTheme)
      .catch((cause) => setError(cause.message))
  }, [])

  const changeTheme = async (value: ThemeSource) => {
    setBusy(true)
    setError('')
    try {
      setTheme(await sdk.request<ThemeSource>('main', 'settings.theme.set', { theme: value }))
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const changeLocale = async (value: AppLocale) => {
    setBusy(true)
    setError('')
    try {
      await sdk.request<AppLocale>('main', 'settings.locale.set', { locale: value })
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (section === 'shortcuts') return <Shortcuts />
  return (
    <main>
      {section === 'system' ? (
        <>
          <h1>{t('系统', 'System')}</h1>
          <label className="language">
            <span>{t('语言', 'Language')}</span>
            <select
              value={locale}
              disabled={busy || !theme}
              onChange={(event) => void changeLocale(event.target.value as AppLocale)}
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </label>
        </>
      ) : (
        <>
          <h1>{t('外观', 'Appearance')}</h1>
          <fieldset disabled={busy || !theme}>
            <legend>{t('主题', 'Theme')}</legend>
            <div className="themes">
              {themes.map(({ value, zh, en }) => (
                <label key={value}>
                  <span className={`theme-card ${value}`} aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>
                    <input
                      type="radio"
                      name="theme"
                      checked={theme === value}
                      onChange={() => void changeTheme(value)}
                    />{' '}
                    {t(zh, en)}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <FontSettings t={t} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Settings />)

function Shortcuts() {
  const [confirmReset, setConfirmReset] = useState(false)
  const [keys, setKeys] = useState(defaults)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    void sdk
      .request<Keys>('plugin:story', 'story.shortcuts')
      .then((k) => setKeys({ ...defaults, ...k }))
      .catch((e) => setError(e.message))
  }, [])
  const save = async (next: Keys) => {
    try {
      await sdk.request('plugin:story', 'story.setShortcuts', { keys: next })
      setKeys(next)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const edit = (key: string, value: string) => {
    const conflict = Object.keys(keys).find((k) => k !== key && value && keys[k] === value)
    if (conflict) {
      setError(value + ' 已用于「' + labels[conflict] + '」')
      return
    }
    void save({ ...keys, [key]: value })
  }
  return (
    <main className="shortcuts">
      <h1>快捷键 · 正文</h1>
      <p>Mod 在 Mac 上为 ⌘，在 Windows 上为 Ctrl。点击按键框后按下新组合。</p>
      <input type="search" placeholder="搜索操作或快捷键" value={query} onChange={(e) => setQuery(e.target.value)} />
      <button onClick={() => setConfirmReset(true)}>全部恢复默认</button>
      {confirmReset && (
        <section
          className="reset-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConfirmReset(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setConfirmReset(false)
          }}
        >
          <section role="alertdialog" aria-label="恢复快捷键">
            <strong>恢复全部默认快捷键？</strong>
            <p>所有自定义的正文快捷键都将被覆盖。</p>
            <button autoFocus onClick={() => setConfirmReset(false)}>
              取消
            </button>
            <button
              onClick={() => {
                setConfirmReset(false)
                void save(defaults)
              }}
            >
              确认恢复
            </button>
          </section>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
      {Object.keys(labels)
        .filter((k) => (labels[k] + keys[k] + defaults[k]).toLowerCase().includes(query.toLowerCase()))
        .map((k) => (
          <div key={k}>
            <label>
              {labels[k]} <small>默认 {defaults[k]}</small>
            </label>
            <input
              aria-label={labels[k]}
              readOnly
              value={keys[k] || '未绑定'}
              onKeyDown={(e) => {
                if (e.key === 'Tab') return
                e.preventDefault()
                const value = combo(e.nativeEvent)
                if (e.key === 'Backspace' || e.key === 'Delete') edit(k, '')
                else if (value) edit(k, value)
              }}
            />
            <button onClick={() => edit(k, '')}>清除</button>
            <button onClick={() => edit(k, defaults[k])}>恢复</button>
          </div>
        ))}
    </main>
  )
}

function FontSettings({ t }: { t: (zh: string, en: string) => string }) {
  const [saved, setSaved] = useState<string>()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const name = draft.trim()
  useEffect(() => {
    void sdk.request<string>('main', 'settings.font.get').then((font) => {
      setSaved(font)
      setDraft(font)
    }).catch((cause) => setError(cause.message))
  }, [])

  async function save(font: string) {
    setBusy(true)
    setError('')
    try {
      const value = await sdk.request<string>('main', 'settings.font.set', { font })
      setSaved(value)
      setDraft(value)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return <form onSubmit={(event) => { event.preventDefault(); void save(name) }}>
    <fieldset className="font-settings" disabled={busy || saved === undefined}>
      <legend>{t('自定义字体', 'Custom font')}</legend>
      <label>
        {t('界面与正文字体', 'Interface and writing font')}
        <input maxLength={128} value={draft} onChange={(event) => setDraft(event.target.value)}
          placeholder={t('输入本机已安装的字体名称', 'Enter an installed font family')} />
      </label>
      <div className="font-presets">
        {['Songti SC', 'PingFang SC', 'Microsoft YaHei', 'Georgia'].map((font) =>
          <button type="button" style={{ fontFamily: JSON.stringify(font) }} key={font}
            aria-pressed={draft === font} onClick={() => setDraft(font)}>{font}</button>)}
      </div>
      <small>{t('使用本机字体。找不到字体或缺少字形时会自动回退。', 'Uses installed fonts. Missing fonts or glyphs fall back automatically.')}</small>
      <p style={{ fontFamily: name ? JSON.stringify(name) + ', system-ui, sans-serif' : 'system-ui, sans-serif' }}>
        {t('雾散了，第一班渡船驶出旧码头。', 'The fog lifted. The first ferry left the old pier.')} <span>Aa 0123</span>
      </p>
      <button type="submit" disabled={name === saved}>{t('应用字体', 'Apply font')}</button>
      <button type="button" disabled={!saved && !draft} onClick={() => void save('')}>{t('恢复默认字体', 'Restore default font')}</button>
      {error && <div role="alert">{error}</div>}
    </fieldset>
  </form>
}
