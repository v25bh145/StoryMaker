import { messageOf, sdk } from './api'
import { useState } from 'react'

export function JobOutputs({ paths }: { paths?: string[] }) {
  const [error, setError] = useState('')
  if (!paths?.length) return null
  return <section className="job-outputs" aria-label="输出文件">
    <strong>输出文件</strong>
    <ul>{paths.map((path) => <li key={path}><code>{path}</code>
      <button onClick={() => void sdk.request('main', 'fs.reveal', { path }).catch((cause) => setError(messageOf(cause)))}>在文件夹显示</button>
    </li>)}</ul>
    {error && <p role="alert">{error}</p>}
  </section>
}
