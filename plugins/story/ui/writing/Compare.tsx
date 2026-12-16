import type { Work } from './model'
import type { Row } from './changes'

function highlighted(text: string, other: string) {
  let left = 0,
    right = 0
  while (left < text.length && text[left] === other[left]) left++
  while (right < Math.min(text.length, other.length) - left && text.at(-right - 1) === other.at(-right - 1)) right++
  return (
    <>
      {text.slice(0, left)}
      <mark>{text.slice(left, text.length - right)}</mark>
      {text.slice(text.length - right)}
    </>
  )
}

export function Compare({
  rows,
  work,
  disabled,
  revert,
  close,
}: {
  rows: Row[]
  work: Work
  disabled: boolean
  revert: (row: Row) => void
  close: () => void
}) {
  return (
    <div
      className="writing-shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section className="writing-panel review-body compare" role="dialog" aria-label="查看对比改动">
        <header>
          <button className="writing-close" onClick={close} aria-label="关闭">
            ×
          </button>
          <h2>库中正文 ↔ 当前正文</h2>
          <div className="compare-row">
            <small>库中</small>
            <small>当前</small>
            <span />
            <span>共 {rows.filter((r) => r.kind).length} 处改动</span>
          </div>
        </header>
        {rows.map((row) => {
          const { before, after, kind, index, old } = row
          const key = (after ?? before)!.id
          const time = work.times?.[key]
          return (
            <div key={key}>
              {kind && (
                <div className="compare-action">
                  <small>{time ? new Date(time).toLocaleString() : '未记录修改时间'}</small>
                  <button disabled={disabled} onClick={() => revert(row)} title="恢复到库中正文">
                    ↶ 撤销
                  </button>
                </div>
              )}
              {before && (
                <div className={'compare-row' + (kind ? ' minus' : '')}>
                  <small>{old! + 1}</small>
                  <small>{!kind && index + 1}</small>
                  <span>{kind && '−'}</span>
                  <span>{after && kind ? highlighted(before.md, after.md) : before.md}</span>
                </div>
              )}
              {kind && after && (
                <div className="compare-row plus">
                  <small />
                  <small>{index + 1}</small>
                  <span>+</span>
                  <span>{before ? highlighted(after.md, before.md) : after.md}</span>
                </div>
              )}
            </div>
          )
        })}
      </section>
    </div>
  )
}
