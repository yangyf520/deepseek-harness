/** Caller-directory narrowing shared by the Workspace follow stream and its pin and archive commands. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from './types.ts'

/**
 * Caller-directory scope a deployment mounts to keep its callers' Workspaces
 * apart. The isolation plugin declares and provides it; this package reads only
 * the two answers a Workspace list needs.
 */
export interface CallerDirectoryScope {
  /**
   * Whether the calling request may see one directory.
   * @param path - absolute execution-world path a Workspace or Session is rooted at.
   * @returns true when the caller's corpus holds it.
   */
  visible(path: string): boolean
}

/** The live Session registry, read for the one header a Session list needs. */
interface LiveSessions {
  get(sessionId: SessionId): { readonly header: { readonly cwd?: string } } | undefined
}

/**
 * The part of the Host's Workspace and Session lists one caller may be told about.
 * The registry is Host-wide: its pin and archive sets and every Workspace row name
 * Sessions no caller owns, and a Remote call that only lists state carries no
 * resource the Gateway could admit. A deployment that mounts no caller-directory
 * scope gets the whole list, which is the single-caller behavior.
 */
export class CallerCorpus {
  /** @param ctx - Host context that may mount a caller-directory scope. */
  constructor(private readonly ctx: Context) {}

  /**
   * Whether the caller's corpus holds one registered Workspace.
   * @param workspaceId - Workspace named by a list or follow frame.
   * @returns true when no scope narrows the corpus or it holds the Workspace directory.
   */
  holdsWorkspace(workspaceId: WorkspaceId): boolean {
    const scope = this.scope()
    if (scope === undefined) return true
    const path = this.ctx.workspaceRegistry.get(workspaceId)?.path
    return path === undefined || scope.visible(path)
  }

  /**
   * Whether the caller's corpus holds one Session the list only names by id.
   * A live Session answers from its own working directory; a Session no longer
   * live answers from the Workspaces that group it, which is how the registry
   * keeps an archived Session's slot. A Session neither live nor grouped stays
   * listed, because nothing on this Host says it belongs to another caller.
   * @param sessionId - Session named by a pin, archive or Workspace row.
   * @returns true when no scope narrows the corpus or the Session sits inside it.
   */
  holdsSession(sessionId: SessionId): boolean {
    const scope = this.scope()
    if (scope === undefined) return true
    const live: LiveSessions | undefined = this.ctx.get('sessions')
    const cwd = live?.get(sessionId)?.header.cwd
    if (cwd !== undefined) return scope.visible(cwd)
    const owners = this.ctx.workspaceRegistry.list().filter(workspace => workspace.sessionIds.includes(sessionId))
    return owners.length === 0 || owners.some(workspace => this.holdsWorkspace(workspace.id))
  }

  /** The mounted caller-directory scope, absent on a Host that keeps one corpus. */
  private scope(): CallerDirectoryScope | undefined {
    return this.ctx.get('tenantScope') as CallerDirectoryScope | undefined
  }
}
