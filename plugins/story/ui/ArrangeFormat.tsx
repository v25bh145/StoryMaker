import { useStoryLocale } from './locale'
export type ArrangeFormat = 'novel' | 'short_drama'

export const arrangeArgs = {
  novel: { mode: 'text', form: 'novel' },
  short_drama: { mode: 'video', form: 'script' },
} as const

export function ArrangeFormatPicker({ value, onChange, disabled }: {
  value: ArrangeFormat
  onChange: (value: ArrangeFormat) => void
  disabled?: boolean
}) {
  const t = useStoryLocale()
  return <label className="field"><span>{t('编排体裁', 'Format')}</span>
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as ArrangeFormat)}>
      <option value="novel">{t('小说 · 章 / 场景', 'Novel · chapters and scenes')}</option>
      <option value="short_drama">{t('短剧 · 集 / 场景 / 镜头', 'Short drama · episodes, scenes, and shots')}</option>
    </select>
  </label>
}
