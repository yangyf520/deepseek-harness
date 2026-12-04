/**
 * Audit review react components: overview card and turn-tail wrapper.
 * @module
 */

import type { CSSProperties } from 'react'
import type { AuditState } from '@deepseek-ai/dsh-audit-review/types'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ReviewPresentation.module.css'
import { findingSeverity, findingSummary, orderFindings, SEVERITY_COLOR } from './presentation.ts'

/** Card actions read as quiet text; the card's hairline border already bounds the surface. */
const OVERVIEW_ACTION: CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'none',
  font: 'inherit',
  fontSize: '12px',
  color: 'var(--dsw-alias-state-business-primary)',
  cursor: 'pointer',
}

/** Overview card props. */
interface AuditOverviewProps {
  state: AuditState
  onOpenReview: () => void
  t: TranslateNS<'audit'>
}

/** Overview card showing the summary and leading findings inside one neutral hairline border. */
function AuditOverviewCard({ state, onOpenReview, t }: AuditOverviewProps) {
  const findings = orderFindings(state.findings)
  const severities = findings.map(findingSeverity)
  const highCount = severities.filter(s => s === 'high').length
  const mediumCount = severities.filter(s => s === 'medium').length
  const lowCount = severities.filter(s => s === 'low').length
  const accepted = Object.entries(state.decisions).filter(([, d]) => d === 'accept').length
  const rejected = Object.entries(state.decisions).filter(([, d]) => d === 'reject').length
  const hasDecisions = accepted + rejected > 0

  return (
    <div className={css.overviewCard}>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '12px' }}>{state.cardTitle ?? t('overview.title')}</strong>
        <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
          {hasDecisions
            ? <>{accepted} {t('status.accepted')} · {rejected} {t('status.rejected')} · {findings.length - accepted - rejected} {t('overview.findings')}</>
            : (state.summary ?? `${findings.length} ${t('overview.findings')}`)}
        </span>
        {highCount > 0 && (
          <span style={{ fontSize: '11px', color: SEVERITY_COLOR.high }}>
            {state.severityLabels?.high ?? t('severity.high')} {highCount}
          </span>
        )}
        {mediumCount > 0 && (
          <span style={{ fontSize: '11px', color: SEVERITY_COLOR.medium }}>
            {state.severityLabels?.medium ?? t('severity.medium')} {mediumCount}
          </span>
        )}
        {lowCount > 0 && (
          <span style={{ fontSize: '11px', color: SEVERITY_COLOR.low }}>
            {state.severityLabels?.low ?? t('severity.low')} {lowCount}
          </span>
        )}
      </div>
      {findings.slice(0, 3).map((finding) => {
        const severity = findingSeverity(finding)
        return (
          <div key={finding.id} style={{
            display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12px', cursor: 'pointer',
          }}>
            <span className={css.severityDot} style={{
              background: SEVERITY_COLOR[severity], color: 'var(--dsw-static-neutral-bluish-00)',
            }}>{t(`severity.${severity}`)}</span>
            <span style={{
              flex: '1 1 0%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{findingSummary(finding)}</span>
          </div>
        )
      })}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        {findings.length > 3 && (
          <button type="button" onClick={onOpenReview} style={OVERVIEW_ACTION}>
            +{findings.length - 3} {t('overview.more')}
          </button>
        )}
        <button type="button" onClick={onOpenReview} style={{ ...OVERVIEW_ACTION, marginLeft: 'auto' }}>
          {t('overview.openReview')}
        </button>
      </div>
    </div>
  )
}

/** Turn-tail card wrapper props. */
type AuditTurnTailProps =
  PropsRuntime<'conversation.chat.turnTail'>
  & PropsLocale<'audit'>
  & { openSidebar: (address: string) => void }

/** Turn-tail entry point. */
export function AuditTurnTail({ sessionId, useProjection, openSidebar, t }: AuditTurnTailProps) {
  const state = useProjection('audit')
  if (!state || state.round === 0 || state.findings.length === 0) return null

  const handleOpenReview = () => {
    openSidebar(`dsh-resource://audit/${sessionId}`)
  }

  return <AuditOverviewCard state={state} onOpenReview={handleOpenReview} t={t} />
}
