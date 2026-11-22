/**
 * How a round's findings are presented: the severity palette, the order the panel lists them in,
 * and the label the overview rows and card headers share.
 * @module
 */

import type { AuditFinding, AuditSeverity } from '@deepseek-ai/dsh-audit-review/types'

const CODE_PATH_PRIMARY = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs)$/i
const CODE_PATH_SECONDARY = /\.(?:cpp|cc|cxx|h|hpp|vue|svelte|sql|sh|ya?ml|json|toml)$/i

/** Containers and images the audit reads through an extracted text file, so no finding edits them. */
const BINARY_PATH = /\.(?:docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|webp|zip|gz|tar)$/i

/**
 * Whether a review anchor names source code or a code-adjacent text format.
 * @param path - Review anchor path.
 * @returns Whether the path should use the code review presentation.
 */
export function isCodePath(path: string): boolean {
  return CODE_PATH_PRIMARY.test(path) || CODE_PATH_SECONDARY.test(path)
}

/**
 * Whether a path names a container or image whose text the audit reads from a separate extract.
 * @param path - Review anchor or audited document path.
 * @returns Whether the file itself carries no editable text.
 */
export function isBinaryPath(path: string): boolean {
  return BINARY_PATH.test(path)
}

/** Severity foreground from the shared status palette. */
export const SEVERITY_COLOR: Record<AuditSeverity, string> = {
  high: 'var(--dsw-alias-state-error-primary)',
  medium: 'var(--dsw-alias-state-warn-primary)',
  low: 'var(--dsw-alias-state-success-primary)',
}

/** Severity tint behind cards and document highlights, derived from the same status color. */
export const SEVERITY_BG: Record<AuditSeverity, string> = {
  high: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)',
  medium: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
  low: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)',
}

/**
 * Severity the audit assigned; a finding recorded without one reads as medium, as the tool says.
 * @param finding - Finding as the audit projection records it.
 * @returns the severity the cards color and order by.
 */
export function findingSeverity(finding: AuditFinding): AuditSeverity {
  return finding.severity ?? 'medium'
}

/**
 * One-line label the overview rows and the panel card headers both show: the title `audit_write`
 * recorded, or the first sentence of the issue prose. Line wrapping and clipping belong to the
 * card's layout, not here.
 * @param finding - Finding as the audit projection records it.
 * @returns the finding's display label.
 */
export function findingSummary(finding: AuditFinding): string {
  if (finding.title !== undefined && finding.title !== '') return finding.title
  return (finding.issue.split(/[。！？!?\n]|\.\s/)[0] ?? finding.issue).trim()
}

/** Severity order in the review list: most severe first. */
const SEVERITY_RANK: Record<AuditSeverity, number> = { high: 0, medium: 1, low: 2 }

/**
 * Order one round's findings for review: the findings that cite a criterion come first, then the
 * most severe. Findings that tie keep the order the audit recorded them in.
 * @param findings - Findings as the audit projection records them.
 * @returns the same findings, in review order.
 */
export function orderFindings(findings: readonly AuditFinding[]): AuditFinding[] {
  const ranked = findings.map(finding => ({
    finding,
    citesCriterion: (finding.evidence?.length ?? 0) > 0,
    severity: SEVERITY_RANK[findingSeverity(finding)],
  }))
  ranked.sort((left, right) => {
    if (left.citesCriterion !== right.citesCriterion) return left.citesCriterion ? -1 : 1
    return left.severity - right.severity
  })
  return ranked.map(entry => entry.finding)
}
