/**
 * Per-session gateway client mount. Owns the set of `mcp-client` instances each live
 * agent holds, keyed by the agent, and rebuilds them when a renewed grant presents a
 * different bearer. Mounting is the only concern here; the grant's lifecycle and the
 * tenant index stay with the plugin.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { SERVER_NAME_PATTERN } from '@deepseek-ai/dsh-mcp-client/src/config.ts'
import { connectionStatusIn } from '@deepseek-ai/dsh-mcp-client/src/status.ts'
import { createScope } from '@deepseek-ai/dsh-scope'
import { requestSignal } from './auth.ts'
import type { TokenSet, VirtualServer } from './auth.ts'

/** What a mount reads from the resolved plugin config. */
export interface MountOptions {
  /** Gateway origin, without a trailing slash. */
  readonly gatewayUrl: string
  /** Budget for one MCP tool call, in milliseconds. */
  readonly toolCallTimeoutMs: number
  /** Budget for one connection attempt plus its initial tool sync, in milliseconds. */
  readonly startupTimeoutMs: number
  /** Budget for one gateway HTTP request, in milliseconds. */
  readonly requestTimeoutMs: number
  /** Protocol negotiation used for each mounted virtual server. */
  readonly versionNegotiation: 'auto' | 'legacy'
  /** Virtual servers to mount; every gateway server when absent. */
  readonly include?: RegExp
}

/** One mounted client, addressable so a renewed grant can replace it. */
export interface MountedServer {
  /** Virtual server path, as the gateway and the logs name it. */
  readonly path: string
  /** The client's tool namespace. */
  readonly name: string
  /** Live connection status, read when a session reports so a later reconnect or failure shows up. */
  readonly status: McpClient.McpConnectionStatusHandle
  /** Releases the client and settles once its transport is closed. */
  readonly release: () => Promise<void>
}

/** Every client mounted for one session, plus the bearer they present. */
interface Mounted {
  /** Clients the mount created, in gateway order, including ones still reconnecting. */
  readonly servers: readonly MountedServer[]
  /** Bearer the clients present; an equal token means the mount is current. */
  readonly accessToken: string
  /** Releases every client mounted for the session. */
  readonly release: () => Promise<void>
}

/** Discovery refused the grant, so its stored record can no longer produce tools. */
export class GrantRejected extends Error {}

/**
 * Render one client's current connection status for the per-server report.
 * @param status - the status the client is in now.
 * @returns the state, with the registered tool count when connected and the failure otherwise.
 */
export function describeStatus(status: McpClient.McpConnectionStatus): string {
  switch (status.state) {
    case 'connected': return `connected, ${String(status.toolCount)} tools`
    case 'closed': return status.result.cleanupError === undefined ? 'closed' : `closed: ${status.result.cleanupError}`
    case 'connecting': return `connecting, attempt ${String(status.attempt + 1)}`
    case 'reconnecting': return `reconnecting, attempt ${String(status.attempt)} of ${String(status.maxAttempts)}: ${status.lastError}`
    case 'waiting-credentials': return `waiting for credentials: ${status.lastError}`
    case 'waiting-authorization': return `waiting for authorization: ${status.lastError}`
    case 'failed': return status.lastError === undefined ? `failed: ${status.reason}` : `failed: ${status.reason}: ${status.lastError}`
  }
}

/**
 * Six hex digits of the server's path, so two paths that reduce to the same name stay apart while
 * a path keeps its suffix across mounts.
 * @param path - the server's path below the gateway root.
 * @returns a hash of that path.
 */
function pathHash(path: string): string {
  let hash = 0x811c9dc5
  for (const char of path) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

/**
 * Derive a valid Client `serverName` from a gateway path.
 * @param path - the server's path below the gateway root.
 * @param taken - names already assigned for this session. A collision takes a path-derived suffix
 * rather than repeating, because the client reserves a name for the whole scope and rejects the
 * duplicate, which would leave the second server's tools unmounted.
 * @returns a name matching `SERVER_NAME_PATTERN` and absent from `taken`.
 */
function serverNameOf(path: string, taken: Set<string>): string {
  const stem = (path.split('/').filter(part => part !== '').at(-1) ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 32)
  const base = SERVER_NAME_PATTERN.test(stem) ? stem : 'gateway'
  const name = taken.has(base) ? `${base.slice(0, 25)}_${pathHash(path)}` : base
  taken.add(name)
  return name
}

/**
 * List the virtual servers the grant can reach, named for this session.
 * The filter applies before names are assigned, so a filtered-out server never takes the name
 * another server reports under.
 * @param options - gateway origin, request budget, and the server filter.
 * @param accessToken - bearer the listing presents.
 * @param signal - cancellation of the listing.
 * @returns the mountable servers, in gateway order.
 * @throws {GrantRejected} when discovery answers 401, so the caller drops the rejected grant.
 */
async function listServers(
  options: MountOptions,
  accessToken: string,
  signal?: AbortSignal,
): Promise<VirtualServer[]> {
  const response = await fetch(`${options.gatewayUrl}/api/virtual-servers`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: requestSignal(options.requestTimeoutMs, signal),
  })
  if (response.status === 401) {
    throw new GrantRejected('virtual-server discovery answered 401')
  }
  if (response.status === 403) {
    throw new Error('virtual-server discovery answered 403; the grant is not authorized for this gateway')
  }
  if (!response.ok) throw new Error(`virtual-server discovery answered ${String(response.status)}`)
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null) throw new Error('virtual-server discovery returned no object')
  const listed = (body as { virtual_servers?: unknown }).virtual_servers
  if (!Array.isArray(listed)) throw new Error('virtual-server discovery returned no "virtual_servers" array')
  const servers: VirtualServer[] = []
  const taken = new Set<string>()
  for (const entry of listed) {
    if (typeof entry !== 'object' || entry === null) continue
    const path = (entry as { path?: unknown }).path
    if (typeof path !== 'string' || path === '') continue
    const relative = path.replace(/^\/+/, '')
    if (options.include !== undefined && !options.include.test(relative)) continue
    servers.push({ path: relative, name: serverNameOf(relative, taken) })
  }
  return servers
}

/**
 * The gateway clients held for each live session.
 */
export class SessionMount {
  private readonly mounted = new Map<Agent, Mounted>()
  // Calls for one session queue behind each other: two mounts racing would claim the same client
  // names and leave the loser's release handle dangling.
  private readonly queue = new Map<Agent, Promise<void>>()

  /**
   * @param ctx - plugin context used for scopes and logging.
   * @param options - mount wiring resolved from the plugin config.
   */
  constructor(
    private readonly ctx: Context,
    private readonly options: MountOptions,
  ) {}

  /**
   * Mount every gateway server the grant reaches for one session, replacing a mount that
   * presents a different bearer. Connecting runs in parallel.
   * @param agent - session that receives the clients.
   * @param tenantId - tenant the grant belongs to, for diagnostics.
   * @param tokens - grant the clients present.
   * @param signal - cancellation of the session's creation.
   * @returns settles once this session's mount attempt is over.
   * @throws {GrantRejected} when discovery rejected the bearer, or another Error when the mount
   *   otherwise failed; the caller records why and leaves the previous mount in place.
   */
  mount(agent: Agent, tenantId: string, tokens: TokenSet, signal?: AbortSignal): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.mounted.get(agent)?.accessToken === tokens.accessToken) return
      await this.release(agent)
      if (signal?.aborted === true) return
      const servers = await listServers(this.options, tokens.accessToken, signal)
      const results = await Promise.all(
        servers.map(server => this.mountServer(agent, tenantId, tokens, server)))
      const mountedServers = results.filter((entry): entry is MountedServer => entry !== undefined)
      this.mounted.set(agent, {
        servers: mountedServers,
        accessToken: tokens.accessToken,
        release: async (): Promise<void> => {
          for (const entry of [...mountedServers].reverse()) await entry.release()
        },
      })
    }
    const previous = this.queue.get(agent) ?? Promise.resolve()
    const task = previous.then(run, run)
    this.queue.set(agent, task)
    void task.then(() => {
      if (this.queue.get(agent) === task) this.queue.delete(agent)
    })
    return task
  }

  /**
   * Release the clients mounted for one session and forget it.
   * @param agent - session whose clients are released.
   */
  async release(agent: Agent): Promise<void> {
    const current = this.mounted.get(agent)
    if (current === undefined) return
    this.mounted.delete(agent)
    try {
      await current.release()
    } catch (error) {
      this.ctx.logger.warn(`mcp-gateway: releasing a session mount failed: ${String(error)}`)
    }
  }

  /**
   * The clients a session currently holds.
   * @param agent - session to read.
   * @returns mounted clients in gateway order, or an empty list when the session has none.
   */
  servers(agent: Agent): readonly MountedServer[] {
    return this.mounted.get(agent)?.servers ?? []
  }

  /**
   * Mount one virtual server as a client inside the session's agent scope.
   * A client that has not connected once activation settles stays mounted: its supervisor keeps
   * reconnecting and registers the tools when the server answers, so the session reports the state
   * it reached instead of dropping the server for the rest of the session.
   * @param agent - session that owns the client.
   * @param tenantId - tenant the grant belongs to, for diagnostics.
   * @param tokens - grant the client presents.
   * @param server - server to mount.
   * @returns the mounted client, or `undefined` when activation left no observable client.
   */
  private async mountServer(
    agent: Agent,
    tenantId: string,
    tokens: TokenSet,
    server: VirtualServer,
  ): Promise<MountedServer | undefined> {
    const scope = createScope(this.ctx, agent)
    const detach = agent.ctx.effect(() => () => scope.dispose(), `mcp-gateway:${server.name}`)
    const drop = async (reason: string): Promise<undefined> => {
      await detach()
      this.ctx.logger.warn(`mcp-gateway: ${server.path} ${reason}`)
      return undefined
    }
    const handle = scope.ctx.plugin(McpClient, McpClient.Config({
      transport: 'streamable-http',
      serverName: server.name,
      url: `${this.options.gatewayUrl}/${server.path}/mcp`,
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      toolCallTimeoutMs: this.options.toolCallTimeoutMs,
      startupTimeoutMs: this.options.startupTimeoutMs,
      failOnStartupError: false,
      versionNegotiation: this.options.versionNegotiation,
    }))
    try {
      await handle.await()
    } catch (error) {
      return drop(`failed to activate: ${String(error)}`)
    }
    const status = connectionStatusIn(handle)
    if (status === undefined) return drop('published no connection status')
    this.ctx.logger.info(`mcp-gateway: mounted ${server.path} for ${tenantId} (${describeStatus(status.current())})`)
    return { path: server.path, name: server.name, status, release: () => detach() }
  }
}
