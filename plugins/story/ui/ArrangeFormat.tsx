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
  return <label className="field"><span>编排体裁</span>
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as ArrangeFormat)}>
      <option value="novel">小说 · 章 / 场景</option>
      <option value="short_drama">短剧 · 集 / 场景 / 镜头</option>
    </select>
  </label>
}
