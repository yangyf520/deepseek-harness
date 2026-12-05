/**
 * Audit-review plugin: projection, remote service, and tool for the
 * document audit workflow. The agent calls `audit_write` to record findings;
 * the user decides accept/reject/undo via the remote; the projection folds events.
 * @module @deepseek-ai/dsh-audit-review
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-fs'
import type { FsVersion } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-host-auth-tenant'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {
  AuditState,
  AuditFinding,
  AuditFailure,
  AuditDecideRequest,
  AuditDecideResult,
  AuditEditReplacementRequest,
  AuditEditReplacementResult,
  AuditApplyRequest,
  AuditApplyResult,
} from './types.ts'

import { registerProjection, auditFindingSchema } from './projection.ts'
import { occurrences, lineAt, renderAccepted } from './text-edits.ts'

function findingsWithEditedReplacements(state: AuditState): AuditFinding[] {
  const replacements = state.replacements ?? {}
  return state.findings.map((finding) => {
    const edited = replacements[finding.id]
    return edited === undefined ? finding : { ...finding, replacement: edited }
  })
}

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'audit-review'

/**
 * Resolve findings whose anchors must be located verbatim in the audited file. A unique quote
 * fixes the span, so the line the caller reported is replaced by the one the quote occupies:
 * review and apply act on the same text either way, and a hand-counted line never rejects the
 * round. Only a quote that is missing or ambiguous makes the round unusable.
 * @param ctx - Host context carrying the filesystem service.
 * @param cwd - Session working directory resolving `anchor.path`.
 * @param findings - Findings about to be recorded.
 * @returns the findings carrying quote-pinned lines, and one message per unusable anchor; the
 * findings are complete only when there are no problems.
 */
async function resolveAnchors(ctx: Context, cwd: string | undefined, findings: readonly AuditFinding[]):
Promise<{ problems: string[]; findings: AuditFinding[] }> {
  const problems: string[] = []
  const pinned: AuditFinding[] = []
  const contents = new Map<string, string>()
  for (const finding of findings) {
    let content = contents.get(finding.anchor.path)
    if (content === undefined) {
      try {
        content = await ctx.fs.readText(await ctx.fs.resolve(finding.anchor.path, { ...cwd !== undefined ? { cwd } : {} }))
        contents.set(finding.anchor.path, content)
      } catch {
        problems.push(`${finding.id}: "${finding.anchor.path}" is not readable as UTF-8 text; audit the extracted text file (work/<name>.txt)`)
        continue
      }
    }
    const quote = finding.anchor.quote
    if (quote === '') {
      problems.push(`${finding.id}: anchor.quote is empty`)
      continue
    }
    const matches = occurrences(content, quote)
    const first = matches[0]
    if (first === undefined) {
      problems.push(`${finding.id}: anchor.quote does not appear verbatim in "${finding.anchor.path}"`)
      continue
    }
    if (matches.length > 1) {
      problems.push(`${finding.id}: anchor.quote appears ${matches.length} times in "${finding.anchor.path}"; extend it with surrounding words so it is unique`)
      continue
    }
    const line = lineAt(content, first)
    pinned.push(line === finding.anchor.line ? finding : { ...finding, anchor: { ...finding.anchor, line } })
  }
  return { problems, findings: pinned }
}

/** The audit_write tool definition. */
const auditWriteToolDescription = 'Record structured findings after analyzing a document against criteria. Use when the user asks to audit, review, compare, or analyze a document. Each finding cites a specific location with a quoted anchor and an optional suggested fix. NEVER output findings as plain text - always use this tool. Every anchor is validated against the audited file: a quote that is missing or ambiguous rejects the whole call, so fix the anchor and call again. For more than 3 findings write a temporary JSON file named after the document (e.g. /tmp/findings-<name>.json) with Python json.dump and pass findingsFile instead of hand-writing the inline array: long inline arrays drop required fields and waste retries, and a reused generic name collides with leftovers from an earlier session and trips the read-before-write guard.'

/**
 * Findings from a JSON file the audit wrote. The file bypasses the tool schema's argument
 * validation, so the projection's own finding schema validates it; an empty replacement stays
 * valid because it is the line-deletion form the tool description documents.
 * @param value - Parsed JSON the findings file held.
 * @returns the findings, or the message naming every unusable element.
 */
function parseFindingsFile(value: unknown): AuditFinding[] {
  const parsed = auditFindingSchema.array().safeParse(value)
  if (parsed.success) return parsed.data
  const problems = parsed.error.issues.map((issue) => {
    const at = issue.path.reduce<string>((path, step) => typeof step === 'number' ? `${path}[${String(step)}]` : `${path}.${String(step)}`, 'findings')
    return `${at}: ${issue.message}`
  })
  throw new Error(`audit_write: fix these in the findings file and call again:\n${problems.join('\n')}`)
}

/**
 * Findings from the inline array or the JSON file named by `findingsFile`; the file wins because a
 * Python-written array is the reliable shape for large rounds.
 * @param ctx - Host context carrying the filesystem service.
 * @param cwd - Session working directory resolving `findingsFile`.
 * @param args - Tool arguments naming one of the two findings sources.
 * @returns the findings to record, or throws the message naming what to fix.
 */
async function resolveFindings(
  ctx: Context,
  cwd: string | undefined,
  args: { findings?: unknown; findingsFile?: unknown },
): Promise<AuditFinding[]> {
  const file = args.findingsFile
  if (typeof file === 'string' && file !== '') {
    let raw: string
    try {
      raw = await ctx.fs.readText(await ctx.fs.resolve(file, { ...cwd !== undefined ? { cwd } : {} }))
    } catch {
      throw new Error(`audit_write: findingsFile "${file}" is not readable as UTF-8 text`)
    }
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch (error) {
      throw new Error(`audit_write: findingsFile "${file}" is not valid JSON: ${String(error)}`)
    }
    return parseFindingsFile(value)
  }
  if (Array.isArray(args.findings)) return args.findings as AuditFinding[]
  throw new Error('audit_write: provide findings inline or as findingsFile')
}

/**
 * The audit_write tool; validation rejects unusable anchors before they are logged.
 * @param ctx - Host context carrying the filesystem service.
 * @returns the registered tool definition.
 */
function createAuditWriteTool(ctx: Context) {
  return defineTool({
    name: 'audit_write',
    description: auditWriteToolDescription,
    parameters: {
      round: { type: 'integer', required: true, description: 'Audit round number (increment for each new pass).' },
      documentPath: { type: 'string', required: true, description: 'Path of the audited subject: the extracted text file for a document, or the entry file of a tree being reviewed.' },
      findings: {
        type: 'array',
        description: 'Inline findings; reliable up to 3. For more, write a temporary JSON file named after the document (e.g. /tmp/findings-<name>.json) with Python json.dump and pass findingsFile instead. Ignored when findingsFile is set.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Unique finding identifier within this round.' },
            title: { type: 'string', description: 'Recommended: one short plain-language line naming the finding, in the language the user writes in. GOOD: "未实现用户注销功能" or "Cannot reset the admin password". BAD: technical jargon or a paragraph. When omitted the card shows the first sentence of `issue`.' },
            anchor: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                path: { type: 'string', required: true, description: 'Path of the audited text file relative to the workspace - the file the quote is copied from (e.g. work/<name>.txt), NOT the original document.' },
                line: { type: 'integer', required: true, description: 'Line number (1-based) in the text file that contains the quote.' },
                quote: { type: 'string', required: true, description: 'Text copied verbatim from that line, never paraphrased or re-wrapped. It MUST appear exactly once in the file: extend it with surrounding words when a short quote repeats. The call is rejected otherwise.' },
              },
            },
            issue: { type: 'string', required: true, description: 'Finding description in plain prose. Do NOT prefix a level tag; put the level in `severity`.' },
            severity: { type: 'string', enum: ['high', 'medium', 'low'], description: 'How much this finding matters to the overall verdict: high breaks a mandatory requirement, medium leaves a required element incomplete, low is a wording or style issue. Omitted reads as medium.' },
            evidence: {
              type: 'array',
              description: 'Criteria this finding rests on: regulation articles, lint rules, metric definitions, requirement clauses. Omit when the finding rests on no external criterion.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  label: { type: 'string', required: true, description: 'How the reviewer reads the criterion, e.g. 《个人信息保护法》第二十八条, ESLint `no-unused-vars`, 口径 §3.2.' },
                  path: { type: 'string', description: 'Workspace file holding the criterion text, so the panel can open it. Relative to the workspace root.' },
                  locator: { type: 'string', description: 'Locator inside path: an article number, a section heading, a rule id. The panel shows the block that carries it.' },
                  text: { type: 'string', description: 'Criterion text you already read. Use when the criterion has no file to open; the panel shows it as-is.' },
                },
              },
            },
            replacement: { type: 'string', description: 'Optional suggested fix: text that replaces exactly the quoted span; an empty string deletes the line. Omit it when the finding needs no edit, as in pure analysis. MUST be inside each finding object, NOT at the top level.' },
          },
        },
      },
      findingsFile: {
        type: 'string',
        description: 'Path to a JSON file holding the findings array, preferred for more than 3 findings; the file is validated like the inline array and wins when both are given.',
      },
      cardTitle: { type: 'string', description: 'Optional card title reflecting the analysis scenario, set after reading the documents. Examples: "合规审查", "匹配结果", "对比发现", "合同风险". When omitted the card shows a generic title.' },
      summary: { type: 'string', description: 'Optional summary line shown next to the title. Examples: "21 条违规", "3 位候选人", "7 处差异". When omitted the card shows "N 条发现".' },
      severityLabels: {
        type: 'object',
        description: 'Optional scenario-specific labels for the three severity levels, displayed on severity badges. Set based on the analysis scenario. Examples: compliance → {high:"违规",medium:"风险",low:"建议"}; resume matching → {high:"缺失",medium:"部分",low:"满足"}; contract review → {high:"高危",medium:"中危",low:"低危"}. When omitted the UI falls back to "高"/"中"/"低".',
        additionalProperties: false,
        properties: {
          high: { type: 'string', required: true },
          medium: { type: 'string', required: true },
          low: { type: 'string', required: true },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          round: { type: 'integer', required: true },
          findingCount: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: `Audit round ${value.round}: ${value.findingCount} finding(s) recorded.`,
      }],
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('audit_write: no active session')
      const findings = await resolveFindings(ctx, session.header.cwd, args)
      const anchor = await resolveAnchors(ctx, session.header.cwd, findings)
      if (anchor.problems.length > 0) {
        throw new Error(`audit_write: every anchor must match the audited file; fix these and call again:\n${anchor.problems.join('\n')}`)
      }
      session.append('audit/write', {
        round: args.round,
        documentPath: args.documentPath,
        findings: anchor.findings,
        ...args.cardTitle !== undefined ? { cardTitle: args.cardTitle } : {},
        ...args.summary !== undefined ? { summary: args.summary } : {},
        ...args.severityLabels !== undefined ? { severityLabels: args.severityLabels } : {},
      })
      return { round: args.round, findingCount: anchor.findings.length }
    },
  })
}

/** Remote service for user decisions on audit findings. */
export class AuditReviewService extends TypertRemoteService {
  /**
   * Pre-round text and version of each file this round rewrote, so a later decision re-renders
   * from the text the round started with instead of stacking edits. A new round replaces the
   * whole entry, and disposing the session drops it.
   */
  private readonly applyBases = new Map<SessionId, { round: number; files: Map<string, { base: string; version: FsVersion }> }>()
  private projection: ProjectionHandle<AuditState> | undefined
  static inject = ['sessions', 'sessionProjections', 'fs', 'tools', 'systemPrompt', 'sandboxPolicy']

  constructor(ctx: Context) {
    super(ctx, 'auditReview')
  }

  /**
   * The live session and the audit state at the request's round, or the failure the caller returns
   * instead of acting: every remote call addresses one round and reports the same two ways of
   * missing it.
   * @param request - session and round the remote call names.
   * @param operation - remote name the stale-round message reports.
   * @returns the session and state, or the failure to return.
   */
  private roundOf(request: { sessionId: SessionId; round: number }, operation: string):
  { ok: true; session: Session; state: AuditState } | { ok: false; error: AuditFailure } {
    const session = this.ctx.sessions.get(request.sessionId)
    if (session === undefined) {
      return { ok: false, error: { code: 'session-not-found', message: `no live session '${request.sessionId}'` } }
    }
    if (this.projection === undefined) {
      return { ok: false, error: { code: 'not-ready', message: `${operation}: the audit projection is still starting; retry in a moment` } }
    }
    const state = this.projection.stateOf(session)
    if (state.round !== request.round) {
      return {
        ok: false,
        error: {
          code: 'stale-round',
          message: `${operation} names round ${request.round} but the session's current audit round is ${state.round}`,
        },
      }
    }
    return { ok: true, session, state }
  }

  protected [Service.init](): void {
    registerProjection(this.ctx, (handle) => { this.projection = handle })
    this.ctx.on('session/disposed', (session) => { this.applyBases.delete(session.id) })
    this.ctx.tools.register(createAuditWriteTool(this.ctx))
    this.ctx.systemPrompt.section({
      name: 'audit-review:guidance',
      order: 100,
      text: `When the user uploads a document without saying what to do with it, identify its role from its name and content, then ask the user, offering the most likely intent as the recommendation:
- Reference/criteria material (regulations, standards, JDs, requirements — meant to evaluate other things) → use as the comparison basis
- Subject material (product specs, resumes, proposals — meant to be evaluated) → compare against a reference
- Otherwise → summarize
Never start converting or acting before the answer.

When the user asks to audit, review, compare, or check something:

## Step 1: Name the subject and the criteria
The subject is what gets evaluated; the criteria are what it is measured against. Each may be a document, a folder of code, a wiki page, or instructions the user gave in the conversation. If the criteria are missing or ambiguous, ask the user.

## Step 2: Get the subject into text
Findings quote lines of a UTF-8 text file in the workspace, so a document subject is converted into one first: the extraction writes \`work/<name>.txt\` with one paragraph or table row per line, and that path is the \`documentPath\` \`audit_write\` takes. A subject already in the workspace needs no conversion.

## Step 3: Read the criteria once
Read whatever holds the criteria: a reference wiki and the pages its index lists, repository configuration, a requirements document, or the user's own instruction. Note where each rule sits (article number, section heading, rule id) so a finding can cite it.

## Step 4: Compare
For each criterion, locate the passage it applies to:
- fully met → no finding, or a low-severity note
- partially met → medium
- absent or contradicted → high

Also scan the subject for problems no criterion covers (internal contradictions, missing values, inconsistent terms) and report each at the severity its impact deserves.

## Step 5: Record
Call \`audit_write\` with each finding:
- \`title\`: one short plain-language line
- \`anchor\`: verbatim quote that appears exactly once in the audited text file
- \`issue\`: the prose alone, never a level prefix
- \`severity\`: \`high\` / \`medium\` / \`low\`
- \`evidence\`: the criteria it rests on, each \`{label, path?, locator?, text?}\`. \`label\` is what the reviewer reads; \`path\` + \`locator\` let the panel open the source; \`text\` covers a rule with no file to open
- \`replacement\`: for edit suggestions, text replacing exactly the quote; empty string deletes the line; omit for pure analysis
- \`cardTitle\` / \`summary\` / \`severityLabels\`: name this review's scenario in the language the user writes in, as the parameter descriptions show
- ≤3 findings inline; more → \`json.dump\` to \`/tmp/findings-<name>.json\`, pass \`findingsFile\`

For multiple subjects, analyze each separately, then rank by overall assessment.

## Output
After \`audit_write\` succeeds, reply with ONE sentence summarizing the result. Never output findings as text/tables/lists, never explain the analysis process — the review card handles all of this.

## Important
- \`audit_write\` rejects the call when a quote is missing or ambiguous
- Applying a finding replaces its quote in the text file; empty replacement deletes the line`,
    })
  }

  /**
   * Save a decision for a finding in the current round.
   * @param request - Session, round, finding and requested decision.
   * @returns Whether the decision was recorded; file application is separate.
   */
  @Remote('decide')
  decide(request: AuditDecideRequest): Promise<AuditDecideResult> {
    const round = this.roundOf(request, 'decision')
    if (!round.ok) return Promise.resolve(round)
    if (!round.state.findings.some(f => f.id === request.findingId)) {
      return Promise.resolve({ ok: false, error: { code: 'finding-not-found', message: `round ${request.round} has no finding '${request.findingId}'` } })
    }
    // The isolation plugin provides this seam on a multi-tenant Host and nothing
    // provides it on a single-user one, so the read is optional rather than an
    // injection this plugin would then require of every deployment.
    const user = this.ctx.get('tenantScope')?.currentUser()
    round.session.append('audit/decide', {
      round: request.round,
      findingId: request.findingId,
      decision: request.decision,
      ...(user?.userId ? { userId: user.userId } : {}),
      ...(user?.displayName ? { displayName: user.displayName } : {}),
    })
    return Promise.resolve({ ok: true })
  }

  /**
   * Rewrite the audited file so it holds exactly the round's accepted findings. Every decision goes
   * through here — accepting adds an edit, undoing removes it — so an undo restores the text the
   * remaining decisions ask for instead of appending a second edit.
   * @param request - session, round, and the finding whose decision just changed.
   * @returns the sync outcome; a failure carries the code and message the client logs.
   */
  @Remote('apply')
  async apply(request: AuditApplyRequest): Promise<AuditApplyResult> {
    const round = this.roundOf(request, 'apply')
    if (!round.ok) return round
    const { session, state } = round
    const finding = state.findings.find(f => f.id === request.findingId)
    if (finding === undefined) {
      return { ok: false, error: { code: 'finding-not-found', message: `round ${request.round} has no finding '${request.findingId}'` } }
    }
    const cwd = session.header.cwd
    const target = await this.ctx.fs.resolve(finding.anchor.path, { ...cwd !== undefined ? { cwd } : {} })
    const recorded = this.applyBases.get(request.sessionId)
    const sameRound = recorded?.round === request.round
    const current = sameRound ? recorded.files.get(finding.anchor.path) : undefined
    let base: string
    let version: FsVersion
    if (current !== undefined) {
      base = current.base
      version = current.version
    } else {
      try {
        base = await this.ctx.fs.readText(target)
        const info = await this.ctx.fs.stat(target)
        if (info?.version === undefined) {
          return { ok: false, error: { code: 'version-unavailable', message: `cannot safely update "${finding.anchor.path}": its version is unavailable` } }
        }
        version = info.version
      } catch {
        return { ok: false, error: { code: 'not-text', message: `"${finding.anchor.path}" is not readable as UTF-8 text` } }
      }
    }
    const accepted = findingsWithEditedReplacements(state).filter(f => f.anchor.path === finding.anchor.path && state.decisions[f.id] === 'accept' && f.replacement !== undefined)
    const rendered = renderAccepted(base, accepted)
    if (!rendered.ok) return { ok: false, error: { code: rendered.code, message: rendered.message } }
    try {
      const outcome = await this.ctx.fs.writeText(
        target,
        rendered.text,
        { kind: 'replaceIfVersion', version },
        undefined,
        this.ctx.sandboxPolicy.resolve({ session, mode: 'workspace-write' }),
      )
      const files = sameRound ? recorded.files : new Map<string, { base: string; version: FsVersion }>()
      files.set(finding.anchor.path, { base, version: outcome.version })
      this.applyBases.set(request.sessionId, { round: request.round, files })
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'FS_STALE_VERSION') {
        return { ok: false, error: { code: 'document-changed', message: `"${finding.anchor.path}" changed outside this review; reload the document before applying decisions` } }
      }
      throw error
    }
    // Record which finding rewrote the file: session replay restores decisions, not file content.
    session.append('audit/apply', {
      round: request.round,
      findingId: request.findingId,
    })
    return { ok: true }
  }

  /**
   * Save an edited replacement while retaining the finding's generated replacement for restore.
   * @param request - Session, round, finding, and edited replacement; null restores the original.
   * @returns Whether the edited replacement was recorded.
   */
  @Remote('editReplacement')
  editReplacement(request: AuditEditReplacementRequest): Promise<AuditEditReplacementResult> {
    const round = this.roundOf(request, 'editReplacement')
    if (!round.ok) return Promise.resolve(round)
    const { session, state } = round
    const finding = state.findings.find(candidate => candidate.id === request.findingId)
    if (finding === undefined) {
      return Promise.resolve({ ok: false, error: { code: 'finding-not-found', message: `round ${request.round} has no finding '${request.findingId}'` } })
    }
    if (finding.replacement === undefined) {
      return Promise.resolve({ ok: false, error: { code: 'replacement-unavailable', message: `finding '${request.findingId}' has no replacement to edit` } })
    }
    const previous = state.replacements ?? {}
    const restoresOriginal = request.replacement === null || request.replacement === finding.replacement
    const replacements = restoresOriginal
      ? Object.fromEntries(Object.entries(previous).filter(([findingId]) => findingId !== request.findingId))
      : { ...previous, [request.findingId]: request.replacement }
    session.append('audit/replacements', { round: request.round, replacements })
    return Promise.resolve({ ok: true })
  }
}

export default AuditReviewService
