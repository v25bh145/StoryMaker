import { defaults, labels, combo, type Keys } from './commands'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { bridge, type AppLocale } from '@storymaker/plugin-sdk'
import { defaultFonts, fontSizes, type FontSettings as Fonts, type SystemFont, type ThemeSource } from '@storymaker/manifest'
import { FontPicker } from './FontPicker'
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
      <h1>正文快捷键</h1>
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
  const [saved, setSaved] = useState<Fonts>()
  const [draft, setDraft] = useState(defaultFonts)
  const [fonts, setFonts] = useState<SystemFont[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const order = new Intl.Collator(sdk.getLocale(), { numeric: true, sensitivity: 'base' })
    void sdk.request<SystemFont[]>('main', 'settings.font.list')
      .then(list => setFonts(list.sort((a, b) => order.compare(a.family, b.family))))
      .catch(() => setFonts([]))
    void sdk.request<Fonts>('main', 'settings.font.get').then(font => {
      setSaved(font)
      setDraft(font)
    }).catch(cause => setError(cause.message))
  }, [])

  async function save(font: Fonts) {
    setBusy(true)
    setError('')
    try {
      const value = await sdk.request<Fonts>('main', 'settings.font.set', { font })
      setSaved(value)
      setDraft(value)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="font-settings" onSubmit={event => { event.preventDefault(); void save(draft) }}>
    {(['ui', 'editor'] as const).map(key => {
      const { family, size } = draft[key]
      const editor = key === 'editor'
      const label = editor ? t('编辑器字体', 'Editor font') : t('全局默认字体', 'Default interface font')
      const fallback = editor ? "Georgia, 'Songti SC', serif" : 'system-ui, sans-serif'
      const { min, max } = fontSizes[key]
      const update = (patch: Partial<Fonts[typeof key]>) => setDraft({ ...draft, [key]: { ...draft[key], ...patch } })
      return <fieldset key={key} disabled={busy || !saved}>
        <legend>{label}</legend>
        <div className="font-fields">
          <FontPicker fonts={fonts} label={label} family={family} t={t} onChange={value => update({ family: value })} />
          <label>{t('字号', 'Size')} (px)
            <input aria-label={editor ? t('编辑器字号', 'Editor size') : t('全局默认字号', 'Interface size')}
              type="number" min={min} max={max} step={1} placeholder={t('默认', 'Auto')}
              value={size ?? ''} onChange={event => update({ size: event.target.value ? Number(event.target.value) : null })} />
          </label>
        </div>
        <p style={{ fontFamily: family.trim() ? JSON.stringify(family.trim()) + ', ' + fallback : fallback,
          fontSize: size && size >= min && size <= max ? size : editor ? 18 : 13 }}>
          {editor ? t('正文预览', 'Manuscript preview') : t('界面预览', 'Interface preview')} <span>Aa 0123</span>
        </p>
        <small>{editor ? t('用于正文、文本和 Markdown 编辑器。', 'For Writing, text and Markdown editors.')
          : t('用于菜单、标签和面板。', 'For menus, tabs and panels.')} {min}–{max} px</small>
      </fieldset>
    })}
    {fonts && <small role="status">{fonts.length
      ? t(`可搜索本机的 ${fonts.length} 个字体家族。字号留空使用默认值。`,
        `Search ${fonts.length} installed font families. Leave the size blank for its default.`)
      : t('无法读取本机字体列表。可手动输入字体名称，留空使用默认值。',
        'Cannot load installed fonts. Enter a font family manually or leave blank for the default.')}</small>}
    <button type="submit" disabled={busy || !saved || JSON.stringify(draft) === JSON.stringify(saved)}>{t('应用字体', 'Apply fonts')}</button>
    <button type="button" disabled={busy || !saved} onClick={() => void save(defaultFonts)}>{t('恢复默认字体', 'Restore default fonts')}</button>
    {error && <div role="alert">{error}</div>}
  </form>
}
