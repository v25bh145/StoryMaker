export function ErrorCard(props: {
  code: string
  message: string
  hint?: string
  onRetry?: () => void
}) {
  return (
    <div className="card error">
      <div className="card-code">{props.code}</div>
      <div className="card-message">{props.message}</div>
      {props.hint ? <pre className="card-hint">{props.hint}</pre> : null}
      {props.onRetry ? (
        <button type="button" className="primary" onClick={props.onRetry}>
          重试
        </button>
      ) : null}
    </div>
  )
}
