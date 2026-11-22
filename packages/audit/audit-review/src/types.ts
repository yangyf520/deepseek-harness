/**
 * Types for the audit-review package: session events, projection state,
 * and remote service request/response types.
 * @module @deepseek-ai/dsh-audit-review/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One source-code anchor for a finding. */
export interface AuditAnchor {
  readonly path: string
  readonly line: number
  readonly quote: string
}

/** How much the finding matters to the overall verdict; the card colors and orders by it. */
export type AuditSeverity = 'high' | 'medium' | 'low'

/**
 * One criterion a finding rests on: a regulation article, a lint rule, a metric definition, a
 * requirement clause. The audit names it; the panel renders the text behind it on demand.
 */
export interface AuditEvidence {
  /** Display name as the reviewer reads it, e.g. 《个人信息保护法》第二十八条, ESLint `no-unused-vars`, 口径 §3.2. */
  readonly label: string
  /** Workspace file holding the criterion, when the panel can open it for the full text. */
  readonly path?: string | undefined
  /** Locator inside `path`: an article number, a section heading, a rule id. */
  readonly locator?: string | undefined
  /** Criterion text the audit already read, so the panel shows it without another read. */
  readonly text?: string | undefined
}

/** Scenario-specific names for the three severity levels; absent labels fall back to the locale defaults. */
export interface AuditSeverityLabels {
  readonly high: string
  readonly medium: string
  readonly low: string
}

/** One audit finding produced by the agent. */
export interface AuditFinding {
  readonly id: string
  readonly title?: string | undefined
  readonly anchor: AuditAnchor
  readonly issue: string
  /** Severity the audit assigned; absent on rounds recorded before the field existed. */
  readonly severity?: AuditSeverity | undefined
  /** Criteria the finding rests on, for any review type that has them. */
  readonly evidence?: readonly AuditEvidence[] | undefined
  readonly replacement?: string | undefined
}

/** Session event: the agent wrote audit findings for one round. */
export interface AuditWrite {
  readonly round: number
  readonly documentPath: string
  readonly findings: readonly AuditFinding[]
  /** Model-generated card title reflecting the analysis scenario (e.g. "合规审查", "匹配结果"). */
  readonly cardTitle?: string
  /** Model-generated summary line (e.g. "21 条违规", "3 位候选人"). */
  readonly summary?: string
  /** Optional scenario-specific severity labels (e.g. {high:"违规",medium:"风险",low:"建议"}). */
  readonly severityLabels?: AuditSeverityLabels
}

/** A user decision on one finding; `undo` clears an earlier decision. */
export type AuditDecision = 'accept' | 'reject' | 'undo'

/** Session event: the user decided on one finding. */
export interface AuditDecide {
  readonly round: number
  readonly findingId: string
  readonly decision: AuditDecision
  /** User who made the decision (from OAuth identity cookie). */
  readonly userId?: string
  readonly displayName?: string
}

/** Session event: the round's edited replacement text, keyed by finding id. */
export interface AuditReplacements {
  readonly round: number
  readonly replacements: Readonly<Record<string, string>>
}

/** Session event: apply accepted findings to the document. */
export interface AuditApply {
  readonly round: number
  readonly findingId: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** One audit round's findings for one document; a later round supersedes it on replay. */
    'audit/write': AuditWrite
    /** One user decision on one finding of the named round; `undo` clears that finding's earlier decision. */
    'audit/decide': AuditDecide
    /** Apply accepted findings to the document; records which finding's decision triggered it. */
    'audit/apply': AuditApply
    /** The round's edited replacement text, keyed by finding id. */
    'audit/replacements': AuditReplacements
  }
}

/** Fold state for the audit projection. */
export interface AuditState {
  round: number
  documentPath: string
  findings: AuditFinding[]
  decisions: Record<string, 'accept' | 'reject'>
  /** Model-generated card title; falls back to a generic label when absent. */
  cardTitle?: string | undefined
  /** Model-generated summary line; falls back to "N 条发现" when absent. */
  summary?: string | undefined
  /** Scenario-specific severity labels; when absent the UI falls back to locale defaults. */
  severityLabels?: AuditSeverityLabels | undefined
  /** Edited replacements keyed by finding id; absent when no suggestion was edited. */
  replacements?: Record<string, string> | undefined
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    audit: AuditState
  }
  interface SessionProjectionMap {
    audit: AuditState
  }
}

/** The code and message a failed remote call reports. */
export interface AuditFailure {
  readonly code: string
  readonly message: string
}

/** Request to decide on one finding. */
export interface AuditDecideRequest {
  readonly sessionId: SessionId
  readonly round: number
  readonly findingId: string
  readonly decision: AuditDecision
}

/** Result of a decide operation. */
export type AuditDecideResult =
  | { ok: true }
  | { ok: false; error: AuditFailure }

/**
 * Request to rewrite an audited file so it holds the round's accepted findings. `findingId` names
 * the finding whose decision just changed, and thereby the file to rewrite.
 */
export interface AuditApplyRequest {
  readonly sessionId: SessionId
  readonly round: number
  readonly findingId: string
}

/** Result of rendering a file from the round's accepted findings. */
export type AuditApplyResult =
  | { ok: true }
  | { ok: false; error: AuditFailure }

/** Request to replace or restore the editable suggestion for one finding. */
export interface AuditEditReplacementRequest {
  readonly sessionId: SessionId
  readonly round: number
  readonly findingId: string
  /** Edited suggestion, or `null` to restore the model-generated suggestion. */
  readonly replacement: string | null
}

/** Result of editing a finding suggestion. */
export type AuditEditReplacementResult =
  | { ok: true }
  | { ok: false; error: AuditFailure }
