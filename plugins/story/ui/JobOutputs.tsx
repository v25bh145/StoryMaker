import { useStoryLocale } from './locale'
import { messageOf, sdk } from './api'
import { useState } from 'react'

export function JobOutputs({ paths }: { paths?: string[] }) {
  const t = useStoryLocale()
  const [error, setError] = useState('')
  if (!paths?.length) return null
  return <section className="job-outputs" aria-label={t('输出文件', 'Output files')}>
    <strong>{t('输出文件', 'Output files')}</strong>
    <ul>{paths.map((path) => <li key={path}><code>{path}</code>
      <button onClick={() => void sdk.request('main', 'fs.reveal', { path }).catch((cause) => setError(messageOf(cause)))}>{t('在文件夹显示', 'Show in Folder')}</button>
    </li>)}</ul>
    {error && <p role="alert">{error}</p>}
  </section>
}
