/**
 * Shell git command gate on `tools/pre-execute` for bash/pwsh.
 * Denies `git init` and force-push; asks before push; blocks push to protected branches.
 *
 * @module @deepseek-ai/dsh-git-guard
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'git-guard'

/** Needs the tool registry only to sit on its pre-execute waterfall. */
export const inject = ['tools']

/** Shell tool names whose `command` argument is classified. */
const SHELL_TOOLS = new Set(['bash', 'pwsh'])

/**
 * Commands whose quoted arguments are text payloads rather than further commands.
 * Quoted content is blanked before classification so `echo "git push --force"`
 * does not read as a push. Interpreter entrypoints such as `bash -c` are absent
 * on purpose: blanking their payload would let real commands evade the gate.
 */
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'cat', 'grep', 'rg', 'ls'])

/**
 * Deployment knobs for which refs are protected and whether push asks for approval.
 */
export interface Config {
  /**
   * Branch names that may not be push destinations.
   * Matching is by ref token (`prd`, `origin/prd`, `HEAD:prd`).
   */
  protectedBranches: string[]
  /**
   * When true, any `git push` that is not already denied requires
   * user approval through `tools/pre-execute` ask.
   */
  askPush: boolean
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  protectedBranches: z.array(String).default(['prd']),
  askPush: z.boolean().default(true),
})

/** Closed classification for one shell command string. */
export type GitCommandPolicy =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string }

/**
 * Classify a shell command for git safety. Best-effort over free-form shell text;
 * obfuscated invocations may evade detection, and message-flag values are prose
 * rather than commands.
 *
 * @param command - raw bash/pwsh command string
 * @param protectedBranches - branch names that refuse push
 * @param askPush - whether a non-denied push should ask for approval
 * @returns allow, deny, or ask
 */
export function classifyGitShellCommand(
  command: string,
  protectedBranches: readonly string[] = ['prd'],
  askPush = true,
): GitCommandPolicy {
  let text = command.replace(/\r\n/g, '\n')
  const firstWord = text.trim().split(/\s+/, 1)[0]?.toLowerCase()
  if (firstWord !== undefined && TEXT_ONLY_COMMANDS.has(firstWord)) {
    text = text.replace(/"[^"]*"|'[^']*'/g, '""')
  }
  // A value passed to a message flag is prose: `git commit -m "git init"` commits
  // a subject, it does not initialize a repository. Every other quoted argument
  // keeps its text so `bash -c "git push --force"` stays visible below.
  const commands = text.replace(/(^|[\s])(?:-am|-m|--message)\s*=?\s*(?:"[^"]*"|'[^']*')/g, '$1')
  if (!/\bgit\b/i.test(commands)) return { kind: 'allow' }

  if (/\bgit\b(?:\s+-C\s+\S+|\s+-[^\s]+|\s+--[^\s=]+(?:=\S+)?)*\s+init\b/i.test(commands)) {
    return {
      kind: 'deny',
      reason: 'git init is blocked: create the remote repository in GitLab (or paste an existing URL), then clone — do not initialize a new product repo from the agent',
    }
  }

  if (!/\bgit\b(?:\s+-C\s+\S+|\s+-[^\s]+|\s+--[^\s=]+(?:=\S+)?)*\s+push\b/i.test(commands)) {
    return { kind: 'allow' }
  }

  // `--mirror` and `--all` push every ref without naming one, so the protected
  // branch scan below cannot see the destination.
  if (/--mirror\b/i.test(text) || /--all\b/i.test(text)) {
    return {
      kind: 'deny',
      reason: 'git push --mirror/--all publishes every ref, including protected branches; push one branch explicitly',
    }
  }

  // Repository policy requires --force-with-lease for history rewrites and forbids
  // raw --force, so the lease form reaches the approval branch below instead of
  // being denied here.
  const forceWithLease = /--force-with-lease\b/i.test(text)

  if (
    /--force\b(?!-with-lease)/i.test(text)
    || /(^|[\s])-f([\s]|$)/.test(text)
  ) {
    return {
      kind: 'deny',
      reason: 'git push --force is blocked on shared branches; open a merge request or ask a human to recover history',
    }
  }

  // A `+` refspec prefix (`+HEAD:dev`, `+feature/x`) is force-push semantics
  // without any force flag. Scanned only within the push invocation so that a
  // later command's `a+b` argument cannot trigger it.
  if (/\bpush\b[^\n;&|]*\s\+\S/.test(text)) {
    return {
      kind: 'deny',
      reason: 'git push with a + refspec rewrites remote history and is blocked; open a merge request or ask a human to recover history',
    }
  }

  for (const branch of protectedBranches) {
    if (branch.length === 0) continue
    const escaped = escapeRegExp(branch)
    const refHit = new RegExp(
      String.raw`(?:^|[\s/:])(?:refs/heads/|origin/)?${escaped}(?:$|[\s:])`,
      'i',
    )
    if (refHit.test(text)) {
      return {
        kind: 'deny',
        reason: `git push to protected branch "${branch}" is blocked; develop on dev and promote only with explicit human confirmation`,
      }
    }
  }

  if (askPush) {
    return {
      kind: 'ask',
      reason: forceWithLease
        ? 'git push --force-with-lease rewrites remote history; approve only after confirming the remote has not moved'
        : 'git push requires approval before updating a remote',
    }
  }
  return { kind: 'allow' }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function shellCommandOf(exec: ToolExecution): string | undefined {
  if (!SHELL_TOOLS.has(exec.name)) return undefined
  const args = exec.arguments
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const command = (args as Record<string, unknown>)['command']
  return typeof command === 'string' ? command : undefined
}

/**
 * Register the pre-execute git gate for bash and pwsh.
 *
 * @param ctx - cordis context with `tools`
 * @param config - protected branches and ask-on-push
 */
export function apply(ctx: Context, config: Config): void {
  ctx.on('tools/pre-execute', (exec, next): Promise<PreToolDecision> => {
    const command = shellCommandOf(exec)
    if (command === undefined) return next()
    const decision = classifyGitShellCommand(command, config.protectedBranches, config.askPush)
    return decision.kind === 'allow' ? next() : Promise.resolve(decision)
  })
}
