/**
 * What the audit review slots hand to their views: the round under review and the operations the
 * client adapter binds to the audit Remote.
 * @module
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AuditDecision, AuditState } from '@deepseek-ai/dsh-audit-review/types'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Read file bytes from workspace. */
export type ReadFileBytes = (sessionId: SessionId, path: string) => Promise<Uint8Array<ArrayBuffer>>

/** Review panel props (from slot system). */
export type ReviewPanelProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'audit'>
  & {
    readFileBytes: ReadFileBytes
    onDecide: (findingId: string, round: number, decision: AuditDecision) => Promise<boolean>
    onApply: (findingId: string, round: number) => Promise<boolean>
    onEditReplacement: (findingId: string, round: number, replacement: string | null) => Promise<boolean>
  }

/** Decision filter shared by the audit toolbar and finding list. */
export type FindingFilter = 'all' | 'pending' | 'accepted' | 'rejected'

/** View component props: panel props plus the round being reviewed. */
export interface ViewProps extends ReviewPanelProps {
  state: AuditState
}
