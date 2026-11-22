/**
 * Criterion text behind an audit finding: show the block a finding's evidence names, so a reviewer
 * reads the rule without leaving the card. Criteria differ by review type — a regulation article, a
 * lint rule, a metric definition — so the audit names them structurally and nothing here parses a
 * particular citation style.
 * @module
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AuditEvidence } from '@deepseek-ai/dsh-audit-review/types'
import type { ReadFileBytes } from './contract.ts'

/** Longest block shown for a locator match, in lines. */
const MAX_BLOCK_LINES = 24

/** Longest page opening shown when a criterion names no locator, in lines. */
const MAX_SUMMARY_LINES = 40

/** A criterion paired with the text the card can show. */
interface ResolvedEvidence {
  /** Display name as the audit wrote it. */
  label: string
  /** Criterion text, or null when no text could be read. */
  text: string | null
}

/**
 * Resolve the text behind one criterion: the text the audit supplied, else the block its locator
 * names in the file it points at, else that file's opening.
 * @param readFileBytes - Workspace file reader supplied by the host.
 * @param sessionId - Session whose workspace holds the file.
 * @param evidence - Criterion as the audit recorded it.
 * @returns the label and the text to show, with null when nothing could be read.
 */
export async function resolveEvidence(
  readFileBytes: ReadFileBytes,
  sessionId: SessionId,
  evidence: AuditEvidence,
): Promise<ResolvedEvidence> {
  const supplied = evidence.text?.trim()
  if (supplied !== undefined && supplied !== '') return { label: evidence.label, text: supplied }
  if (evidence.path === undefined) return { label: evidence.label, text: null }
  const page = await readText(readFileBytes, sessionId, evidence.path)
  if (page === null) return { label: evidence.label, text: null }
  const text = evidence.locator === undefined ? summarizePage(page) : locateBlock(page, evidence.locator)
  return { label: evidence.label, text: text === '' ? null : text }
}

/** Decode a workspace file as UTF-8, or null when it is absent or unreadable. */
async function readText(
  readFileBytes: ReadFileBytes,
  sessionId: SessionId,
  path: string,
): Promise<string | null> {
  try {
    return new TextDecoder().decode(await readFileBytes(sessionId, path))
  } catch {
    // Criteria files are optional workspace content: an absent page leaves the criterion without text.
    return null
  }
}

/**
 * The block that carries `locator`: the section heading above the first line naming it, down to the
 * next heading at the same or a higher level. A page without headings yields the lines from the
 * match onward.
 * @param page - File text searched for the locator.
 * @param locator - Article number, section heading, or rule id as the audit wrote it.
 * @returns the block text, or an empty string when no line carries the locator.
 */
function locateBlock(page: string, locator: string): string {
  const lines = page.split('\n')
  const at = lines.findIndex(line => line.includes(locator))
  if (at === -1) return ''
  const heading = headingAbove(lines, at)
  if (heading === -1) return flatten(lines.slice(at, at + MAX_BLOCK_LINES).join('\n'))
  const level = headingLevel(lines[heading] ?? '')
  return flatten(lines.slice(heading, blockEnd(lines, heading, level)).join('\n'))
}

/** The nearest heading line above `at`, or -1 when the block has none. */
function headingAbove(lines: readonly string[], at: number): number {
  for (let candidate = at - 1; candidate >= 0; candidate -= 1) {
    if ((lines[candidate] ?? '').startsWith('#')) return candidate
  }
  return -1
}

/** Heading depth of one line: `##` is 2, and a non-heading counts as infinitely deep. */
function headingLevel(line: string): number {
  return (/^#+/.exec(line)?.[0].length ?? Number.POSITIVE_INFINITY)
}

/** First line after `start` whose heading closes a section at `level`, bounded by the block cap. */
function blockEnd(lines: readonly string[], start: number, level: number): number {
  const limit = start + MAX_BLOCK_LINES
  for (let candidate = start + 1; candidate < lines.length && candidate < limit; candidate += 1) {
    const line = lines[candidate] ?? ''
    if (line.startsWith('#') && headingLevel(line) <= level) return candidate
  }
  return Math.min(lines.length, limit)
}

/**
 * The page opening for a criterion that names no locator: the title line is dropped (the card heads
 * the block with the label instead) and source lines are skipped.
 * @param page - File text.
 * @returns the opening text.
 */
function summarizePage(page: string): string {
  const lines: string[] = []
  for (const line of page.split('\n')) {
    if (lines.length === 0 && line.startsWith('# ')) continue
    lines.push(line)
    if (lines.length >= MAX_SUMMARY_LINES) break
  }
  return flatten(lines.join('\n'))
}

/** Strip the Markdown marks that would otherwise read as literal characters in a plain-text block. */
function flatten(text: string): string {
  return text
    .replace(/\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g, (_all, target: string, label?: string) =>
      label ?? (target.split('/').pop() ?? '').replace(/\.md$/, ''))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
