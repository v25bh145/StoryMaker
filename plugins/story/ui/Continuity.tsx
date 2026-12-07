import { useStoryLocale } from './locale'
import { reviewIssueLabel } from './panels'
import type { ReviewRow } from './types'

interface Finding {
  kind: 'early_knowledge' | 'timeline_conflict' | 'foreshadow_conflict'
  beatId: number
  evidenceBeatIds: number[]
  detail: string
  suggestion: string
}

const LABELS = { early_knowledge: '角色提前知情', timeline_conflict: '时间线冲突', foreshadow_conflict: '伏笔冲突' }

export interface ContinuityResult { issues: ReviewRow[]; findings: Finding[]; warnings?: string[] }

export function Continuity({ result, onLocate, onSuggest }: {
  result: ContinuityResult
  onLocate: (type: string, id: number) => void
  onSuggest: (prompt: string) => void
}) {
  const t = useStoryLocale()

  return <div className="task-form">
      <p role="status">发现 {result.issues.length} 条规则问题、{result.findings.length} 条 AI 建议</p>
      {result.warnings?.map((warning) => <p role="alert" key={warning}>{warning}</p>)}
      {result.issues.map((row) => <article className="continuity-item" key={`${row.source}:${row.target_id}:${row.issue}`}>
        <strong>{reviewIssueLabel(row.issue)}</strong><p>{row.detail}</p>
        <button onClick={() => onLocate(row.source, row.target_id)}>{t('打开冲突记录', 'Open Conflicting Record')}</button>
      </article>)}
      {result.findings.map((row, index) => <article className="continuity-item" key={index}>
        <strong>{LABELS[row.kind]}</strong><p>{row.detail}</p><p>{row.suggestion}</p>
        <div className="task-actions">
          <button onClick={() => onLocate('beat', row.beatId)}>{t('打开冲突拍', 'Open Conflicting Beat')}</button>
          {row.evidenceBeatIds.filter((id) => id !== row.beatId).map((id) =>
            <button key={id} onClick={() => onLocate('beat', id)}>打开证据拍 #{id}</button>)}
          <button onClick={() => onSuggest(`请审阅并修复拍 ID ${row.beatId} 的连续性问题。\n${row.detail}\n建议：${row.suggestion}`)}>{t('采用建议生成变更', 'Generate Changes from Suggestion')}</button>
        </div>
      </article>)}
  </div>
}
