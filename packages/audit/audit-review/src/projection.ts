/** Validated audit snapshots and event replay shared by Host and Remote consumers. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { AuditState } from './types.ts'

const emptyState: AuditState = { round: 0, documentPath: '', findings: [], decisions: {} }

/** One finding as the round records it; the tool's `findingsFile` path validates with it too. */
export const auditFindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  anchor: z.object({ path: z.string().min(1), line: z.number().int(), quote: z.string().min(1) }),
  issue: z.string().min(1),
  severity: z.enum(['high', 'medium', 'low']).optional(),
  evidence: z.array(z.object({
    label: z.string().min(1),
    path: z.string().optional(),
    locator: z.string().optional(),
    text: z.string().optional(),
  })).optional(),
  /** An empty string is the line-deletion form the tool documents, so it stays valid. */
  replacement: z.string().optional(),
})

/** Audit snapshot fields preserved by storage and Remote serialization. */
const auditStateSchema: z.ZodType<AuditState> = z.object({
  round: z.number().int().nonnegative(),
  documentPath: z.string(),
  findings: z.array(auditFindingSchema),
  decisions: z.record(z.string(), z.enum(['accept', 'reject'])),
  cardTitle: z.string().optional(),
  summary: z.string().optional(),
  severityLabels: z.object({
    high: z.string(),
    medium: z.string(),
    low: z.string(),
  }).optional(),
  replacements: z.record(z.string(), z.string()).optional(),
})

/**
 * Replay audit events without mutating prior snapshots.
 * @param state - Previous audit snapshot.
 * @param event - Committed session event.
 * @returns The next audit snapshot.
 */
function foldAudit(state: AuditState, event: SessionEvent): AuditState {
  switch (event.type) {
    case 'audit/write': {
      const next: AuditState = {
        round: event.data.round,
        documentPath: event.data.documentPath,
        findings: [...event.data.findings],
        decisions: {},
      }
      if (event.data.cardTitle !== undefined) next.cardTitle = event.data.cardTitle
      if (event.data.summary !== undefined) next.summary = event.data.summary
      if (event.data.severityLabels !== undefined) next.severityLabels = event.data.severityLabels
      return next
    }
    case 'audit/decide': {
      if (event.data.round !== state.round) return state
      const { findingId, decision } = event.data
      // The latest decision wins, so a user who changes their mind can undo one.
      const decisions = Object.fromEntries(Object.entries(state.decisions).filter(([id]) => id !== findingId))
      if (decision !== 'undo') decisions[findingId] = decision
      return { ...state, decisions }
    }
    case 'audit/replacements': {
      if (event.data.round !== state.round) return state
      return { ...state, replacements: { ...event.data.replacements } }
    }
    default:
      return state
  }
}

/**
 * Register the audit projection for the lifetime of its plugin.
 * @param ctx - Context owning the projection registration.
 * @param onHandle - Receives the registration once it resolves, so callers read typed state
 * through the projection handle.
 */
export function registerProjection(ctx: Context, onHandle?: (handle: ProjectionHandle<AuditState>) => void): void {
  ctx.effect(async () => {
    const handle = await ctx.sessionProjections.register({
      key: 'audit',
      stateSchema: auditStateSchema,
      init: (): AuditState => ({ ...emptyState }),
      apply: foldAudit,
      wire: {
        viewSchema: auditStateSchema,
        view: (state: AuditState) => state,
      },
      stateVersion: 1,
    })
    onHandle?.(handle)
    return () => handle.dispose()
  })
}
