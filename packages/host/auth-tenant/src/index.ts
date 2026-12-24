/**
 * auth-tenant host plugin: multi-tenant isolation, session filtering, tool guards.
 * Propagates tenant context via AsyncLocalStorage and publishes tenant identity as
 * durable runtime context.
 * @module @deepseek-ai/dsh-host-auth-tenant
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createHash, randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionQueryError,
  type SessionEventReadRequest,
  type SessionEventWindow,
  type SessionLineageNode,
  type SessionLineageTrace,
  type SessionLogSnapshot,
  type SessionObservation,
  type SessionObservationOptions,
  type SessionQueryEngine,
  type SessionRecord,
  type SessionSurfaceSnapshot,
} from '@deepseek-ai/dsh-session-query'
import { SqliteSessionQueryEngine, type Config as SessionQueryConfig } from '@deepseek-ai/dsh-session-query-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
import { RemoteError, type PrincipalMap } from '@deepseek-ai/dsh-typert-protocol'
import { ALL_ENDPOINTS, ALL_EVENTS, ALL_RESOURCES, type RemoteAccessCondition } from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-api-settings-controller/types'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { SandboxedFileSystem, type Config as FsSandboxConfig } from '@deepseek-ai/dsh-fs-sandbox'
import BrowseDirectoryPicker, { fullyQualified } from '@deepseek-ai/dsh-host-directory-picker-browse'
import type { Config as DirectoryPickerBrowseConfig } from '@deepseek-ai/dsh-host-directory-picker-browse'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type {
  DirectoryListing, DirectoryPickerBrowseCapability, DirectoryPickerErrorCode,
} from '@deepseek-ai/dsh-host-directory-picker'
import { FsError, type FsDirEntry, type FsInfo, type FsPathInfo, type FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import type { IncomingMessage } from 'node:http'
import type { GateIdentity } from '@deepseek-ai/dsh-host-auth-gate'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /**
     * A signed-in member whose credentials this Host verified. `answers` lets the
     * member's Peer receive forwarded event waterfalls, and `user` is the identity
     * whose tenant context judges every Session those events address.
     */
    tenant: {
      readonly kind: 'tenant'
      readonly tenantId: string
      readonly answers: true
      readonly user: GateIdentity
    }
  }
}

/* ── Path containment ─────────────────────────────────────────────────────── */

/** Whether segment comparison ignores case, as the platform's filesystem does. */
const CASE_INSENSITIVE_SEGMENTS = process.platform === 'win32' || process.platform === 'darwin'

/**
 * One absolute path split into its segments, keeping the caller's spelling.
 * @param path - absolute path to split.
 * @returns the non-empty segments in order.
 */
export function pathSegments(path: string): string[] {
  return resolve(path).split(/[\\/]+/).filter(segment => segment !== '')
}

/**
 * The comparison spelling of one segment.
 * @param segment - one path segment.
 * @returns the lowercase spelling where the platform filesystem ignores case.
 */
export function segmentKey(segment: string): string {
  return CASE_INSENSITIVE_SEGMENTS ? segment.toLowerCase() : segment
}

/**
 * Whether two directory names select the same entry of one directory.
 * `realpathSync` resolves links but keeps the caller's case, so a canonical path
 * still carries whichever spelling the request supplied. Every comparison of a
 * name read back from a path against a literal or a recorded name has to fold
 * case where the platform filesystem does, or one directory answers under two
 * isolation verdicts.
 * @param a - one name spelling, absent when the path has no such segment.
 * @param b - the other name spelling.
 * @returns whether the filesystem opens one directory for both.
 */
function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && segmentKey(a) === segmentKey(b)
}

/**
 * Canonical spellings of the containment roots, resolved once each.
 * A fence receives `target.targetKey`, which the filesystem already resolved,
 * while tenant context carries the lexical root; joining both spellings keeps
 * one location from being denied for naming the other. Roots are few (one per
 * tenant plus `shared`, `skills`, and `users`), so the map stays bounded.
 */
const canonicalRoots = new Map<string, string>()

/**
 * The filesystem spelling of one root.
 * An absent root keeps its resolved spelling, cached like a present one: it
 * cannot be resolved while missing, and once created either that spelling is
 * already canonical or the deployment placed `$DSH_HOME` behind a link, where
 * every consumer stays on the caller's spelling anyway.
 * @param root - absolute directory to resolve.
 * @returns the canonical directory, or its resolved spelling while absent.
 */
export function canonicalRoot(root: string): string {
  const resolved = resolve(root)
  const cached = canonicalRoots.get(resolved)
  if (cached !== undefined) return cached
  let canonical = resolved
  try {
    canonical = realpathSync(resolved)
  } catch {
    // Not created yet; the resolved spelling is the only one available.
  }
  canonicalRoots.set(resolved, canonical)
  return canonical
}

/**
 * How many leading segments `root` shares with `target`.
 * @param root - the containment root's segments.
 * @param target - the located path's segments.
 * @returns the shared count, or -1 when the segments or the lengths diverge.
 */
export function sharedSegments(root: readonly string[], target: readonly string[]): number {
  if (target.length < root.length) return -1
  for (let index = 0; index < root.length; index += 1) {
    const expected = root[index]
    const actual = target[index]
    if (expected === undefined || actual === undefined) return -1
    if (segmentKey(expected) !== segmentKey(actual)) return -1
  }
  return root.length
}

/**
 * The segments below one spelling of `root`, or `undefined` when not strictly below it.
 * @param root - containment root in one spelling.
 * @param target - the located path's segments.
 * @returns the segments under `root`, or `undefined`.
 */
export function belowRoot(root: string, target: readonly string[]): string[] | undefined {
  const shared = sharedSegments(pathSegments(root), target)
  if (shared === -1 || shared === target.length) return undefined
  return target.slice(shared)
}

/**
 * The `root`-relative segments leading to `target`, when `target` sits strictly
 * below `root`.
 * Segment comparison replaces `relative()` so a child named `..foo` stays inside
 * `root`, a case-different spelling of one location still matches where the
 * filesystem ignores case, and the canonical spelling a fence receives is judged
 * against the lexical root tenant context carries.
 * @param root - absolute directory `target` is judged against.
 * @param target - absolute path to locate under `root`.
 * @returns the segments below `root`, or `undefined` when `target` is `root`
 *   itself, above it, or on a location `root` cannot contain.
 */
export function segmentsUnder(root: string, target: string): string[] | undefined {
  const targetSegments = pathSegments(target)
  const resolved = resolve(root)
  const below = belowRoot(resolved, targetSegments)
  if (below !== undefined) return below
  const canonical = canonicalRoot(resolved)
  return canonical === resolved ? undefined : belowRoot(canonical, targetSegments)
}

/**
 * Whether `target` is `root` itself or sits under it.
 * @param target - absolute path to locate.
 * @param root - absolute directory to judge against.
 * @returns whether `root` contains `target` inclusive of `root`.
 */
export function isWithin(target: string, root: string): boolean {
  const targetSegments = pathSegments(target)
  const resolved = resolve(root)
  const lexical = pathSegments(resolved)
  if (sharedSegments(lexical, targetSegments) === lexical.length) return true
  const canonical = canonicalRoot(resolved)
  if (canonical === resolved) return false
  const canonicalSegments = pathSegments(canonical)
  return sharedSegments(canonicalSegments, targetSegments) === canonicalSegments.length
}

/**
 * Whether `target` sits strictly below `root`.
 * @param target - absolute path to locate.
 * @param root - absolute directory to judge against.
 * @returns whether `root` contains `target` without `target` being `root`.
 */
function isStrictlyUnder(target: string, root: string): boolean {
  return segmentsUnder(root, target) !== undefined
}

/* ── Tenant context ─────────────────────────────────────────────────────── */

/** Per-request tenant context propagated through AsyncLocalStorage. */
export interface TenantContext {
  tenantId: string
  /** Tenant root: $DSH_HOME/users/<tenantId>/ */
  userRoot: string
  /** Shared root: $DSH_HOME/shared/ */
  sharedRoot: string
  role: 'admin' | 'member'
  user: GateIdentity
  /** Approved shared spaces as this tenant sees them: each one's owner, access mode, and this tenant's standing on it. */
  shares: readonly ShareRef[]
}

export const tenantAls = new AsyncLocalStorage<TenantContext>()

/**
 * Read the current request's tenant context.
 * @returns the tenant context on the calling stack, or undefined outside a tenant request.
 */
function currentTenant(): TenantContext | undefined {
  return tenantAls.getStore()
}

/* ── Tenant root resolution ─────────────────────────────────────────────── */

/**
 * Compute the tenant's root.
 * @param tenantId - tenant directory name under `$DSH_HOME/users`.
 * @returns the absolute tenant root path.
 */
function tenantUserRoot(tenantId: string): string {
  return dshHomePath('users', tenantId)
}

/**
 * Compute the shared directory every tenant may read.
 * @returns the absolute shared root path.
 */
function sharedDir(): string {
  return dshHomePath('shared')
}

/**
 * The bundled `skills` tree, a read-only global resource confined commands may
 * execute from; no tenant writes it and no tenant is denied it.
 * @returns the absolute skills root path.
 */
function skillsRoot(): string {
  return dshHomePath('skills')
}

/* ── Shared-space record ──────────────────────────────────────────────────── */

/** One shared-space record: a request lifecycle entry that becomes the ownership map once approved. */
interface ShareEntry {
  /** Stable short id the administrator references in decisions. */
  id: string
  /** Absolute path of the requester's directory to publish. */
  space: string
  /** Directory name under the shared root; unique among approved entries. */
  name: string
  /** Requester's tenant id (english name): the write grant key. */
  owner: string
  /** Publication state: `approved` while published, `rejected` once revoked. */
  status: 'approved' | 'rejected'
  /** Access mode for non-owner members. */
  mode: 'read-only' | 'read-write'
  /** Tenant ids this space is shared with; absent or empty means every member may see it. */
  members?: string[]
  /** Tenant ids with administrator standing on the approved space: they keep write access even in read-only mode. */
  admins?: string[]
  /** Request time, epoch milliseconds. */
  createdAt: number
  /** Decision time, epoch milliseconds. */
  decidedAt?: number
  /** Deciding administrator's tenant id. */
  decidedBy?: string
}

/** Approved shared space as the requesting tenant's context carries it. */
export interface ShareRef {
  readonly name: string
  readonly owner: string
  readonly mode: 'read-only' | 'read-write'
  /** Whether the requesting tenant holds administrator standing on this space (owner or listed admin). */
  readonly admin: boolean
}

/** Record file holding every share request: `$DSH_HOME/.shares.json`. */
function sharesFile(): string {
  return dshHomePath('.shares.json')
}

/** One record as the file stores it: records written before the field existed omit the access mode. */
type StoredShareEntry = Omit<ShareEntry, 'mode'> & { mode?: ShareEntry['mode'] }

/** Structural check for one entry read back from disk. */
function isShareEntry(value: unknown): value is StoredShareEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.id === 'string' && typeof entry.space === 'string'
    && typeof entry.name === 'string' && typeof entry.owner === 'string'
    && (entry.status === 'approved' || entry.status === 'rejected')
    && (entry.mode === undefined || entry.mode === 'read-only' || entry.mode === 'read-write')
    && (entry.members === undefined
      || (Array.isArray(entry.members) && entry.members.every(member => typeof member === 'string')))
    && (entry.admins === undefined
      || (Array.isArray(entry.admins) && entry.admins.every(admin => typeof admin === 'string')))
}

/**
 * Read every share record, defaulting the access mode an older record omits.
 * @returns the recorded entries; a missing file (first run) or unreadable content resolves to none.
 */
function shareEntries(): readonly ShareEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(sharesFile(), 'utf8'))
    return Array.isArray(parsed)
      ? parsed.filter(isShareEntry).map(({ mode, ...rest }) => ({ ...rest, mode: mode ?? 'read-write' }))
      : []
  } catch {
    // A missing (first run) or corrupt record file means nothing was recorded; context building must never fail on it.
    return []
  }
}

/**
 * Whether an approved space is visible to a tenant: its owner always sees it, an
 * unset or empty member list shares it with everyone, and a populated list
 * shares it only with the named tenants.
 * @param entry - an approved share record.
 * @param tenantId - the requesting tenant.
 * @returns whether this tenant may see and reach the space.
 */
function isSharedWith(entry: ShareEntry, tenantId: string): boolean {
  if (entry.owner === tenantId) return true
  return entry.members === undefined || entry.members.length === 0 || entry.members.includes(tenantId)
}

/**
 * List approved shared spaces as the requesting tenant sees them.
 * @param tenantId - requesting tenant, whose administrator standing each ref reflects.
 * @returns `{ name, owner, mode, admin }` refs for the spaces shared with this tenant.
 */
function approvedShares(tenantId: string): readonly ShareRef[] {
  return shareEntries()
    .filter(entry => entry.status === 'approved' && isSharedWith(entry, tenantId))
    .map(entry => ({
      name: entry.name,
      owner: entry.owner,
      mode: entry.mode,
      admin: entry.owner === tenantId || entry.admins?.includes(tenantId) === true,
    }))
}

/** Atomically replace the record file: owner-only mode, written via a temporary sibling. */
function writeShareEntries(entries: readonly ShareEntry[]): void {
  const file = sharesFile()
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
}

/** Apply one mutation to a recorded entry and persist the result. */
function updateEntry(id: string, mutate: (entry: ShareEntry) => void): void {
  const entries = [...shareEntries()]
  const entry = entries.find(candidate => candidate.id === id)
  if (entry === undefined) throw new Error(`share record "${id}" no longer exists`)
  mutate(entry)
  writeShareEntries(entries)
}

/** Reject target names that would escape the shared root. */
function assertShareName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error(`invalid shared space name "${name}": use a single directory name`)
  }
}

/** Names reserved because every tenant has a default directory with that name. */
const RESERVED_SHARE_NAMES = new Set(['workspace'])

/**
 * Validate one proposed shared-space name: single-directory format plus the
 * reserved-name guard, so a share can never land on a name that reads as
 * "someone's default workspace" instead of describing its content.
 */
function assertUsableShareName(name: string): void {
  assertShareName(name)
  if (RESERVED_SHARE_NAMES.has(name.toLowerCase())) {
    throw new Error(`"${name}" is reserved: every tenant has a default directory with that name; use a name that describes the content`)
  }
}

/** One-line listing of the directory's top level, shown on the request confirmation. */
function directoryOverview(target: string): string {
  const names = readdirSync(target)
  if (names.length === 0) return 'empty directory'
  const shown = names.slice(0, 6).join(', ')
  return `${names.length} top-level entr${names.length === 1 ? 'y' : 'ies'}: ${shown}${names.length > 6 ? ', …' : ''}`
}

/** Value schema every share tool answers with: one line of text. */
const SHARE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { message: { type: 'string', required: true } },
} as const

/**
 * Render one share result as the single text block {@link SHARE_SCHEMA} declares.
 * @param _args - validated arguments, unused.
 * @param value - the tool's canonical value.
 * @returns one text block carrying the message.
 */
function renderShare(_args: unknown, value: { readonly message: string }) {
  return [{ type: 'text' as const, text: value.message }]
}

/**
 * Read the tenant of the share call being executed.
 *
 * A tool body runs on the agent's turn, which is not the request stack carrying
 * {@link tenantAls}, so the call is attributed the way `tools/pre-execute` is:
 * the request tenant while one is live, otherwise the tenant whose root holds the
 * Session's working directory. A detached call keeps member standing, so a
 * background task from an administrator still cannot revoke another member's space.
 * @param tool - tool name, so the failure names the call that needs a tenant.
 * @param exec - execution identity carrying the Session it runs on.
 * @returns the spaces to police the call against.
 * @throws Error when the call runs no Session under a tenant root.
 */
function requireSubject(tool: string, exec: ToolExecution): SpaceSubject {
  const tenant = currentTenant()
  if (tenant !== undefined) return subjectOf(tenant)
  const subject = detachedSubject(exec.agent?.session.header.cwd)
  if (subject === undefined) {
    throw new Error(`${tool} needs a session opened inside your own workspace`)
  }
  return subject
}

/**
 * Register the shared-space request and decision tools on the host.
 * @param ctx - host context; the tools and workspace registries are injected.
 */
function installShareTools(ctx: Context): void {
  ctx.inject(['tools', 'workspaceRegistry'], (sctx) => {
    sctx.tools.register(defineTool({
      name: 'share_request',
      description: 'Publish one of the user\'s own directories as a shared space, effective immediately (no approval step). Look at the directory content first and derive a content-specific name for "name" — generic names such as "workspace" are rejected. The shared space is created under the shared directory with a `work` area and registered so the chosen people see it; each member\'s uploads and outputs go to their own `work/<their-name>` subdirectory, kept apart from other content types. Directories containing a .wiki knowledge base cannot be shared wholesale. Set "members" to specific tenant names to share with only those people; leave it empty to share with everyone. "mode" is read-only (members can create shared sessions and read files) or read-write (members can also modify files, while a .wiki knowledge base inside the space stays editable only by its owner and listed administrators).',
      parameters: {
        space: {
          type: 'string',
          required: true,
          description: 'Name or absolute path of the space to publish, under the user\'s own workspace root.',
        },
        name: {
          type: 'string',
          required: true,
          description: 'Shared-space name derived from the directory\'s content, specific enough to tell the spaces apart (for example "2026-Q3-华南销售报表").',
        },
        mode: {
          type: 'string',
          required: true,
          enum: ['read-only', 'read-write'] as const,
          description: 'Access level for non-owner members: both modes allow shared sessions. "read-only" allows viewing files; "read-write" also allows modifying files in this shared space. A .wiki knowledge base stays editable by you and listed administrators either way.',
        },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tenant names to share this space with. Empty or omitted shares it with every member; a populated list shares it only with the named tenants.',
        },
      },
      output: {
        schema: SHARE_SCHEMA,
        render: renderShare,
      },
      async execute(args, exec) {
        const subject = requireSubject('share_request', exec)
        const target = resolve(subject.userRoot, args.space)
        if (!isStrictlyUnder(target, subject.userRoot)) {
          throw new Error(`"${args.space}" is not under the user's own workspace root`)
        }
        if (!existsSync(target) || !statSync(target).isDirectory()) {
          throw new Error(`"${args.space}" is not an existing directory`)
        }
        if (existsSync(join(target, '.wiki'))) {
          throw new Error(`"${args.space}" contains a .wiki knowledge base and cannot be shared wholesale; share a specific project subdirectory instead`)
        }
        assertUsableShareName(args.name)
        const entries = shareEntries()
        const taken = entries.find(entry => entry.status !== 'rejected' && sameName(entry.name, args.name))
        if (taken !== undefined) {
          throw new Error(`shared/${args.name} already exists; choose a different name`)
        }
        const members = (args.members ?? []).map(member => member.trim()).filter(member => member !== '')
        const sharedPath = join(sharedDir(), args.name)
        if (existsSync(sharedPath)) {
          throw new Error(`shared/${args.name} already exists; choose a different name`)
        }
        mkdirSync(sharedDir(), { recursive: true })
        mkdirSync(sharedPath)
        try {
          await sctx.workspaceRegistry.create(sharedPath)
        } catch (error) {
          // The directory was created moments ago and holds nothing; remove it so a retry is not blocked by the leftover.
          try { rmdirSync(sharedPath) } catch { /* a leftover only forces another name on retry */ }
          throw error
        }
        // Provision the per-member working-area root inside the freshly registered space.
        mkdirSync(join(sharedPath, 'work'))
        const entry: ShareEntry = {
          id: randomUUID().slice(0, 8),
          space: target,
          name: args.name,
          owner: subject.tenantId,
          status: 'approved',
          mode: args.mode,
          ...(members.length > 0 ? { members } : {}),
          createdAt: Date.now(),
          decidedAt: Date.now(),
          decidedBy: subject.tenantId,
        }
        writeShareEntries([...entries, entry])
        const audience = members.length > 0 ? `shared with ${members.join(', ')}` : 'visible to every member'
        return {
          message: `Shared space created: ${relative(subject.userRoot, target)} (${directoryOverview(target)}) -> shared/${entry.name} [${entry.mode}], ${audience}. You and its administrators can write in it. Each member works in their own shared/${entry.name}/work/<name> area — open a session based there to add content.`,
        }
      },
    }))
    sctx.tools.register(defineTool({
      name: 'share_revoke',
      description: 'Remove one of your own shared spaces so it is no longer accessible to others. The shared directory and its registration are deleted; the source directory under your own root is left untouched. A global administrator may revoke any space.',
      parameters: {
        name: { type: 'string', required: true, description: 'The shared-space name to revoke.' },
      },
      output: {
        schema: SHARE_SCHEMA,
        render: renderShare,
      },
      async execute(args, exec) {
        const subject = requireSubject('share_revoke', exec)
        const name = args.name.trim()
        if (name === '') throw new Error('share_revoke requires a non-blank "name"')
        const entry = shareEntries().find(candidate => candidate.status === 'approved' && sameName(candidate.name, name))
        if (entry === undefined) throw new Error(`no approved shared space named "${name}"`)
        if (entry.owner !== subject.tenantId && !subject.admin) {
          throw new Error(`only ${entry.owner} can revoke shared/${name}`)
        }
        const target = join(sharedDir(), name)
        try {
          const ws = await sctx.workspaceRegistry.resolveByPath(target)
          if (ws !== undefined) {
            await sctx.workspaceRegistry.delete(ws.id)
          }
        } catch {
          // Registry failure does not block the revoke; the directory is still removed.
        }
        if (existsSync(target)) {
          rmSync(target, { recursive: true, force: true })
        }
        updateEntry(entry.id, (record) => {
          record.status = 'rejected'
          record.decidedAt = Date.now()
          record.decidedBy = subject.tenantId
        })
        return { message: `Revoked: shared/${name} is removed and no longer accessible to others.` }
      },
    }))
    sctx.tools.register(defineTool({
      name: 'share_list',
      description: 'List shared spaces. Shows the spaces visible to you (with owner and access) and, for the ones you own, the people each is shared with. Use it to find a name before share_revoke or to see what you have published.',
      parameters: {},
      output: {
        schema: SHARE_SCHEMA,
        render: renderShare,
      },
      async execute(_args, exec) {
        const subject = requireSubject('share_list', exec)
        const approved = shareEntries().filter(entry => entry.status === 'approved')
        const visible = approved.filter(entry => isSharedWith(entry, subject.tenantId))
        const visibleText = visible.length === 0
          ? 'No shared spaces are visible to you.'
          : `Shared spaces visible to you:\n${visible.map((entry) => {
            const writable = access(join(sharedDir(), entry.name), subject) === 'write'
            return `- shared/${entry.name} [${entry.mode}, ${writable ? 'writable' : 'read-only'}] (owner ${entry.owner})`
          }).join('\n')}`
        const owned = approved.filter(entry => entry.owner === subject.tenantId)
        const ownedText = owned.length === 0
          ? 'You have not published any shared spaces.'
          : `Your published shared spaces:\n${owned.map((entry) => {
            const audience = entry.members === undefined || entry.members.length === 0 ? 'everyone' : entry.members.join(', ')
            return `- shared/${entry.name} [${entry.mode}] (shared with ${audience})`
          }).join('\n')}`
        return { message: `${visibleText}\n\n${ownedText}` }
      },
    }))
  })
}

/* ── Space access ──────────────────────────────────────────────────── */

/** Access one path grants a subject; the only isolation verdict the plugin makes. */
export type Access = 'deny' | 'read' | 'write'

/**
 * The tenant space a subject may reach: its own root, the shared directory,
 * and whether it holds the admin role. Every enforcement consumer builds one
 * from the current request's {@link TenantContext}; the {@link access} verdict
 * is the single place the isolation rule lives.
 */
export interface SpaceSubject {
  readonly userRoot: string
  readonly sharedRoot: string
  readonly admin: boolean
  /** The subject's tenant id, which owns one working area inside every shared space. */
  readonly tenantId: string
  /** Approved shared spaces, so a member's access to each is judged by that space's mode and the member's standing on it. */
  readonly shares: readonly ShareRef[]
}

/** The per-member working-area root created inside every shared space. */
const SHARED_WORK_ROOT = 'work'

/**
 * Where one path sits inside the shared root: the space it belongs to, and when
 * it is at or below that space's `work` root, whose personal working area it
 * names (absent for the `work` container itself). A path at or above the shared
 * root, or one that escapes it, locates nothing.
 */
interface SharedLocation {
  readonly space: string
  readonly underWork: boolean
  readonly workOwner?: string
}

/**
 * Locate a path inside the shared root.
 * @param path - an absolute execution-world path.
 * @param sharedRoot - the shared root every tenant may reach.
 * @returns the space location, or `undefined` when the path names no space.
 */
export function locateShared(path: string, sharedRoot: string): SharedLocation | undefined {
  const segments = segmentsUnder(sharedRoot, path)
  const space = segments?.[0]
  if (segments === undefined || space === undefined) return undefined
  if (sameName(segments[1], SHARED_WORK_ROOT)) {
    const workOwner = segments[2]
    return workOwner === undefined ? { space, underWork: true } : { space, underWork: true, workOwner }
  }
  return { space, underWork: false }
}

/** Directory name of a shared space's knowledge base, as the wiki tools lay it out. */
const KNOWLEDGE_BASE_DIR = '.wiki'

/**
 * Test whether a path under the shared directory names a space's knowledge base.
 * Any `.wiki` level below the space name counts, wherever that base sits in the
 * space's tree.
 * @param path - absolute path under the shared directory.
 * @param sharedRoot - the shared directory.
 * @returns whether the path names knowledge base content.
 */
function withinKnowledgeBase(path: string, sharedRoot: string): boolean {
  const segments = segmentsUnder(sharedRoot, path)
  return segments !== undefined && segments.slice(1).some(segment => sameName(segment, KNOWLEDGE_BASE_DIR))
}

/**
 * Classify a path against a subject's spaces. The tenant's own root is
 * read-write; the shared directory is read-write for a global admin. For a
 * member, each approved space is judged by its standing and its per-member
 * working area: the space's `work/<self>` area is always writable by its owner
 * and hidden from every other member, the space's other content follows its
 * mode (a read-write space is writable, a read-only space is readable), and a
 * space this tenant owns or administers is writable throughout. A read-write
 * member never writes the space's knowledge base: authoring `.wiki` content
 * belongs to the space's owner and administrators, while every member keeps
 * reading it. A path naming no approved space is denied; the bundled `skills`
 * tree is read-only for everyone. Nothing else grants access — including
 * another tenant's root, which
 * no role widens. Every enforcement consumer asks this one function so the rule
 * lives once.
 * @param path - an absolute execution-world path.
 * @param subject - the tenant space to judge the path against.
 * @returns the access the space grants.
 */
export function access(path: string, subject: SpaceSubject): Access {
  if (isWithin(path, subject.userRoot)) return 'write'
  if (isWithin(path, subject.sharedRoot)) {
    if (subject.admin) return 'write'
    const location = locateShared(path, subject.sharedRoot)
    if (location === undefined) return 'deny'
    const share = subject.shares.find(candidate => sameName(candidate.name, location.space))
    if (share === undefined) return 'deny'
    if (share.admin) return 'write'
    if (location.underWork) {
      if (location.workOwner === undefined) return 'read'
      return sameName(location.workOwner, subject.tenantId) ? 'write' : 'deny'
    }
    // A read-write member authors the space, but never its knowledge base.
    if (share.mode !== 'read-write') return 'read'
    return withinKnowledgeBase(path, subject.sharedRoot) ? 'read' : 'write'
  }
  if (isWithin(path, skillsRoot())) return 'read'
  return 'deny'
}

/**
 * A registered shared root hosts conversations even when its files are read-only.
 * @param path - resolved directory from the Workspace registry.
 * @param subject - current caller and approved shares.
 * @returns whether the caller can attach a new Session to this Workspace.
 */
export function canStartWorkspaceSession(path: string, subject: SpaceSubject): boolean {
  const permission = access(path, subject)
  return permission === 'write' || (permission === 'read' && segmentsUnder(subject.sharedRoot, path)?.length === 1)
}

/** Project a live tenant context onto the inputs {@link access} consumes. */
function subjectOf(tenant: TenantContext): SpaceSubject {
  return {
    userRoot: tenant.userRoot,
    sharedRoot: tenant.sharedRoot,
    admin: tenant.role === 'admin',
    tenantId: tenant.tenantId,
    shares: tenant.shares,
  }
}

/**
 * The tenant id a path sits under, when it lives inside `$DSH_HOME/users/<id>`.
 * A background continuation that has lost its request context still needs to
 * decide whether a foreign path belongs to some tenant (withhold) or to nobody
 * (leave alone); this replaces the request-scoped subject without re-introducing
 * a second isolation rule.
 * @param path - absolute execution-world path.
 * @returns the owning tenant id, or `undefined` when the path sits outside every tenant root.
 */
export function tenantOwnerOf(path: string): string | undefined {
  return segmentsUnder(resolve(dshHomePath('users')), path)?.[0]
}

/**
 * Whether the caller's tenant space admits the Session one list row or one
 * Remote call addresses. A header carrying no `cwd` names no tenant space, so it
 * stays withheld from every caller; this is the whole Session-visibility rule,
 * shared by the query engine and the Remote admission gate.
 * @param scope - seam that judges a root against the calling tenant.
 * @param header - the Session header being addressed.
 * @returns whether the caller may reach that Session.
 */
function admitsSession(scope: TenantScope, header: SessionHeader): boolean {
  return header.cwd !== undefined && scope.visible(header.cwd)
}

/**
 * The header of one Session this Host runs right now.
 * @param ctx - Host context carrying the Session registry.
 * @param sessionId - Session to look up.
 * @returns its header, or `undefined` when no live Session holds that id.
 */
function liveSessionHeader(ctx: Context, sessionId: SessionId): SessionHeader | undefined {
  const store: { get(id: SessionId): { readonly header: SessionHeader } | undefined } | undefined = ctx.get('sessions')
  return store?.get(sessionId)?.header
}

/**
 * Whether one forwarded event addresses a Session this member owns. Approval and
 * question events run inside a live Session, so a cold one answers nothing. The
 * decision resumes the member's tenant context because `decide()` runs on the
 * Gateway's stack, outside any HTTP request.
 * @param ctx - Host context carrying the Session registry.
 * @param scope - published tenant scope.
 * @param principal - tenant principal asking for the event.
 * @param sessionId - Session the event names.
 * @returns allow only for a live Session inside the member's spaces.
 */
function ownedEventSession(
  ctx: Context,
  scope: TenantScope,
  principal: PrincipalMap['tenant'],
  sessionId: SessionId,
): { readonly kind: 'allow' } | { readonly kind: 'deny'; readonly reason: string } {
  const header = liveSessionHeader(ctx, sessionId)
  if (header === undefined) return { kind: 'deny', reason: 'session/not-found' }
  const context = contextOf(principal.user)
  if (context === undefined) return { kind: 'deny', reason: 'session/not-found' }
  return tenantAls.run(context, () => admitsSession(scope, header))
    ? { kind: 'allow' }
    : { kind: 'deny', reason: 'session/not-found' }
}

/**
 * The tenant one Remote call belongs to: the context the transport stack put on
 * the calling stack, or the one its carrier request names. A WebSocket frame runs
 * outside any HTTP request, so its upgrade request is where its identity lives.
 * @param ctx - plugin context carrying the identity seam.
 * @param carrier - HTTP request or WebSocket upgrade that carried the call.
 * @returns the caller's tenant context, or `undefined` when none names one.
 */
function callTenant(ctx: Context, carrier: IncomingMessage | undefined): TenantContext | undefined {
  return currentTenant() ?? (carrier === undefined ? undefined : contextOfRequest(ctx, carrier))
}

/**
 * The project directory one `session/create` request names explicitly.
 * @param args - validated arguments of the call, keyed by wire name.
 * @returns the requested cwd, or `undefined` when the request leaves the location open.
 */
function requestedCwd(args: Readonly<Record<string, unknown>>): string | undefined {
  const request = args.request
  if (typeof request !== 'object' || request === null) return undefined
  const cwd: unknown = Reflect.get(request, 'cwd')
  return typeof cwd === 'string' ? cwd : undefined
}

/**
 * The directory one `workspace/create` request registers.
 * @param args - validated arguments of the call, keyed by wire name.
 * @returns the requested path, or `undefined` when the request carries none.
 */
function requestedWorkspacePath(args: Readonly<Record<string, unknown>>): string | undefined {
  const request = args.request
  if (typeof request !== 'object' || request === null) return undefined
  const path: unknown = Reflect.get(request, 'path')
  return typeof path === 'string' ? path : undefined
}

/**
 * The Workspace one `session/create` request joins instead of naming a `cwd`.
 * @param args - validated arguments of the call, keyed by wire name.
 * @returns the Workspace identity, or `undefined` when the request names none.
 */
function requestedWorkspaceId(args: Readonly<Record<string, unknown>>): string | undefined {
  const request = args.request
  if (typeof request !== 'object' || request === null) return undefined
  const workspaceId: unknown = Reflect.get(request, 'workspaceId')
  return typeof workspaceId === 'string' ? workspaceId : undefined
}

/**
 * The directory one registered Workspace points at, which a Session created in
 * it inherits as its own.
 * @param ctx - Host context carrying the Workspace registry.
 * @param workspaceId - Workspace identity named by a call's arguments.
 * @returns the absolute path, or `undefined` when no registry is mounted or it holds no such Workspace.
 */
function workspacePathOf(ctx: Context, workspaceId: string): string | undefined {
  const registry: { get(id: string): { readonly path: string } | undefined } | undefined = ctx.get('workspaceRegistry')
  return registry?.get(workspaceId)?.path
}

/**
 * Whether the caller's tenant space holds one addressed Session. A live Session
 * answers from its own header; a cold one is read through the tenant-narrowed
 * Session index, which already refuses a Session outside the caller's spaces.
 * @param ctx - Host context carrying the Session registry and Session index.
 * @param scope - published tenant scope.
 * @param sessionId - Session identity one Remote call addresses.
 * @returns true when the caller may address that Session.
 */
async function admitsSessionId(ctx: Context, scope: TenantScope, sessionId: SessionId): Promise<boolean> {
  const header = liveSessionHeader(ctx, sessionId)
  if (header !== undefined) return admitsSession(scope, header)
  // The Session index is a service this plugin replaces, so the declared `inject`
  // list cannot type it.
  const index: Pick<SessionQueryEngine, 'observeSession'> | undefined = ctx.get('sessionQuery')
  if (index === undefined) return false
  try {
    const observation = await index.observeSession(sessionId)
    try {
      return admitsSession(scope, observation.header)
    } finally {
      observation[Symbol.dispose]()
    }
  } catch (error: unknown) {
    // A Session the caller's own index cannot open — absent, unreadable, or
    // withheld by another tenant — names nothing the caller may address.
    void error
    return false
  }
}

/**
 * Fetch routes that describe the shared Host rather than the requesting tenant's
 * space. The deliverable host route returns the machine's name and desktop
 * capabilities, which belong to whoever operates the Host.
 */
const HOST_ATTRIBUTE_ROUTES = new Set(['/api/present.host'])

/**
 * The URL one HTTP request or WebSocket upgrade names, resolved against a placeholder origin.
 * @param carrier - HTTP request, WebSocket upgrade, or the request facts admission reads.
 * @returns the parsed request URL.
 */
function urlOf(carrier: { readonly url?: string | undefined }): URL {
  return new URL(carrier.url ?? '/', 'http://dsh.invalid')
}

/**
 * Status for a Fetch request the current tenant may not address, or `undefined`
 * to let the request reach its handler. The Connection dispatches Fetch routes by
 * path once a peer is admitted, so they never pass the Gateway's resource check
 * that every Remote call goes through: whatever a route addresses has to be
 * admitted here instead. Every such route names its Session in the `sessionId`
 * query — the transcript export and Markdown body read that log, the change routes
 * its edit records, the binary upload stages into it — so the parameter is what the
 * fence keys on, and a route added later cannot read another tenant's Session by
 * omission.
 * @param ctx - live plugin context owning the Session registry and read facade.
 * @param scope - tenant filter the Session check runs through.
 * @param request - incoming HTTP request.
 * @returns 404 for a refusal, so a Session the tenant cannot read is
 * indistinguishable from one that does not exist.
 */
async function refusedRoute(ctx: Context, scope: AuthTenantScope, request: IncomingMessage): Promise<number | undefined> {
  const url = urlOf(request)
  if (HOST_ATTRIBUTE_ROUTES.has(url.pathname)) {
    const tenant = currentTenant()
    return tenant === undefined || subjectOf(tenant).admin ? undefined : 404
  }
  const sessionId = url.searchParams.get('sessionId')
  // An absent id is the handler's own validation failure, not a disclosure here.
  if (sessionId === null || sessionId === '') return undefined
  return await admitsSessionId(ctx, scope, SessionId(sessionId)) ? undefined : 404
}

/**
 * Whether one argument key addresses a Session the call reads or writes.
 * @param key - argument or nested field name.
 * @returns true for a Session locator.
 */
function namesSession(key: string): boolean {
  return key === 'session' || key.endsWith('sessionid') || key.endsWith('session_id')
}

/**
 * Whether one argument key addresses a filesystem location.
 * @param key - argument or nested field name, compared case-insensitively.
 * @returns true for a path locator.
 */
function namesPath(key: string): boolean {
  return key === 'path' || key === 'file_path' || key === 'filepath' || key === 'directory' || key === 'dir'
}

/**
 * Collect the string values addressing a resource from a call's wire arguments.
 * Endpoints whose parameter is a plain string rather than a declared Host lookup
 * resource never appear in `call.resources`, so their locator has to be read from
 * the arguments themselves before the method runs.
 * @param args - validated arguments, keyed by wire name.
 * @param matches - whether a field name addresses the resource.
 * @param depth - nesting already descended; stops before the fourth level.
 * @returns every matching string, in declaration order.
 */
function locatedValues(args: Readonly<Record<string, unknown>>, matches: (key: string) => boolean, depth = 0): string[] {
  const found: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const field = key.toLowerCase()
    if (typeof value === 'string') {
      if (matches(field)) found.push(value)
      continue
    }
    if (depth < 2 && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      found.push(...locatedValues(value as Readonly<Record<string, unknown>>, matches, depth + 1))
    }
  }
  return found
}

/** Ensure the tenant's per-user root directory exists, creating it on first use. */
function ensureTenantRoot(tenantId: string): string {
  const root = tenantUserRoot(tenantId)
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  return root
}

/**
 * A tenant directory name is an untrusted OAuth claim used directly as one path
 * segment under `$DSH_HOME/users`, so it may carry no path separator and stays
 * bounded in length. A real display name may contain a space — Feishu renders
 * `englishName` as `YANG YUFENG` — so a space is admitted rather than forcing a
 * `userId` fallback that orphans an existing tenant root. The whole-segment
 * traversal steps `.` and `..` are rejected on top of this shape, since a
 * separator-free name cannot otherwise escape `users/`.
 */
const TENANT_SEGMENT = /^[A-Za-z0-9. _-]{1,64}$/

/** Record file binding each tenant directory name to the identity that claimed it: `$DSH_HOME/.tenants.json`. */
function claimsFile(): string {
  return dshHomePath('.tenants.json')
}

/** One tenant directory name bound to the provider identity that claimed it. */
interface TenantClaim {
  readonly appId?: string
  readonly tenantKey?: string
  readonly selection?: ReturnType<Context['modelPreferences']['current']>
  readonly name: string
  readonly provider: string
  readonly userId: string
  /** Directory metadata, not a key for claiming another account's files. */
  readonly employeeId?: string
}

/** Structural check for one claim read back from disk. */
function isTenantClaim(value: unknown): value is TenantClaim {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.name === 'string' && typeof entry.provider === 'string'
    && typeof entry.userId === 'string'
    && ((entry.appId === undefined && entry.tenantKey === undefined)
      || (typeof entry.appId === 'string' && !!entry.appId && typeof entry.tenantKey === 'string' && !!entry.tenantKey))
    && (entry.employeeId === undefined || typeof entry.employeeId === 'string')
}

/**
 * Fold a directory name for claim lookup, as the platform filesystem compares segments.
 * @param name - tenant directory name.
 * @returns the lowercase spelling where the platform filesystem ignores case.
 */
export function claimKey(name: string): string {
  return CASE_INSENSITIVE_SEGMENTS ? name.toLowerCase() : name
}

/**
 * Claims taken so far, keyed by folded directory name. The Host is one process and every
 * resolution is synchronous, so no request can observe a half-applied claim.
 */
let claimIndex: Map<string, TenantClaim> | undefined

/**
 * Read every persisted claim, at most once per process.
 * @returns the claims, keyed by folded directory name.
 */
function claimLookup(): Map<string, TenantClaim> {
  if (claimIndex !== undefined) return claimIndex
  const loaded = new Map<string, TenantClaim>()
  try {
    const parsed: unknown = JSON.parse(readFileSync(claimsFile(), 'utf8'))
    if (!Array.isArray(parsed) || !parsed.every(isTenantClaim)) throw new Error('Invalid tenant directory records')
    for (const entry of parsed) {
      if (loaded.has(claimKey(entry.name))) throw new Error('Duplicate tenant directory records')
      loaded.set(claimKey(entry.name), entry)
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  claimIndex = loaded
  return loaded
}

/**
 * Bind one directory name to the identity resolving to it and persist the table.
 * @param name - directory name the identity takes.
 * @param user - identity that owns it.
 */
function recordClaim(name: string, user: GateIdentity): void {
  const employeeId = user.employeeId?.trim()
  persistClaim({ ...claimLookup().get(claimKey(name)), name, provider: user.provider, userId: user.userId,
    ...(user.appId && user.tenantKey ? { appId: user.appId, tenantKey: user.tenantKey } : {}), ...(employeeId ? { employeeId } : {}) })
}

function persistClaim(claim: TenantClaim): void {
  const claims = new Map(claimLookup())
  claims.set(claimKey(claim.name), claim)
  const file = claimsFile()
  writeFileSync(`${file}.tmp`, JSON.stringify([...claims.values()], null, 2), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  claimIndex = claims
}

function personalClaim(): TenantClaim | undefined {
  const tenant = currentTenant()
  if (!tenant) return undefined
  const claim = claimLookup().get(claimKey(tenant.tenantId))
  return claim?.provider === tenant.user.provider && claim.userId === tenant.user.userId ? claim : undefined
}

const modelPreferences: Context['modelPreferences'] = {
  current() {
    const route = personalClaim()?.selection
    if (route && typeof route.provider === 'string' && route.provider && typeof route.model === 'string' && route.model
      && (route.reasoningEffort === undefined || typeof route.reasoningEffort === 'string')) return route
    return undefined
  },
  save({ provider, model, reasoningEffort }) {
    const claim = personalClaim()
    if (!claim) throw new RemoteError('gateway/bad-request', 'A verified tenant is required to save a model.', {})
    persistClaim({ ...claim, selection: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } })
  },
}

/**
 * Directory name derived from an identity that is reachable by no other identity, used
 * when every name the identity presents already belongs to someone else.
 * @param user - identity read from a request's cookie.
 * @returns a tenant directory name no second identity resolves to.
 */
function reservedSegment(user: GateIdentity): string {
  const digest = createHash('sha256').update(`${user.provider}\u0000${user.userId}`).digest('hex')
  return `tenant-${digest.slice(0, 16)}`
}

/**
 * Name the tenant directory one identity works under. A display name is editable at the
 * identity provider, so it grants a directory only while no other identity holds it: the
 * first identity to claim a name keeps that directory across its later renames, and an
 * identity arriving at a claimed name of someone else is resolved to a directory of its
 * own instead of the holder's. An identity that presents any usable name always gets one,
 * because resolving to none would place it outside every tenant fence.
 * @param user - identity read from a request's cookie, role included.
 * @returns the tenant directory name, or `undefined` when the identity names none.
 */
function tenantIdOf(user: GateIdentity): string | undefined {
  const segment = (value: string | undefined): string | undefined => {
    const name = value?.trim()
    if (name === undefined || name === '' || !TENANT_SEGMENT.test(name)) return undefined
    if (name === '.' || name === '..') return undefined
    return name
  }
  const claims = claimLookup()
  const english = segment(user.englishName)
  const reuse = [...claims.values()].find(claim => claim.provider === user.provider && claim.userId === user.userId
    && (!claim.appId || claim.appId === user.appId) && (!claim.tenantKey || claim.tenantKey === user.tenantKey))
  if (reuse !== undefined) {
    if (user.appId && !reuse.appId) recordClaim(reuse.name, user)
    return reuse.name
  }
  const own = english ?? segment(user.userId)
  for (const candidate of [own, segment(user.userId), reservedSegment(user)]) {
    if (candidate === undefined || claims.has(claimKey(candidate)) || existsSync(tenantUserRoot(candidate))) continue
    recordClaim(candidate, user)
    return candidate
  }
  return undefined
}

/**
 * Build the tenant context one authenticated identity works under.
 * @param user - identity the gate resolved for a request, role included.
 * @returns the context, or `undefined` when the identity names no usable tenant.
 */
function contextOf(user: GateIdentity): TenantContext | undefined {
  const tenantId = tenantIdOf(user)
  return tenantId === undefined ? undefined : claimedContext(tenantId, user)
}

/** Build the same access scope for a request or a previously verified directory claim. */
function claimedContext(tenantId: string, user: GateIdentity): TenantContext {
  return {
    tenantId,
    userRoot: ensureTenantRoot(tenantId),
    sharedRoot: sharedDir(),
    role: user.role,
    user,
    shares: approvedShares(tenantId),
  }
}

/**
 * Read the tenant context one request's operator names, through the gate's identity seam.
 * @param ctx - plugin context carrying the identity seam; a Host without the gate names no operator.
 * @param request - HTTP request or WebSocket upgrade carrying the identity cookie.
 * @returns the context, or `undefined` for a request that names no usable tenant.
 */
function contextOfRequest(ctx: Context, request: IncomingMessage): TenantContext | undefined {
  const user = ctx.authIdentity?.userOf(request)
  return user === undefined ? undefined : contextOf(user)
}

/**
 * Resume an opened Remote stream inside one tenant's context.
 * The WebSocket carrier runs a stream outside any HTTP request, so without
 * this every tenant filter sees no tenant and passes everything through.
 * @param context - tenant the stream's upgrade request identifies.
 * @param source - the stream the Remote method produced.
 * @returns the same items, produced under `context`.
 */
async function* iterateWithin(context: TenantContext, source: AsyncIterable<unknown>): AsyncIterable<unknown> {
  const iterator = source[Symbol.asyncIterator]()
  try {
    for (;;) {
      const step = await tenantAls.run(context, () => iterator.next())
      if (step.done === true) return
      yield step.value
    }
  } finally {
    // Cancellation must reach the wrapped stream so it releases its own sources.
    await iterator.return?.()
  }
}

/**
 * Tools whose child processes read files directly: the two shell tools, the
 * persistent-terminal entry points that launch or drive one, and the PTC program
 * executor, whose process imports `node:fs` (or a Python equivalent) without
 * entering `ctx.fs`. The platform sandbox denies only writes, so the tenant read
 * fence cannot cover any of them.
 */
const CHILD_PROCESS_TOOLS = new Set(['bash', 'pwsh', 'terminal_open', 'terminal_send', 'run_code'])

/**
 * Remote namespaces that act on the Host rather than on a Tenant-owned Session or
 * Workspace, so no resource names them and the Gateway's resource check passes
 * them through. A browser connection is the owner principal, which every policy
 * short-circuits, so without a role check one member could rewrite the Host's
 * settings, read or sign out its platform account, or open a terminal — whose
 * process reads files outside `ctx.fs` exactly like the {@link CHILD_PROCESS_TOOLS}.
 * The plugin namespaces install or enable code the Host runs for every tenant, and
 * `credentials` holds the platform account's own authorizations, so naming a
 * bundle from a member's browser would hand them the Host rather than their space.
 */
const HOST_WIDE_NAMESPACES = new Set([
  'settings', 'terminal', 'account',
  'pluginManager', 'pluginMarket', 'pluginInventory', 'pluginRegistryProbe', 'mcpManager', 'credentials',
  // A dynamic plugin runs its own code inside the Host process, so it reads every
  // tenant's files without ever asking `ctx.fs` — the filesystem fence cannot see
  // it. Listing and invoking that runner therefore changes the Host every tenant
  // executes on, exactly like installing a bundle does.
  'dynamicCordisRunner',
])

/**
 * Read-only endpoints within {@link HOST_WIDE_NAMESPACES} that a member may call. Browsing which
 * bundles the Host runs carries no tenant content, and the bundle page is where a connector account
 * offers its Connect button: the enterprise data gateway authorizes each member's own grant there,
 * so refusing the read turns the shared gateway into an administrator-only connector. Every writing
 * endpoint in the same namespaces — install, enable, remove, update, registry changes — stays refused.
 */
const HOST_WIDE_READ_ENDPOINTS = new Set([
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/readBundleDetail',
])

/**
 * Tools that change the Host every tenant runs on instead of one tenant's space.
 * Installing a bundle runs its code in the Host process and in each tenant's
 * sessions, and its per-call approval is granted by the calling member's own
 * browser, so a member could give themselves the whole Host.
 */
const HOST_WIDE_TOOLS = new Set(['plugin_manager'])

/**
 * Argument keys naming a path a tool reaches outside `ctx.fs`: `grep` and `glob`
 * hand their `path` to a ripgrep process, and `lsp` answers from a language
 * server that reads the file itself. The filesystem fence never sees either.
 * Shell tools are denied to members outright, so their `cwd` needs no entry.
 */
const PATH_ARGUMENT_KEYS = ['path', 'file_path'] as const

/**
 * Tools whose reads leave `ctx.fs` for a whole subtree: `grep` and `glob` hand the
 * search to a ripgrep process, and `lsp` answers from a language server that walks
 * the tree itself. No per-path fence sees what they read, so the directory they
 * start from has to be judged on its own.
 */
const TREE_READ_TOOLS = new Set(['grep', 'glob', 'lsp'])

/**
 * Refuse a subtree search whose starting directory hides another member's private
 * work area. {@link access} grants a shared space and its `work` container as
 * wholes, but the areas under `work/<name>` belong to one member each: a search
 * started at the space or at `work` walks into them without ever naming one, which
 * is exactly what a per-path check cannot catch. An administrator holds every work
 * area outright, so no such search escapes for one.
 * @param args - the tool's parsed arguments, whose path may name the start.
 * @param subject - the spaces the caller holds.
 * @param workRoot - the directory a search with no path starts from.
 * @returns the offending starting directory, or `undefined` when it hides nothing.
 */
function escapingSearchRoot(args: unknown, subject: SpaceSubject, workRoot: string): string | undefined {
  if (subject.admin) return undefined
  const named = typeof args === 'object' && args !== null
    ? PATH_ARGUMENT_KEYS.map(key => (args as Record<string, unknown>)[key]).find(value => typeof value === 'string' && value !== '')
    : undefined
  const start = resolve(workRoot, typeof named === 'string' ? named : '.')
  const segments = segmentsUnder(subject.sharedRoot, start)
  if (segments === undefined) return undefined
  const holdsWorkAreas = segments.length <= 1 || (segments.length === 2 && sameName(segments[1], SHARED_WORK_ROOT))
  return holdsWorkAreas ? start : undefined
}

/**
 * Find a path argument that escapes the caller's tenant spaces. Consults the same
 * {@link access} verdict the filesystem fence uses, so no second rule is added. A
 * non-object payload or a path that stays inside is left to the tool. Relative
 * values resolve against `workRoot` — the directory the tool actually runs in,
 * which is the Session's own cwd and may sit inside a shared space.
 * @param args - the tool's parsed arguments; the tool validates its own schema.
 * @param subject - the spaces the path must stay inside.
 * @param workRoot - the absolute directory relative values execute under.
 * @returns the offending path value, or `undefined` when none escapes.
 */
function escapingPathArgument(args: unknown, subject: SpaceSubject, workRoot: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const record = args as Record<string, unknown>
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = record[key]
    if (typeof value !== 'string' || value === '') continue
    if (access(resolve(workRoot, value), subject) === 'deny') return value
  }
  return undefined
}

/**
 * The member a shared-space working area belongs to, read from the `work/<name>`
 * level of the path. A session based there has no request tenant of its own, yet
 * the files it may read are exactly that member's, so the name in the path carries
 * the attribution. A space root and the bare `work` container name no member and
 * stay unattributed: they hold areas belonging to several.
 * @param path - absolute execution-world path.
 * @returns the member name, or `undefined` when the path is not one member's area.
 */
export function workAreaOwner(path: string): string | undefined {
  const segments = segmentsUnder(sharedDir(), path)
  if (segments === undefined || segments.length < 3 || !sameName(segments[1], SHARED_WORK_ROOT)) return undefined
  return segments[2]
}

/**
 * Attribute a tool call that runs with no request tenant — a scheduled firing, a
 * Host resume, a background continuation — to the tenant whose root holds the
 * Session's cwd, the way the filesystem fence attributes lost-context reads and
 * the gateway plugin names its mount tenant. A detached start cannot regain the
 * request's role, so the owner is policed at member standing: even an
 * administrator's scheduled task keeps no shell or non-allowlisted MCP tool.
 * @param cwd - the Session's working directory, absent when the call runs no Session.
 * @returns the spaces to police the call against, or `undefined` when no tenant root holds `cwd`.
 */
function detachedSubject(cwd: string | undefined): SpaceSubject | undefined {
  if (cwd === undefined) return undefined
  const owner = tenantOwnerOf(cwd) ?? workAreaOwner(cwd)
  if (owner === undefined) return undefined
  return {
    userRoot: tenantUserRoot(owner),
    sharedRoot: sharedDir(),
    admin: false,
    tenantId: owner,
    shares: approvedShares(owner),
  }
}

/* ── Directory picker ───────────────────────────────────────────────────── */

/**
 * Refuse a browse primitive that reached the picker with no tenant context. This
 * plugin stays mounted unless `DSH_MULTI_TENANT=false`, where the gate turns away any
 * request that names nobody, so an unnamed stack means the sign-in lapsed or an
 * OAuth channel is missing — never a single-user Host. Serving the stock backend
 * here would hand the Host's whole filesystem to that request.
 * @param code - the seam failure code of the refusing verb.
 * @param verb - the refused browse primitive, for the operator-facing report.
 * @param path - the path the call was about.
 * @returns the typed failure for the picker seam.
 */
function unnamed(code: DirectoryPickerErrorCode, verb: string, path: string): DirectoryPickerError {
  return new DirectoryPickerError(code, path, `cannot ${verb} "${path}": no tenant is signed in`)
}

/**
 * The `ctx.directoryPicker` browse implementation scoped to the browsing
 * tenant: the stock {@link BrowseDirectoryPicker} capability wrapped with a
 * tenant-root fence, so an authenticated tenant's in-app picker is rooted at
 * `$DSH_HOME/users/<tenantId>/` — the listing's home anchor pins the dialog's
 * breadcrumb there, and listings or folder creation outside that root are
 * refused. A request that names no tenant is refused outright
 * ({@link unnamed}); under this plugin's multi-tenant wiring no request is a
 * single-user Host.
 */
class TenantBrowsePicker extends BrowseDirectoryPicker {
  private readonly stock: DirectoryPickerBrowseCapability
  private tenantCapability: DirectoryPickerBrowseCapability | undefined

  /**
   * @param ctx - Host context the stock backend registers under.
   * @param config - stock browse configuration (maxEntries).
   */
  constructor(ctx: Context, config: DirectoryPickerBrowseConfig) {
    super(ctx, config)
    const capability = super.capability()
    if (capability.kind !== 'browse') {
      throw new Error('TenantBrowsePicker wraps the browse capability; the stock backend served otherwise')
    }
    this.stock = capability
  }

  /**
   * The tenant-scoped browse capability.
   * @returns the stable wrapped capability object.
   */
  override capability(): DirectoryPickerBrowseCapability {
    this.tenantCapability ??= {
      kind: 'browse',
      list: (path, signal) => this.tenantList(path, signal),
      createDirectory: (path, name) => this.tenantCreateDirectory(path, name),
    }
    return this.tenantCapability
  }

  /**
   * List one level, fenced to the tenant's own root plus the shared spaces this
   * tenant can see. The home anchor stays the tenant root and the listing is
   * marked `pathReadOnly`, so the browse picker hides its typing affordance:
   * a tenant can only reach inside their own tree through rows the backend
   * actually listed, and no `shared` shortcut is mounted (creating a workspace
   * outside the tenant root is refused by `fenceOwn`, so surfacing it here
   * would only invite a dead end). When an application reaches a shared path
   * via another flow, listing it shows only the spaces shared with this tenant,
   * and each space's `work` root holds one directory per member — a member
   * sees only their own, a space administrator sees every one. Reaching a
   * space provisions the caller's own working area inside it.
   * @param path - absolute directory to list; absent lists the tenant root.
   * @param signal - caller lifetime, forwarded to the stock backend.
   * @returns the stock listing pinned to the tenant root with typing disabled.
   */
  private async tenantList(path: string | undefined, signal: AbortSignal | undefined): Promise<DirectoryListing> {
    const tenant = currentTenant()
    if (tenant === undefined) throw unnamed('directory-unreadable', 'browse', path ?? '')
    const root = tenantUserRoot(tenant.tenantId)
    const shared = sharedDir()
    const visible = new Set(tenant.shares.map(share => share.name))
    if (path === undefined) {
      const listing = await this.stock.list(root, signal)
      return { ...listing, home: root, pathReadOnly: true }
    }
    const target = this.fence(path, tenant, root, shared, visible, 'directory-unreadable')
    const location = locateShared(target, shared)
    if (location !== undefined) this.ensureWorkArea(join(shared, location.space), tenant.tenantId)
    const listing = await this.stock.list(target, signal)
    if (isWithin(target, root)) return { ...listing, home: root, pathReadOnly: true }
    if (target === shared) {
      return {
        ...listing,
        home: root,
        pathReadOnly: true,
        entries: listing.entries.filter(entry => visible.has(basename(entry.path))),
      }
    }
    if (location !== undefined && location.underWork && location.workOwner === undefined
      && !this.isSpaceAdmin(tenant, location.space)) {
      return {
        ...listing,
        home: root,
        pathReadOnly: true,
        entries: listing.entries.filter(entry => basename(entry.path) === tenant.tenantId),
      }
    }
    return { ...listing, home: root, pathReadOnly: true }
  }

  /**
   * Create one child directory, fenced to the tenant's own root: shared spaces
   * are published through `share_request`, never through the picker.
   * @param path - absolute existing parent directory.
   * @param name - single non-blank path segment.
   * @returns the created directory's absolute path.
   */
  private tenantCreateDirectory(path: string, name: string): Promise<string> {
    const tenant = currentTenant()
    if (tenant === undefined) throw unnamed('directory-create-failed', 'create in', path)
    const root = tenantUserRoot(tenant.tenantId)
    return this.stock.createDirectory(this.fenceOwn(path, root, 'directory-create-failed'), name)
  }

  /**
   * Resolve `path` under the tenant's own root, refusing everything else.
   * @param path - the operator-supplied path.
   * @param root - the tenant's own browsing root.
   * @param code - the seam failure code of the refusing verb.
   * @returns the resolved path for the stock backend.
   */
  private fenceOwn(path: string, root: string, code: DirectoryPickerErrorCode): string {
    if (!fullyQualified(path)) {
      throw new DirectoryPickerError(code, path, `cannot use "${path}": not a fully qualified path`)
    }
    const target = resolve(path)
    if (isWithin(target, root)) return target
    throw new DirectoryPickerError(code, path, `cannot open "${path}": only directories under ${root} are selectable`)
  }

  /**
   * Resolve a browse path under the tenant root or a shared space this tenant
   * can see. Inside a space, a member reaches the `work` container and their own
   * working area but never another member's; a space or global administrator
   * reaches every working area. Every other location is refused.
   * @param path - the operator-supplied path.
   * @param tenant - the calling tenant, for its spaces and administrator standing.
   * @param root - the tenant's own browsing root.
   * @param shared - the shared directory holding approved spaces.
   * @param visible - names of the shared spaces visible to this tenant.
   * @param code - the seam failure code of the refusing verb.
   * @returns the resolved path for the stock backend.
   */
  private fence(
    path: string, tenant: TenantContext, root: string, shared: string, visible: ReadonlySet<string>, code: DirectoryPickerErrorCode,
  ): string {
    if (!fullyQualified(path)) {
      throw new DirectoryPickerError(code, path, `cannot use "${path}": not a fully qualified path`)
    }
    const target = resolve(path)
    if (isWithin(target, root)) return target
    if (isWithin(target, shared)) {
      const location = locateShared(target, shared)
      if (location === undefined) return shared
      if (visible.has(location.space)
        && (this.isSpaceAdmin(tenant, location.space)
          || !location.underWork
          || location.workOwner === undefined
          || location.workOwner === tenant.tenantId)) return target
    }
    throw new DirectoryPickerError(code, path, `cannot open "${path}": only your own directories and shared spaces are selectable`)
  }

  /** Whether the tenant holds administrator standing on one shared space. */
  private isSpaceAdmin(tenant: TenantContext, spaceName: string): boolean {
    return tenant.role === 'admin' || tenant.shares.find(share => sameName(share.name, spaceName))?.admin === true
  }

  /** Provision the caller's personal working area inside one shared space. */
  private ensureWorkArea(spacePath: string, tenantId: string): void {
    const own = join(spacePath, SHARED_WORK_ROOT, tenantId)
    if (!existsSync(own)) mkdirSync(own, { recursive: true })
  }
}

/* ── Tenant scope seam ──────────────────────────────────────────────────── */

/**
 * The operator identity a tenant request runs as, narrowed to what a consumer
 * displays or attributes; a deployment may name neither field.
 */
interface TenantUser {
  /** Stable user identifier, when the deployment provides one. */
  readonly userId?: string
  /** Human-readable name, when the deployment provides one. */
  readonly displayName?: string
}

/**
 * Decides which execution-world paths the current caller may see.
 *
 * A provider answers from the request context on the calling stack, so a list
 * filter asks once per row while that request's context is current. A Host that
 * mounts no provider leaves every list unfiltered and names no current tenant,
 * which is the single-user behavior; the {@link TenantScope.tenantId},
 * {@link TenantScope.ownerOf} and {@link TenantScope.currentUser} defaults
 * express exactly that.
 */
export abstract class TenantScope extends Service {
  /** @param ctx - owning Host plugin Context. */
  constructor(ctx: Context) {
    super(ctx, 'tenantScope')
  }

  /**
   * Decide whether the calling request may see one path.
   * @param path - absolute execution-world path of a Session cwd or Workspace root.
   * @returns true when the caller's tenant holds that path.
   */
  abstract visible(path: string): boolean

  /**
   * Name the tenant the calling request belongs to.
   * A multi-tenant provider answers from its request context; the default names
   * none, which is the single-user behavior a Host without a provider expects.
   * @returns the current tenant id, or `undefined` when no tenant is current.
   */
  tenantId(): string | undefined {
    return undefined
  }

  /**
   * Name the tenant that owns a path, whether or not a request context is current.
   * A background continuation that lost its request context still needs this to
   * decide whether a foreign path belongs to some tenant (withhold) or to nobody
   * (leave alone). The default names none, which is the single-user answer.
   * @param _path - absolute execution-world path, such as a Session cwd.
   * @returns the owning tenant id, or `undefined` when the path sits outside every tenant root.
   */
  ownerOf(_path: string): string | undefined {
    return undefined
  }

  /**
   * Identify the operator the calling request runs as, for decision attribution.
   * @returns the current operator's identity, or `undefined` when no user is current.
   */
  currentUser(): TenantUser | undefined {
    return undefined
  }
}

/**
 * Answer the tenant scope seam from the request's own tenant context: a path is
 * visible when the spaces classify it as readable, which covers the tenant's
 * own root and the shared directory, and nothing else.
 */
class AuthTenantScope extends TenantScope {
  /**
   * Whether the "no request tenant while filtering" condition has already been
   * logged. Later hits repeat the same misconfiguration, so one report per
   * plugin instance carries.
   */
  private contextLossReported = false

  visible(path: string): boolean {
    const root = resolve(path)
    const tenant = currentTenant()
    if (tenant !== undefined) return access(root, subjectOf(tenant)) !== 'deny'
    // Only a tenant-capable Host reaches this with no current tenant: a background
    // continuation, a subagent, or a Session reference resolved off the calling
    // stack. A workspace outside `$DSH_HOME/users` belongs to no tenant, so it
    // stays readable — as does the shared space, which sits there. A path inside
    // any tenant's own root stays withheld, so a lost request context cannot turn
    // into that tenant's Session list.
    const owner = tenantOwnerOf(root)
    if (owner !== undefined) {
      if (!this.contextLossReported) {
        this.contextLossReported = true
        this.ctx.logger.warn(
          'auth-tenant: withheld a tenant-owned Session because the caller carries no request tenant; a background job or scheduled run must re-establish its tenant context at its execution entry',
          { withheldRoot: root, tenant: owner },
        )
      }
      return false
    }
    return true
  }

  override tenantId(): string | undefined {
    return currentTenant()?.tenantId
  }

  override ownerOf(path: string): string | undefined {
    return tenantOwnerOf(path)
  }

  override currentUser(): TenantUser | undefined {
    const user = currentTenant()?.user
    if (user === undefined) return undefined
    return user.displayName === undefined
      ? { userId: user.userId }
      : { userId: user.userId, displayName: user.displayName }
  }
}

/* ── Tenant-scoped filesystem ──────────────────────────────────────────── */

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Tenant scope of the request in flight; absent when this plugin is not mounted. */
    tenantScope?: TenantScope
  }
}

/**
 * The mutation face of the base backend that {@link TenantFileSystem} narrows.
 * Parameter and result types are read back from it so the tenant fence adds no
 * vocabulary of its own to the filesystem contract.
 */
type TenantWrites = Pick<SandboxedFileSystem, 'writeText' | 'editText' | 'patchText' | 'deleteFile' | 'moveFile'>

/**
 * `ctx.fs` narrowed to the caller's tenant spaces — the plugin's single file
 * plane enforcement. It extends the base sandboxed filesystem, keeping that
 * backend's own containment on every mutation, and adds the two fences the base
 * cannot know about: a read of a path the caller may not see reports as absent,
 * and a write to a path the caller may not write is refused. The base leaves a
 * mutation to a session whose sandbox mode the preset switched to
 * `danger-full-access` and permits reads everywhere, so without both fences a
 * member could overwrite a sibling tenant's files through the file tools.
 *
 * The verdict is the same {@link access} the session filter consults, so one
 * rule governs every plane. A call with no tenant (a single-user host) keeps
 * full access; a lost context may still not reach a path under a tenant root.
 */
export class TenantFileSystem extends SandboxedFileSystem {
  /** Refuse a read of a path the current caller may not see. */
  private assertReadable(key: string): void {
    const tenant = currentTenant()
    if (tenant !== undefined) {
      if (access(key, subjectOf(tenant)) === 'deny') {
        // Report an out-of-tenant path as absent rather than as a distinct
        // denial: the read is still refused, sibling spaces' existence stays
        // undisclosed, and upward workspace-root discovery (agent-instructions
        // treats only `FS_NOT_FOUND` as absent) stops at the tenant root instead
        // of throwing when it probes a parent directory.
        throw new FsError(`cannot read "${key}": not found`, 'FS_NOT_FOUND')
      }
      return
    }
    // No request tenant on the stack: a path under any tenant root cannot be
    // attributed to this caller, so withhold it rather than leak a sibling. The
    // per-member areas inside a shared space sit outside `users` yet name their
    // owner just as firmly, and the space's share ledger — the thing that would
    // decide this caller's standing in it — lives in the context that is gone.
    if (tenantOwnerOf(key) !== undefined || workAreaOwner(key) !== undefined) {
      throw new FsError(`cannot read "${key}": no tenant context on this call`, 'FS_SANDBOX_DENIED')
    }
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const target = await super.resolve(path, opts)
    this.assertReadable(target.targetKey)
    return target
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    this.assertReadable(target.targetKey)
    return super.stat(target, signal)
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    this.assertReadable(resolve(opts?.cwd ?? process.cwd(), path))
    return super.lstat(path, opts, signal)
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.assertReadable(target.targetKey)
    return super.readText(target, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.assertReadable(target.targetKey)
    return super.streamText(target, signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    this.assertReadable(target.targetKey)
    return super.readBytes(target, signal, maxBytes)
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.assertReadable(target.targetKey)
    return super.readByteRange(target, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.assertReadable(target.targetKey)
    return super.listDir(target, signal)
  }

  /**
   * Refuse a mutation the current caller may not write.
   *
   * The base backend only fences against the session's sandbox policy, which a
   * permission preset can widen to `danger-full-access` — under that mode it
   * delegates unfenced. Judging the canonical target keeps the verdict on the
   * same {@link access} rule the read fence uses: a path the caller may only
   * read, or may not see at all, is not writable.
   * @param key - canonical path the mutation would land on.
   * @throws {FsError} `FS_SANDBOX_DENIED` when the path lies outside the
   *   caller's writable tenant space.
   */
  private assertWritable(key: string): void {
    const tenant = currentTenant()
    if (tenant !== undefined) {
      if (access(key, subjectOf(tenant)) !== 'write') {
        throw new FsError(`cannot write "${key}": outside your tenant space`, 'FS_SANDBOX_DENIED')
      }
      return
    }
    // As with the read fence, an unattributable call may not mutate a tenant's
    // files or shared content without the caller’s current permissions.
    if (tenantOwnerOf(key) !== undefined || isWithin(key, sharedDir())) {
      throw new FsError(`cannot write "${key}": no tenant context on this call`, 'FS_SANDBOX_DENIED')
    }
  }

  override writeText(...args: Parameters<TenantWrites['writeText']>): ReturnType<TenantWrites['writeText']> {
    this.assertWritable(args[0].targetKey)
    return super.writeText(...args)
  }

  override editText(...args: Parameters<TenantWrites['editText']>): ReturnType<TenantWrites['editText']> {
    this.assertWritable(args[0].targetKey)
    return super.editText(...args)
  }

  override patchText(...args: Parameters<TenantWrites['patchText']>): ReturnType<TenantWrites['patchText']> {
    this.assertWritable(args[0].targetKey)
    return super.patchText(...args)
  }

  override deleteFile(...args: Parameters<TenantWrites['deleteFile']>): ReturnType<TenantWrites['deleteFile']> {
    this.assertWritable(args[0].targetKey)
    return super.deleteFile(...args)
  }

  /**
   * Move one file, fenced on both ends: reading the source and writing the
   * destination are separate grants, and a destination outside the caller's
   * writable space would publish a sibling's content under the caller's control.
   * @param args - source and destination targets, then the move options.
   * @returns the base backend's move outcome.
   */
  override moveFile(...args: Parameters<TenantWrites['moveFile']>): ReturnType<TenantWrites['moveFile']> {
    this.assertWritable(args[0].targetKey)
    this.assertWritable(args[1].targetKey)
    return super.moveFile(...args)
  }
}

/* ── Tenant-scoped session query ───────────────────────────────────────── */

/**
 * Session query provider narrowed to the caller's tenant spaces.
 *
 * The narrowing belongs here rather than in the callers because a Remote client
 * names Sessions by id on several independent surfaces — the Session page and its
 * events, `/export`, lineage traces, reference resolution, and deliverable focus —
 * and one provider covers them. Session search is not among them: it answers from
 * the index, and the Session controller filters those hits against the visible
 * list it builds itself.
 *
 * A refusal is the engine's own not-found, so it never reports whether the
 * Session exists. The scope answers from the request context, and this engine
 * injects it, so it only runs where the isolation plugin provides one.
 */
class TenantSessionQueryEngine extends SqliteSessionQueryEngine {
  /** The fence reads answer from `tenantScope`, so this scope has to inject it. */
  static override inject = ['sessions', 'sessionProjections', 'tenantScope']

  /**
   * List the Session corpus visible to the caller.
   * @param signal - cancellation for the persistence listing.
   * @returns the tenant's Session records, still newest-first.
   */
  override async listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
    const records = await super.listSessions(signal)
    return records.filter(record => this.visible(record.header))
  }

  /**
   * Observe one Session, refusing one outside the caller's spaces.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and projection selection for this read.
   * @returns a caller-owned observation lease.
   * @throws SessionQueryError with `SESSION_QUERY_SESSION_NOT_FOUND` when the Session is outside the caller's spaces.
   */
  override async observeSession(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    const observation = await super.observeSession(sessionId, options)
    if (this.visible(observation.header)) return observation
    observation[Symbol.dispose]()
    throw notFound(sessionId)
  }

  /**
   * Read one complete Session log for export, refusing one outside the caller's spaces.
   * @param sessionId - live or persisted session id to read.
   * @returns the cloned header and complete raw event log.
   * @throws SessionQueryError with `SESSION_QUERY_SESSION_NOT_FOUND` when the Session is outside the caller's spaces.
   */
  override async readSession(sessionId: SessionId): Promise<SessionLogSnapshot> {
    return this.admit(await super.readSession(sessionId), sessionId)
  }

  /**
   * Read one Session's current model surface, refusing one outside the caller's spaces.
   * @param sessionId - live-preferred session id to read.
   * @returns the cloned header, current surface, and capture boundary.
   * @throws SessionQueryError with `SESSION_QUERY_SESSION_NOT_FOUND` when the Session is outside the caller's spaces.
   */
  override async readSurface(sessionId: SessionId): Promise<SessionSurfaceSnapshot> {
    return this.admit(await super.readSurface(sessionId), sessionId)
  }

  /**
   * Read one event window, refusing a Session outside the caller's spaces.
   * @param request - target session/seq and context sizes.
   * @param signal - optional cancellation for persisted source resolution.
   * @returns the cloned target and neighboring events.
   * @throws SessionQueryError with `SESSION_QUERY_SESSION_NOT_FOUND` when the Session is outside the caller's spaces.
   */
  override async readEvent(
    request: SessionEventReadRequest,
    signal?: AbortSignal,
  ): Promise<SessionEventWindow> {
    return this.admit(await super.readEvent(request, signal), request.sessionId)
  }

  /**
   * Trace one Session's known lineage, keeping only the records inside the caller's spaces.
   * @param sessionId - logical session id to trace.
   * @param signal - optional cancellation for the persistence listing.
   * @returns the lineage restricted to the caller's spaces; an ancestor outside them ends the chain as an unresolved parent does.
   * @throws SessionQueryError with `SESSION_QUERY_SESSION_NOT_FOUND` when the Session is outside the caller's spaces.
   */
  override async traceSession(sessionId: SessionId, signal?: AbortSignal): Promise<SessionLineageTrace> {
    const trace = await super.traceSession(sessionId, signal)
    if (!this.visible(trace.target.header)) throw notFound(sessionId)
    const firstHidden = trace.ancestors.findIndex(record => !this.visible(record.header))
    const boundary = firstHidden === -1 ? undefined : trace.ancestors[firstHidden]
    const ancestors = boundary === undefined ? trace.ancestors : trace.ancestors.slice(0, firstHidden)
    const descendants = this.admitDescendants(trace.descendants)
    // A parent outside the caller's spaces reads as absent, so the chain is
    // incomplete for the caller exactly as it is for a parent the log never held:
    // exporting or forking must not follow it into spaces it cannot see.
    if (boundary === undefined) return { ...trace, ancestors, descendants }
    return {
      target: trace.target,
      ancestors,
      descendants,
      complete: false,
      unresolvedParentId: boundary.header.id,
    }
  }

  /** Whether the calling request may see one Session, given its header. */
  private visible(header: SessionHeader): boolean {
    // apply() registers AuthTenantScope before constructing this engine, so an
    // absent scope is a misconfigured Host rather than a single-user one: it
    // withholds everything instead of handing the full corpus to a Host that
    // promised a tenant filter.
    const scope = this.ctx.tenantScope
    return scope !== undefined && admitsSession(scope, header)
  }

  /** Withhold the descendant subtrees outside the caller's spaces. */
  private admitDescendants(nodes: readonly SessionLineageNode[]): SessionLineageNode[] {
    const kept: SessionLineageNode[] = []
    for (const node of nodes) {
      if (!this.visible(node.session.header)) continue
      kept.push({ session: node.session, descendants: this.admitDescendants(node.descendants) })
    }
    return kept
  }

  /** Withhold one resolved read whose Session sits outside the caller's spaces. */
  private admit<Snapshot extends { session: SessionHeader }>(
    snapshot: Snapshot,
    sessionId: SessionId,
  ): Snapshot {
    if (this.visible(snapshot.session)) return snapshot
    throw notFound(sessionId)
  }
}

/** The refusal shared by every narrowed read. */
function notFound(sessionId: SessionId): SessionQueryError {
  return new SessionQueryError(`session ${sessionId} was not found`, 'SESSION_QUERY_SESSION_NOT_FOUND')
}

/* ── Plugin entry ───────────────────────────────────────────────────────── */

export const name = 'auth-tenant'

/** Plugin config: the tenant filesystem, the narrowed Session index, and the browse picker. */
export interface Config {
  /** Values the tenant-narrowed `sessionQuery` row would receive on its own. */
  sessionQuery: SessionQueryConfig
  /** Values the `ctx.fs` provider would receive on its own (path resolution defaults). */
  fs: FsSandboxConfig
  /** Values the tenant browse picker would receive on its own (listing bound). */
  directoryPicker: DirectoryPickerBrowseConfig
}

export const Config: z<Config> = z.object({
  sessionQuery: SqliteSessionQueryEngine.Config.default({ path: ':memory:', openAt: 'never' }),
  fs: SandboxedFileSystem.Config,
  directoryPicker: BrowseDirectoryPicker.Config,
})

/**
 * Services every isolation guard mounts on. Cordis holds activation until each
 * resolves, so a deployment that omits one leaves this entry pending instead of
 * serving without the matching guard; `app-boot` lists it as a required startup
 * entry, which turns that pending state into a failed startup naming the service.
 * `authIdentity` is the request identity every tenant context is read from.
 */
export const inject = ['authIdentity', 'systemPrompt']

/**
 * Multi-tenant isolation plugin.
 * - Propagates tenant context via AsyncLocalStorage
 * - Publishes the tenant scope every list filter and Session-addressed Remote call consults
 * - Serves `ctx.fs` and `sessionQuery` narrowed to the caller's spaces
 * - Publishes tenant identity as durable runtime context
 * - Guards tool execution by role and escaping path arguments
 */
export function apply(ctx: Context, config: Config): void {
  ctx.provide('modelPreferences', modelPreferences)
  const scope = new AuthTenantScope(ctx)
  const gate = ctx.authIdentity
  if (gate) ctx.effect(() => {
    gate.claimSignedUser = (user) => { contextOf(user) }
    gate.claimedTenant = (provider, app, owner) => {
      const matches = [...claimLookup().values()].filter(item => item.provider === provider && item.userId === owner)
      return matches.length === 1 && matches[0]?.appId === app ? matches[0].tenantKey : undefined
    }
    gate.claimedRoot = (provider, userId, onClaim) => {
      const claim = [...claimLookup().values()].find(item => item.provider === provider && item.userId === userId)
      if (!claim || !TENANT_SEGMENT.test(claim.name) || claim.name === '.' || claim.name === '..') return undefined
      if (!onClaim) return ensureTenantRoot(claim.name)
      const context = claimedContext(claim.name, { provider, userId, role: 'member' })
      tenantAls.run(context, onClaim, context.userRoot)
      return context.userRoot
    }
    gate.replyUser = (cwd) => {
      const tenant = currentTenant()
      if (!tenant || !isWithin(resolve(cwd), tenant.userRoot)) return undefined
      return tenant.user
    }
    return () => { delete gate.claimedRoot; delete gate.replyUser; delete gate.claimedTenant; delete gate.claimSignedUser }
  }, 'auth-tenant.claimedRoot()')

  // The stream carrier is what makes a Peer speak for one member: it answers the
  // approval and question waterfalls, so it has to name the tenant whose Sessions
  // those events address. Every other carrier keeps the Host's own access — the
  // request hooks below already scope it per tenant, and the exact `/api` routes
  // admit the owner alone. Endpoint calls stay with the admission below too: it
  // reads the Session index asynchronously, which a synchronous decision cannot.
  ctx.on('connection/peer-principal', (request) => {
    if (urlOf(request).pathname !== REMOTE_STREAM_MUX_PATH) return undefined
    const user = ctx.authIdentity?.userOfHeaders(request.headers)
    const context = user === undefined ? undefined : contextOf(user)
    return context === undefined
      ? undefined
      : { kind: 'tenant', tenantId: context.tenantId, answers: true, user: context.user }
  })
  ctx.inject(['remoteAccess'], accessCtx => accessCtx.effect(() => accessCtx.remoteAccess.registerPolicy('tenant', {
    bindings: (principal: PrincipalMap['tenant']) => [
      // `ALL_RESOURCES` answers endpoint actions only, which keeps this policy out
      // of the admission below without letting any event skip its Session check.
      { role: { name: 'tenant:endpoints', actions: [ALL_ENDPOINTS] }, resource: ALL_RESOURCES },
      // A Host-wide notification names no Session, so every member receives it.
      { role: { name: 'tenant:notifications', resource: 'global', actions: [ALL_EVENTS] }, resource: { kind: 'global' } },
      // A Session's notifications follow the visibility the admission applies to it.
      {
        role: { name: 'tenant:notifications', resource: 'session', actions: [ALL_EVENTS] },
        resource: { kind: 'session' },
        condition: (request => ownedEventSession(ctx, scope, principal, request.resource.id)) satisfies RemoteAccessCondition<'session'>,
      },
    ],
  })))

  // The bundle mounts this plugin unless a deployment names `DSH_MULTI_TENANT=false`,
  // so a Host can arrive here with the fence on and no channel able to sign anyone in:
  // the gate admits every unnamed request when no channel is configured, which would
  // leave each network carrier refused below and the browser showing nothing that says
  // why. One report at load turns that into a visible misconfiguration.
  if (ctx.authIdentity !== undefined && !ctx.authIdentity.enforcing()) {
    ctx.logger.warn(
      'auth-tenant: the tenant fence is mounted but no OAuth channel can sign anyone in, so every browser will be refused; configure an auth-gate channel or set DSH_MULTI_TENANT=false for single-user mode',
      { fence: 'auth-tenant', channelsEnforcing: false },
    )
  }

  // Every Session-addressed Remote call passes the Gateway's admission point,
  // which names the Session identities the validated arguments carry. Withholding
  // here is what stops one tenant from reading, cancelling or renaming another
  // tenant's Session by guessing its id — including the live-state reads that
  // never touch the narrowed Session index.
  ctx.on('gateway/call', async (call, next) => {
    const tenant = callTenant(ctx, call.carrier)
    if (tenant === undefined) {
      // An in-process call speaks for the Host itself and keeps its single-user access.
      if (call.carrier === undefined) return next()
      // A network carrier must name a tenant. The Gate heals a missing or expired
      // browser session by redirecting the reader through this process's launch
      // token, so every signed-in member's browser also holds the browser-session
      // cookie the WebSocket mux admits on, and that cookie carries no user. A
      // carrier naming no user is therefore indistinguishable from a member who
      // withheld their identity cookie, and admitting it would serve the Host's
      // own access — administrator-only namespaces and every tenant's Sessions —
      // to that member.
      if (ctx.authIdentity?.claimsIdentity(call.carrier) === true) {
        throw new RemoteError('gateway/bad-request', 'Your sign-in is no longer valid. Sign in again.', {})
      }
      throw new RemoteError('gateway/bad-request', 'This connection carries no signed-in user. Sign in and reopen it.', {})
    }
    // Every check below consults the tenant scope, which names the caller only
    // through async-local storage. A call over the Gateway's WebSocket mux arrives
    // outside any HTTP request, so the tenant its carrier just resolved has to be
    // put back on the calling stack before the first scope read: leaving it off
    // makes `visible()` fall through to the context-loss branch and withhold a
    // tenant's own Sessions. Same resumption `connection/request` and
    // `gateway/stream-iterate` apply to their requests and streams.
    return tenantAls.run(tenant, async () => {
      const slash = call.endpoint.indexOf('/')
      const namespace = slash === -1 ? call.endpoint : call.endpoint.slice(0, slash)
      const subject = subjectOf(tenant)
      if (HOST_WIDE_NAMESPACES.has(namespace) && !HOST_WIDE_READ_ENDPOINTS.has(call.endpoint) && !subject.admin) {
        if (call.endpoint === 'settings/describe') {
          throw new RemoteError('settings/restricted', 'Only administrators can read host settings.', {})
        }
        throw new RemoteError('gateway/bad-request', 'This action is restricted to administrators.', {})
      }
      if (call.endpoint === 'session/create') {
        // A raw cwd does not identify a registered shared Workspace.
        const cwd = requestedCwd(call.args)
        if (cwd !== undefined && access(resolve(cwd), subject) !== 'write') {
          throw new RemoteError('gateway/bad-request', `Working directory "${cwd}" is outside your tenant space.`, {})
        }
        const workspaceId = requestedWorkspaceId(call.args)
        const workspacePath = workspaceId === undefined ? undefined : workspacePathOf(ctx, workspaceId)
        if (workspacePath !== undefined && !canStartWorkspaceSession(resolve(workspacePath), subject)) {
          throw new RemoteError('gateway/bad-request', `Workspace directory "${workspacePath}" is not available for session creation.`, {})
        }
      }
      if (call.endpoint === 'workspace/create') {
        // Adopting an existing directory as a Workspace is how a tenant would reach
        // a system path the picker can navigate to — on a native backend that is the
        // whole filesystem. A new space must live inside the caller's own root, so
        // registering anything under another tenant's root or a host directory is
        // refused here rather than trusting the picker to hide those paths.
        const path = requestedWorkspacePath(call.args)
        if (path !== undefined && !isWithin(resolve(path), tenant.userRoot)) {
          throw new RemoteError('gateway/bad-request', `Workspace path "${path}" is outside your tenant space.`, {})
        }
      }
      for (const resource of call.resources ?? []) {
        if (resource.kind === 'workspace') {
          const path = workspacePathOf(ctx, resource.id)
          if (path !== undefined && !scope.visible(resolve(path))) {
            throw new RemoteError('workspace/not-found', `workspace "${resource.id}" not found`, { workspaceId: resource.id })
          }
          continue
        }
        if (resource.kind !== 'session') continue
        if (await admitsSessionId(ctx, scope, resource.id)) continue
        throw new RemoteError('session/not-found', `session "${resource.id}" not found`, { sessionId: resource.id })
      }
      // A parameter declared as a plain string addresses its resource without ever
      // entering `call.resources`, so the checks above miss it. Every Session such an
      // argument names has to clear the same admission as a declared one, or a member
      // could read another tenant's state by posting its id.
      for (const address of locatedValues(call.args, namesSession)) {
        const sessionId = SessionId(address)
        if (await admitsSessionId(ctx, scope, sessionId)) continue
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      // The browse backend lists whatever path it is handed. A tenant-pinned backend
      // fences this itself; the check keeps the fence in place when an overlay mounts
      // the stock one, which reads the filesystem without entering `ctx.fs`.
      if (namespace === 'directoryPicker') {
        for (const path of locatedValues(call.args, namesPath)) {
          if (!isAbsolute(path) || scope.visible(resolve(path))) continue
          throw new RemoteError('gateway/bad-request', `Path "${path}" is outside your tenant space.`, {})
        }
      }
      return next()
    })
  })

  // A new Session with no explicit location runs in the caller's own tenant root,
  // so the Web client's default "new conversation" lands inside its space instead
  // of the Host process's directory, which no tenant can see.
  ctx.on('api-session/create-cwd', (_fallback, next) => {
    const tenant = currentTenant()
    return tenant === undefined ? next() : Promise.resolve(tenant.userRoot)
  })

  // A tenant's default Workspace is its own root directory, so a fresh sign-in
  // opens a space titled with the tenant's name (the directory's final segment)
  // under `$DSH_HOME/users` instead of the Host account's Documents directory.
  // The controller registers it idempotently, independent of the single Host
  // default marker, so each tenant gets its own.
  ctx.on('api-workspace/default-directory', (_fallback, next) => {
    const tenant = currentTenant()
    return tenant === undefined ? next() : Promise.resolve(tenant.userRoot)
  })

  // This plugin supplies `ctx.fs` in place of the base `fs-sandbox` row, which
  // the tenant profile disables so the single `fs` slot is not double-registered.
  // The subclass inherits the base write fence and adds the read fence.
  ctx.plugin(TenantFileSystem, config.fs)

  // This plugin replaces the base `session-query-sqlite` row, so the Session
  // index it owns and the narrowing of it mount and dispose together.
  ctx.plugin(TenantSessionQueryEngine, config.sessionQuery)

  // The tenant profile disables the adaptive `directory-picker` row so this is
  // the only `ctx.directoryPicker`: a browse backend rooted at the caller's
  // tenant space, so the in-app picker can neither list nor create outside it.
  // A single-user host keeps the adaptive row and never reaches here.
  ctx.plugin(TenantBrowsePicker, config.directoryPicker)

  // Shared-space request/decision tools. Registration is unconditional because
  // every tenant may request a share; the approval tool refuses non-admins at
  // execution and through the tool guard below.
  installShareTools(ctx)

  // Propagate tenant context through the /api REST carrier: each request's own
  // identity names the tenant its Remote calls run as. The Fetch routes below
  // address their Session by query and answer outside the Gateway's admission
  // check, so their tenant check happens here instead.
  ctx.on('connection/request', (request, response, next) => {
    const context = contextOfRequest(ctx, request)
    if (context === undefined) {
      // The stream carrier below refuses a connection that names no tenant, and
      // this carrier has to hold the same line: each Fetch route admitted inside
      // the scope run below addresses its Session through a query alone, so a
      // request that reaches here scopeless is served past every one of those
      // checks. A signed-in caller whose tenant segments are all taken is refused
      // the same way, so a claim collision cannot downgrade to full access. A
      // gate that can sign no one in is the single-user Host and passes through.
      if (ctx.authIdentity?.enforcing() === true) {
        response.writeHead(401)
        response.end()
        return Promise.resolve()
      }
      return next()
    }
    return tenantAls.run(context, async () => {
      const status = await refusedRoute(ctx, scope, request)
      if (status !== undefined) {
        response.writeHead(status)
        response.end()
        return
      }
      await next()
    })
  })

  // Workspace and event lists reach the browser over the Gateway's WebSocket mux,
  // which carries no request context of its own. Resuming each stream inside the
  // tenant context its upgrade request names keeps every filter above working on
  // both carriers instead of silently delivering every tenant's rows. The
  // Gateway-owned `$events` stream is opened without a `gateway/call` admission,
  // so a stream whose upgrade names no user is refused here too.
  ctx.on('gateway/stream-iterate', (stream, next) => {
    const context = contextOfRequest(ctx, stream.upgrade)
    if (context === undefined) {
      throw new RemoteError('gateway/bad-request', 'This connection carries no signed-in user. Sign in and reopen it.', {})
    }
    return iterateWithin(context, next())
  })

  // System prompt context.
  ctx.inject(['systemPrompt'], (sctx) => {
    // Runtime context, not a prompt section: this names per-tenant paths that
    // change with the caller, and the context channel refreshes its durable
    // snapshot instead of freezing them into the cached system prompt.
    sctx.systemPrompt.context({
      name: 'auth-tenant:context',
      order: 105,
      text: () => {
        const tenant = currentTenant()
        if (tenant === undefined) return ''
        const lines = [
          '## Current user context',
          `- Tenant: ${tenant.tenantId}`,
          `- Role: ${tenant.role}`,
          `- Workspace: ${tenant.userRoot} (writable)`,
          `- Shared directory: ${sharedDir()} (${tenant.role === 'admin' ? 'readable and writable' : 'read-only, per the spaces listed below'})`,
        ]
        for (const share of tenant.shares) {
          const standing = share.admin || share.mode === 'read-write' ? 'writable' : 'read-only'
          const work = `${sharedDir()}/${share.name}/work/${tenant.tenantId}`
          const adminNote = share.admin ? ' As its administrator you can also open every member\'s work area.' : ''
          lines.push(`- Shared space: ${sharedDir()}/${share.name} (owner ${share.owner}, ${standing}). Put your uploads and outputs in your own work area: ${work}.${adminNote}`)
        }
        return lines.join('\n')
      },
      interpolate: false,
    })

  })

  // File-plane reads are refused by TenantFileSystem (the `ctx.fs` provider).
  // This listener guards what that fence cannot see: the shell tools whose
  // processes read the disk themselves and the path arguments of tools that
  // search outside `ctx.fs`. A call with no request tenant is never
  // the single-user pass-through on this Host: it is policed at the spaces
  // {@link detachedSubject} attributes its Session cwd to. It mounts on the base
  // context so an unrelated service can never leave the guards unmounted.
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const tenant = currentTenant()
    const cwd = exec.agent?.session.header.cwd
    const subject = tenant === undefined ? detachedSubject(cwd) : subjectOf(tenant)
    if (subject?.admin !== true) {
      // The platform sandbox confines writes only, so a member's shell or program
      // process could read any path on the host, including another tenant's root.
      if (CHILD_PROCESS_TOOLS.has(exec.name)) {
        return {
          kind: 'deny',
          reason: 'Shell, terminal and program-execution tools are restricted to administrators for this account: their file reads bypass the tenant fence.',
        }
      }
      // A bundle installs code into the Host every tenant runs on, and its own
      // approval dialog belongs to the calling member's browser.
      if (HOST_WIDE_TOOLS.has(exec.name)) {
        return {
          kind: 'deny',
          reason: 'Plugin management is restricted to administrators: it changes the shared Host rather than this tenant space.',
        }
      }
    }
    if (subject === undefined) {
      // Neither a request tenant nor a tenant-owned working directory: the call
      // belongs to no member, so a subtree search cannot be narrowed to the areas
      // one may read. Every other read path is already withheld — `ctx.fs` refuses
      // an unattributable call outright, and the shell and MCP gates above fail
      // closed on an unknown subject.
      if (TREE_READ_TOOLS.has(exec.name)) {
        return {
          kind: 'deny',
          reason: 'This session runs outside every tenant space, so a whole-tree search cannot be attributed to a member.',
        }
      }
      return next()
    }
    // Relative values execute under the Session cwd, which a shared-space
    // Session puts outside the tenant root; a call running no Session executes
    // under the subject's own root.
    const workRoot = cwd ?? subject.userRoot
    const escaped = escapingPathArgument(exec.arguments, subject, workRoot)
    if (escaped !== undefined) {
      return { kind: 'deny', reason: `Path "${escaped}" is outside your tenant space.` }
    }
    if (TREE_READ_TOOLS.has(exec.name)) {
      const rooted = escapingSearchRoot(exec.arguments, subject, workRoot)
      if (rooted !== undefined) {
        return {
          kind: 'deny',
          reason: `Searching "${rooted}" would read other members' private work areas in that shared space: search your own work area instead, or name a path below the shared content.`,
        }
      }
    }
    return next()
  })
}
