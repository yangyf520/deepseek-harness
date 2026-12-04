/**
 * Audit review panel: the round's findings beside the audited document.
 * @module
 */

import { Component, useState, type ReactNode } from 'react'
import { SplitPanelView } from './SplitPanelView.tsx'
import type { FindingFilter, ReviewPanelProps } from './contract.ts'

/** Keeps a failed render inside the panel instead of blanking the application. */
class ReviewErrorBoundary extends Component<
  { children: ReactNode; failed: string; retry: string },
  { error: Error | null }
> {
  override state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('Review panel render failed:', error, info)
  }

  override render() {
    if (this.state.error !== null) {
      return (
        <div style={{ padding: '20px', color: 'var(--dsw-alias-state-error-primary)', textAlign: 'center' }}>
          <h3>{this.props.failed}</h3>
          <p style={{ fontSize: '14px', marginTop: '8px' }}>{this.state.error.message}</p>
          <button
            type="button"
            onClick={() => { this.setState({ error: null }) }}
            style={{
              marginTop: '12px',
              padding: '6px 16px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l4)',
              background: 'var(--dsw-alias-bg-base)',
              cursor: 'pointer',
            }}
          >
            {this.props.retry}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

/** Review panel entry point. */
export function ReviewPanel(props: ReviewPanelProps) {
  const state = props.useProjection('audit')
  const [findingFilter, setFindingFilter] = useState<FindingFilter>('all')

  if (!state || state.round === 0 || state.findings.length === 0) {
    return <div style={{ padding: '20px', color: 'var(--dsw-alias-label-secondary)' }}>{props.t('preview.empty')}</div>
  }

  return (
    <ReviewErrorBoundary failed={props.t('view.renderFailed')} retry={props.t('action.retry')}>
      <SplitPanelView {...props} state={state} filter={findingFilter} onFilterChange={setFindingFilter} />
    </ReviewErrorBoundary>
  )
}
