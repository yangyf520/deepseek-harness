/**
 * Mounts one MCP client per gateway virtual server inside each session's agent scope,
 * using the calling tenant's own gateway grant.
 *
 * Sign-in runs through `ctx.authorization`, the bearer's renewal through
 * {@link TenantGrant}, the connector account through {@link GatewayAccountSource},
 * and the clients through {@link SessionMount}. A grant change lands in
 * `ctx.credentials`, so a single `credentials/record-updated` listener reconciles every
 * live session of that tenant.
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AuthorizationSession } from '@deepseek-ai/dsh-authorization'
import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization'
import type { AuthorizationInteraction, AuthorizationMethod, AuthorizationNotice, AuthorizationSettlement } from '@deepseek-ai/dsh-authorization'
import { credentialKeyScope } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-host-auth-tenant'
import type {} from '@deepseek-ai/dsh-client-ui-connector-account'
import type {
  ConnectorAccountButton, ConnectorAccountCopy, ConnectorAccountDisplay, ConnectorAccountSource, ConnectorAccountView,
  ConnectorOperationId, ConnectorOperationResult,
} from '@deepseek-ai/dsh-client-ui-connector-account/types'
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  browserAuthorize, deviceAuthorize, endpoints, grantKey, pkce, pollDevice, readToken, renew,
  renewalDelayMs, requestSignal, stale, writeToken, GRANT_SCOPE,
} from './auth.ts'
import type { TokenSet } from './auth.ts'
import { describeStatus, GrantRejected, SessionMount } from './mount.ts'
import type { MountOptions } from './mount.ts'

/** Wiring for the gateway this deployment talks to. */
export interface Config {
  /** Gateway origin, such as `https://gateway.example.com`. */
  gatewayUrl: string
  /** OAuth client id registered at the gateway's identity provider. */
  clientId: string
  /**
   * How a user signs in to the gateway. `'browser'` opens the provider in the local browser, where a
   * signed-in 飞连 session completes silently with no code — for a single user on the host machine.
   * `'device'` shows a short code to confirm on another device, which a remote multi-user deployment needs.
   */
  authorizeMethod: 'browser' | 'device'
  /** Budget for the browser sign-in to receive its callback, in milliseconds. */
  browserTimeoutMs: number
  /**
   * How long `mcp_gateway_connect` waits for a browser sign-in to settle before it hands back the
   * address instead of holding the tool call. A silent 飞连 session finishes well inside this; a
   * sign-in that needs manual input returns the address, and its grant still commits in the background.
   */
  connectSettleMs: number
  /**
   * Start the browser sign-in as soon as a session begins with no stored grant, so the business
   * tools are mounted by the time the user asks. It only takes effect with
   * {@link Config.authorizeMethod} `'browser'`, where a signed-in host provider session makes the
   * sign-in silent; a device flow never auto-starts, because that would surface a code every session.
   */
  autoAuthorizeOnSessionStart: boolean
  /** Budget for one MCP tool call, in milliseconds. */
  toolCallTimeoutMs: number
  /** Budget for one connection attempt plus its initial tool sync, in milliseconds. */
  startupTimeoutMs: number
  /** Budget for one gateway HTTP request, in milliseconds. */
  requestTimeoutMs: number
  /** How long before expiry a grant is renewed, in milliseconds. */
  renewalSkewMs: number
  /**
   * Protocol negotiation used for the virtual servers. The gateway answers the plain 2025
   * handshake, and its virtual-server routes deny a `server/discover` probe with HTTP 403,
   * which ends an `'auto'` connection attempt instead of falling back.
   */
  versionNegotiation: 'auto' | 'legacy'
  /** Optional regular expression source selecting which virtual servers to mount. */
  include?: string
}

/** Gateway connection, OAuth client, request budgets, and authorization method. */
export const Config = z.object({
  gatewayUrl: z.string().required(),
  clientId: z.string().default('mcp-gateway-ide'),
  authorizeMethod: z.union([z.const('browser'), z.const('device')]).default('browser'),
  browserTimeoutMs: z.number().min(1).default(120_000),
  connectSettleMs: z.number().min(1).default(8_000),
  autoAuthorizeOnSessionStart: z.boolean().default(false),
  toolCallTimeoutMs: z.number().default(60_000),
  startupTimeoutMs: z.number().min(1).default(30_000),
  requestTimeoutMs: z.number().min(1).default(10_000),
  renewalSkewMs: z.number().min(0).default(60_000),
  versionNegotiation: z.union([z.const('legacy'), z.const('auto')]).default('legacy'),
  include: z.string(),
})

/** Plugin name. */
export const name = 'mcp-gateway'

/** The connector-account key, so a surface can render this account by name. */
const GATEWAY_ACCOUNT_KEY = 'mcp:enterprise-gateway'

/** Services this plugin reads; `connectorAccounts` is optional, so the account is shown only where the registry runs. */
export const inject = ['tools', 'credentials', 'authorization']

// ─── TenantGrant (per-tenant bearer renewal) ───────────────────────────────────

const MIN_RENEWAL_DELAY_MS = 5_000

/** Per-tenant gateway grant: read, renew, persist, and schedule proactive renewal. */
class TenantGrant {
  private readonly renewing = new Map<string, Promise<TokenSet | undefined>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly ctx: Context,
    private readonly options: { gatewayUrl: string; clientId: string; requestTimeoutMs: number; renewalSkewMs: number },
  ) {}

  async read(tenantId: string): Promise<TokenSet | undefined> {
    try {
      return await readToken(this.ctx, tenantId)
    } catch (error) {
      this.ctx.logger.warn(`mcp-gateway: reading the grant for ${tenantId} failed: ${String(error)}`)
      return undefined
    }
  }

  async acquire(tenantId: string): Promise<TokenSet | undefined> {
    const stored = await this.read(tenantId)
    if (stored === undefined) return undefined
    if (!stale(stored, this.options.renewalSkewMs)) {
      this.arm(tenantId, stored)
      return stored
    }
    const renewed = await this.renew(tenantId, stored)
    this.arm(tenantId, renewed ?? stored)
    return renewed
  }

  async commit(tenantId: string, tokens: TokenSet): Promise<void> {
    await writeToken(this.ctx, tenantId, tokens)
  }

  async drop(tenantId: string): Promise<void> {
    this.clear(tenantId)
    try {
      await this.ctx.credentials.deleteRecord(grantKey(tenantId))
    } catch (error) {
      this.ctx.logger.warn(`mcp-gateway: dropping the grant for ${tenantId} failed: ${String(error)}`)
    }
  }

  clear(tenantId: string): void {
    const timer = this.timers.get(tenantId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(tenantId)
  }

  clearAll(): void {
    for (const tenantId of [...this.timers.keys()]) this.clear(tenantId)
  }

  private renew(tenantId: string, tokens: TokenSet): Promise<TokenSet | undefined> {
    const running = this.renewing.get(tenantId)
    if (running !== undefined) return running
    const attempt = (async (): Promise<TokenSet | undefined> => {
      if (tokens.refreshToken === undefined) return undefined
      try {
        const signal = requestSignal(this.options.requestTimeoutMs)
        const servers = await endpoints(this.options.gatewayUrl, signal)
        const renewed = await renew(servers, {
          clientId: this.options.clientId,
          refreshToken: tokens.refreshToken,
          signal,
        })
        await this.commit(tenantId, renewed)
        return renewed
      } catch (error) {
        this.ctx.logger.warn(`mcp-gateway: renewing the grant for ${tenantId} failed: ${String(error)}`)
        return undefined
      } finally {
        this.renewing.delete(tenantId)
      }
    })()
    this.renewing.set(tenantId, attempt)
    return attempt
  }

  private arm(tenantId: string, tokens: TokenSet): void {
    this.clear(tenantId)
    const delay = renewalDelayMs(tokens, this.options.renewalSkewMs)
    if (delay === undefined) return
    const timer = setTimeout(() => {
      this.timers.delete(tenantId)
      void this.acquire(tenantId)
    }, Math.max(delay, MIN_RENEWAL_DELAY_MS))
    timer.unref()
    this.timers.set(tenantId, timer)
  }
}

// ─── GatewayAccountSource (connector account for UI surfaces) ──────────────────

function operationId(id: string): ConnectorOperationId {
  return brandString<ConnectorOperationId>(id)
}

type GatewayAccountKind = 'connect' | 'sign-out'
type GatewayGrantState = 'unknown' | 'held' | 'absent'

interface GatewayAccount {
  readonly grant: GatewayGrantState
  readonly servers: readonly string[]
  readonly authorization?: {
    readonly phase: 'waiting-browser' | 'exchanging'
    readonly url?: string
    readonly code?: string
  }
}

type GatewayAccountView = ConnectorAccountView<GatewayAccount | undefined, GatewayAccountKind, string>

/** The gateway state an account reads, and the actions it runs. */
interface GatewayAccountHooks {
  tenantId(): string | undefined
  grantState(tenantId: string): GatewayGrantState
  checkGrant(tenantId: string): Promise<void>
  attempt(tenantId: string): GatewayAccount['authorization']
  states(tenantId: string): string[]
  authorize(tenantId: string): void
  cancel(tenantId: string): void | Promise<void>
  signOut(tenantId: string): void | Promise<void>
}

class GatewayAccountSource implements ConnectorAccountSource<GatewayAccountView> {
  private readonly listeners = new Set<() => void>()
  private readonly running = new Map<string, ConnectorOperationId>()
  private readonly finished = new Map<string, ConnectorOperationResult<GatewayAccountKind>>()
  private readonly checking = new Set<string>()

  constructor(private readonly hooks: GatewayAccountHooks, private readonly warn: (message: string) => void) {}

  snapshot(): GatewayAccountView {
    const tenantId = this.hooks.tenantId()
    if (tenantId === undefined) return { account: undefined }
    const authorization = this.hooks.attempt(tenantId)
    const account: GatewayAccount = {
      grant: this.hooks.grantState(tenantId),
      servers: this.hooks.states(tenantId),
      ...authorization === undefined ? {} : { authorization },
    }
    const id = this.running.get(tenantId)
    if (id !== undefined) {
      const running = authorization ?? { phase: 'exchanging' as const }
      const link = running.url === undefined ? {} : { authorizationUrl: running.url }
      return { account, operation: { id, kind: 'connect', phase: running.phase, cancellable: true, ...link } }
    }
    const result = this.finished.get(tenantId)
    return { account, ...result === undefined ? {} : { result } }
  }

  observe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  refresh(): void {
    const tenantId = this.hooks.tenantId()
    if (tenantId === undefined || this.checking.has(tenantId)) return
    this.checking.add(tenantId)
    void this.hooks.checkGrant(tenantId)
      .catch((error: unknown) => { this.warn(`checking the gateway grant for ${tenantId} failed: ${String(error)}`) })
      .finally(() => { this.checking.delete(tenantId) })
  }

  async start(kind: GatewayAccountKind): Promise<ConnectorOperationId> {
    const tenantId = this.hooks.tenantId()
    if (tenantId === undefined) {
      throw new Error('connectorAccounts: the gateway account was reached without a signed-in tenant')
    }
    if (kind === 'sign-out') {
      await this.hooks.signOut(tenantId)
      return this.finish(tenantId, kind, 'succeeded')
    }
    const existing = this.running.get(tenantId)
    if (existing !== undefined) return existing
    const id = operationId(randomUUID())
    this.finished.delete(tenantId)
    this.running.set(tenantId, id)
    this.hooks.authorize(tenantId)
    this.notify()
    return id
  }

  async cancel(id: ConnectorOperationId): Promise<void> {
    const tenantId = [...this.running].find(([, running]) => running === id)?.[0]
    if (tenantId === undefined) return
    await this.hooks.cancel(tenantId)
    this.finish(tenantId, 'connect', 'cancelled')
  }

  settle(tenantId: string, outcome: 'succeeded' | 'failed' | 'cancelled'): void {
    if (!this.running.has(tenantId)) return
    this.finish(tenantId, 'connect', outcome)
  }

  notify(): void {
    for (const listener of this.listeners) listener()
  }

  private finish(tenantId: string, kind: GatewayAccountKind, outcome: ConnectorOperationResult<GatewayAccountKind>['outcome']): ConnectorOperationId {
    const id = this.running.get(tenantId) ?? operationId(randomUUID())
    this.running.delete(tenantId)
    this.finished.set(tenantId, { id, kind, outcome })
    this.notify()
    return id
  }
}

const CONNECT: Extract<ConnectorAccountDisplay['buttons'][number]['command'], { kind: 'start' }> = { kind: 'start', operation: 'connect' }
const CANCEL: ConnectorAccountButton = { label: { en: 'Cancel', zh: '取消' }, command: { kind: 'cancel' }, variant: 'ghost' }

function connecting(status: LocalizedText, detail: LocalizedText, buttons: readonly ConnectorAccountButton[]): ConnectorAccountDisplay {
  return { phase: 'connecting', status, badge: { en: 'Connecting', zh: '连接中' }, detail, buttons, notes: [] }
}

function presentGatewayAccount(view: GatewayAccountView): ConnectorAccountDisplay {
  const account = view.account
  if (account === undefined) {
    return { phase: 'checking', status: { en: 'Checking connection', zh: '正在检查连接' }, buttons: [], notes: [] }
  }
  const { authorization } = account
  if (authorization?.phase === 'waiting-browser') {
    return connecting(
      { en: 'Waiting for you to confirm in the browser', zh: '等待你在浏览器中确认' },
      { en: 'Finish sign-in in the browser, then return here. The business tools appear on their own.', zh: '在浏览器中完成登录，然后回到这里，业务工具会自动挂载。' },
      [{ label: { en: 'Open authorization page', zh: '打开授权页面' }, command: { kind: 'open' }, variant: 'primary' }, CANCEL],
    )
  }
  if (authorization !== undefined) {
    return connecting(
      { en: 'Connecting', zh: '正在连接' },
      { en: 'Signing in to the enterprise data gateway.', zh: '正在登录企业数据网关。' },
      [CANCEL],
    )
  }
  const notes = account.servers.map(pathState => ({ text: { en: pathState, zh: pathState } }))
  if (account.grant === 'held') {
    const signOut: LocalizedText = { en: 'Sign out', zh: '退出登录' }
    return {
      phase: 'connected',
      status: { en: 'Connected', zh: '已连接' },
      badge: { en: 'Connected', zh: '已连接' },
      detail: { en: 'Business data tools are available to every session of this account.', zh: '该账号的每个会话都可以使用业务数据工具。' },
      buttons: [
        { label: { en: 'Authorize again', zh: '重新授权' }, command: CONNECT },
        {
          label: signOut, command: { kind: 'start', operation: 'sign-out' },
          confirm: {
            title: { en: 'Sign out of the enterprise data gateway', zh: '退出企业数据网关' },
            body: {
              en: 'The saved grant is removed from this device and the business tools are unmounted until you sign in again.',
              zh: '将清除本设备保存的授权，业务工具在重新登录前不再可用。',
            },
            label: signOut,
          },
        },
      ],
      notes,
    }
  }
  if (account.grant === 'unknown') {
    return { phase: 'checking', status: { en: 'Checking connection', zh: '正在检查连接' }, buttons: [], notes }
  }
  const detail: LocalizedText = {
    en: 'Sign in once to reach the enterprise business systems from any session.',
    zh: '登录一次，即可在任意会话中访问企业业务系统。',
  }
  return {
    phase: 'disconnected',
    status: { en: 'Not connected', zh: '未连接' },
    badge: { en: 'Not connected', zh: '未连接' },
    detail,
    buttons: [{ label: { en: 'Connect the gateway', zh: '连接企业数据网关' }, command: CONNECT, variant: 'primary' }],
    connect: CONNECT,
    notes,
  }
}

function gatewayAccountCopy(): ConnectorAccountCopy {
  return {
    title: { en: 'Enterprise data gateway', zh: '企业数据网关' },
    hint: {
      en: 'Sign-in completes in a browser on the computer running DSH, and one grant serves every session of this account.',
      zh: '登录在运行 DSH 的这台电脑的浏览器中完成，一次授权对该账号的所有会话生效。',
    },
    activation: {
      title: { en: 'Connect the enterprise data gateway', zh: '连接企业数据网关' },
      body: {
        en: 'The gateway plugin is on. Sign in to reach the enterprise business systems from a conversation.',
        zh: '企业数据网关插件已开启。登录后即可在对话中使用业务系统。',
      },
      connect: { en: 'Connect the gateway', zh: '连接企业数据网关' },
    },
  }
}

// ─── Plugin wiring ──────────────────────────────────────────────────────────────

/** How one in-flight authorization attempt first becomes visible to the caller. */
type Revealed =
  | { readonly kind: 'notice'; readonly url: string; readonly code?: string }
  | { readonly kind: 'settled'; readonly status: AuthorizationSettlement }

/** One tenant's running authorization attempt, as the tool sees it. */
interface Authorizing {
  /** The sign-in address and code, or the terminal outcome when it settles without one. */
  readonly revealed: Promise<Revealed>
  /** Resolves once the whole attempt has settled — after a committed grant or a terminal failure. */
  readonly completion: Promise<void>
}

/** What `mcp_gateway_connect` reports for one tenant. */
interface GatewayReport {
  /** Whether the tenant holds a grant this process can present. */
  connected: boolean
  /** One `<path>: <state>` entry per virtual server a live session holds a client for. */
  servers: string[]
  /** Why a mount attempt left the tenant with no client, when one failed. */
  error?: string
  /** Sign-in address the user opens, while an authorization is pending. */
  url?: string
  /** Code the user confirms at {@link GatewayReport.url}. */
  code?: string
}

/**
 * Resolve the tenant a session belongs to.
 * A live request carries the tenant in its async context, which the tenant scope
 * seam reports; a session created outside one — a resume or attach — starts with
 * no ambient tenant, so its workspace path names it.
 * @param ctx - plugin context carrying the tenant scope seam.
 * @param agent - session whose tenant is resolved; absent when the call runs no session.
 * @returns the tenant id, or `undefined` when neither source names one.
 */
function tenantOf(ctx: Context, agent?: Agent): string | undefined {
  // The isolation plugin provides this seam on a multi-tenant Host and nothing
  // provides it on a single-user one, so the read is optional rather than an
  // injection this plugin would then require of every deployment.
  const scope = ctx.get('tenantScope')
  const current = scope?.tenantId()
  if (current !== undefined) return current
  const cwd = agent?.session.header.cwd
  return cwd === undefined ? undefined : scope?.ownerOf(cwd)
}

/**
 * Hand one sign-in address to the system browser without waiting for it to close.
 * @param url - address to open.
 * @param warn - sink for a launch failure, which leaves the address for the user to open.
 */
async function openBrowser(url: string, warn: (message: string) => void): Promise<void> {
  try {
    const { default: open } = await import('open')
    await open(url, { wait: false })
  } catch (error) {
    warn(`opening the browser for the gateway sign-in failed: ${String(error)}`)
  }
}

/**
 * Connect sessions to the gateway through the authorization, credentials, and MCP-client seams.
 * @param ctx - plugin context.
 * @param config - resolved gateway wiring.
 */
export function apply(ctx: Context, config: Config): void {
  const gatewayUrl = config.gatewayUrl.replace(/\/+$/, '')
  const mountOptions: MountOptions = {
    gatewayUrl,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    startupTimeoutMs: config.startupTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    versionNegotiation: config.versionNegotiation,
    ...config.include === undefined ? {} : { include: new RegExp(config.include) },
  }
  const grant = new TenantGrant(ctx, {
    gatewayUrl,
    clientId: config.clientId,
    requestTimeoutMs: config.requestTimeoutMs,
    renewalSkewMs: config.renewalSkewMs,
  })
  const mount = new SessionMount(ctx, mountOptions)

  /** Live sessions per tenant; a grant change reconciles exactly these. */
  const byTenant = new Map<string, Set<Agent>>()
  /** Why the last mount of one session produced no client, retained until a mount succeeds. */
  const mountErrors = new Map<Agent, string>()
  /** Disposer for each tenant's registered authorization flow, released with the plugin. */
  const flows = new Map<string, () => void>()
  /** The one authorization attempt running per tenant. */
  const authorizing = new Map<string, Authorizing>()
  /** Serialized reconcile per tenant, so two grant changes never mount over each other. */
  const reconciling = new Map<string, Promise<TokenSet | undefined>>()
  /** The sign-in each tenant's running attempt published, for the account surfaces. */
  const attempts = new Map<string, NonNullable<GatewayAccount['authorization']>>()
  /** Whether each tenant holds a stored grant, as far as this process has read it. */
  const grantStates = new Map<string, 'held' | 'absent'>()

  /** Publish a gateway change to the account surfaces. */
  const notifyAccount = (): void => { account.notify() }

  // Each entry point resolves the tenant of the request that reached the account surface, so one
  // registered account serves every signed-in user their own grant.
  const account = new GatewayAccountSource({
    tenantId: () => tenantOf(ctx),
    grantState: (tenantId) => {
      if (attempts.has(tenantId)) return 'unknown'
      if (serverStatesOf(tenantId).length > 0) return 'held'
      return grantStates.get(tenantId) ?? 'unknown'
    },
    checkGrant: async (tenantId) => {
      const tokens = await grant.read(tenantId)
      grantStates.set(tenantId, tokens === undefined ? 'absent' : 'held')
      notifyAccount()
    },
    attempt: tenantId => attempts.get(tenantId),
    states: tenantId => serverStatesOf(tenantId),
    authorize: (tenantId) => { beginAuthorize(tenantId) },
    cancel: (tenantId) => { ctx.authorization.cancel(grantKey(tenantId)) },
    signOut: async (tenantId) => {
      await grant.drop(tenantId)
      grantStates.set(tenantId, 'absent')
      attempts.delete(tenantId)
      notifyAccount()
    },
  }, (message) => { ctx.logger.warn(message) })

  const agentsOf = (tenantId: string): Set<Agent> => {
    const agents = byTenant.get(tenantId)
    if (agents === undefined) {
      const created = new Set<Agent>()
      byTenant.set(tenantId, created)
      return created
    }
    return agents
  }

  /**
   * Read the connection state of every gateway server this tenant's live sessions hold a client
   * for. A server is read at report time, so a reconnect that landed after the mount is visible.
   * @param tenantId - tenant whose sessions are read.
   * @returns one `<path>: <state>` entry per distinct virtual server, in session order.
   */
  const serverStatesOf = (tenantId: string): string[] => {
    const states = new Map<string, string>()
    for (const agent of byTenant.get(tenantId) ?? []) {
      for (const server of mount.servers(agent)) {
        states.set(server.path, describeStatus(server.status.current()))
      }
    }
    return [...states].map(([path, state]) => `${path}: ${state}`)
  }

  /**
   * Assemble what one tenant's grant currently reaches. The tenant holds a usable grant when this
   * is called; per-session mount failures surface as a retained `error` rather than `connected: false`.
   * @param tenantId - tenant whose sessions are read.
   * @returns the report for a tenant that holds a grant.
   */
  const report = (tenantId: string): GatewayReport => {
    let error: string | undefined
    for (const agent of byTenant.get(tenantId) ?? []) error ??= mountErrors.get(agent)
    return {
      connected: true,
      servers: serverStatesOf(tenantId),
      ...error === undefined ? {} : { error },
    }
  }

  /**
   * Bring one tenant's live sessions to the state its grant implies: mount them with a usable
   * grant, release them when no grant is stored, and leave them untouched when a grant is stored
   * but its renewal is failing, because the bearer they present may still be accepted.
   * @param tenantId - tenant whose sessions are reconciled.
   * @param signal - cancellation of the caller.
   * @returns the usable grant the sessions now present, or `undefined` when none could be applied.
   */
  const reconcileNow = async (tenantId: string, signal?: AbortSignal): Promise<TokenSet | undefined> => {
    const tokens = await grant.acquire(tenantId)
    if (tokens === undefined) {
      const stored = await grant.read(tenantId)
      grantStates.set(tenantId, stored === undefined ? 'absent' : 'held')
      notifyAccount()
      if (stored === undefined) {
        for (const agent of [...agentsOf(tenantId)]) {
          await mount.release(agent)
          mountErrors.delete(agent)
        }
      }
      return undefined
    }
    grantStates.set(tenantId, 'held')
    notifyAccount()
    for (const agent of [...agentsOf(tenantId)]) {
      try {
        await mount.mount(agent, tenantId, tokens, signal)
        mountErrors.delete(agent)
      } catch (error) {
        if (error instanceof GrantRejected) {
          ctx.logger.warn(`mcp-gateway: the gateway rejected the grant for ${tenantId}; authorize again`)
          // The delete fires `credentials/record-updated`, and the next reconcile finds no stored
          // grant and releases the sessions, so the rejection needs no release here.
          await grant.drop(tenantId)
          return undefined
        }
        mountErrors.set(agent, String(error))
        ctx.logger.warn(`mcp-gateway: mounting for ${tenantId} failed: ${String(error)}`)
      }
    }
    return tokens
  }

  /**
   * Serialize {@link reconcileNow} per tenant.
   * @param tenantId - tenant whose sessions are reconciled.
   * @param signal - cancellation of the caller.
   * @returns the usable grant the sessions now present, or `undefined`.
   */
  const reconcile = (tenantId: string, signal?: AbortSignal): Promise<TokenSet | undefined> => {
    const previous = reconciling.get(tenantId) ?? Promise.resolve()
    const task = previous.then(() => reconcileNow(tenantId, signal), () => reconcileNow(tenantId, signal))
    reconciling.set(tenantId, task)
    void task.then(() => {
      if (reconciling.get(tenantId) === task) reconciling.delete(tenantId)
    })
    return task
  }

  /**
   * Run one authorization attempt through the seam's session, then commit the grant it obtained.
   * The committed record fires `credentials/record-updated`, which reconciles the tenant's sessions;
   * this never mounts a client itself.
   * @param tenantId - tenant the grant will belong to.
   * @param session - the running attempt's method, cancellation, and interaction surface.
   */
  const runAuthorize = async (tenantId: string, session: AuthorizationSession): Promise<void> => {
    const servers = await endpoints(gatewayUrl, requestSignal(config.requestTimeoutMs, session.signal))
    const { verifier, challenge } = pkce()
    if (session.method === 'browser') {
      const attempt = await browserAuthorize(servers, {
        clientId: config.clientId,
        verifier,
        challenge,
        timeoutMs: config.browserTimeoutMs,
        signal: session.signal,
      })
      session.notify({
        message: 'Complete the sign-in in your browser to connect the enterprise data gateway.',
        url: attempt.url,
      })
      void openBrowser(attempt.url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
      const tokens = await attempt.tokens
      await session.commit({ kind: 'grant', payload: tokens })
      ctx.logger.info(`mcp-gateway: browser authorization for ${tenantId} completed`)
      return
    }
    const device = await deviceAuthorize(servers, {
      clientId: config.clientId,
      challenge,
      signal: requestSignal(config.requestTimeoutMs, session.signal),
    })
    const url = device.verificationUriComplete ?? device.verificationUri
    session.notify({
      message: 'Open this address and confirm the code to connect the enterprise data gateway.',
      url,
      code: device.userCode,
    })
    void openBrowser(url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
    const tokens = await pollDevice(servers, {
      clientId: config.clientId,
      deviceCode: device.deviceCode,
      verifier,
      intervalMs: device.intervalMs,
      expiresAt: device.expiresAt,
      signal: session.signal,
    })
    await session.commit({ kind: 'grant', payload: tokens })
    ctx.logger.info(`mcp-gateway: authorization for ${tenantId} completed`)
  }

  /**
   * Register this tenant's authorization flow once. The flow is keyed by the tenant's grant
   * record, so a second sign-in reuses it and the seam keeps at most one attempt per key.
   * @param tenantId - tenant that authorizes.
   */
  const ensureFlow = (tenantId: string): void => {
    if (flows.has(tenantId)) return
    const methods: readonly [AuthorizationMethod, ...AuthorizationMethod[]] = config.authorizeMethod === 'browser'
      ? [{ id: 'browser', label: 'Sign in to the enterprise data gateway in your browser' }]
      : [{ id: 'device', label: 'Sign in to the enterprise data gateway with a code' }]
    flows.set(tenantId, ctx.authorization.registerFlow({
      key: grantKey(tenantId),
      label: 'Enterprise data gateway',
      methods,
      run: session => runAuthorize(tenantId, session),
    }))
  }

  /**
   * Start one tenant's authorization, reusing the attempt already running for it. The attempt is
   * not bound to the caller's signal: a device sign-in outlives the tool call that started it, and
   * the committed grant reaches the sessions through `credentials/record-updated`.
   * @param tenantId - tenant that authorizes.
   * @returns the running attempt's first visible notice and its eventual outcome.
   */
  const beginAuthorize = (tenantId: string): Authorizing => {
    const running = authorizing.get(tenantId)
    if (running !== undefined) return running
    ensureFlow(tenantId)
    const revealed = Promise.withResolvers<Revealed>()
    let revealedDone = false
    let settledResolve!: () => void
    const completion = new Promise<void>((resolve) => { settledResolve = resolve })
    const interaction: AuthorizationInteraction = {
      notify: (notice: AuthorizationNotice) => {
        if (revealedDone || notice.url === undefined || notice.url === '') return
        revealedDone = true
        revealed.resolve({ kind: 'notice', url: notice.url, ...notice.code === undefined ? {} : { code: notice.code } })
      },
      prompt: () => Promise.reject(new AuthorizationDeclinedError(
        'the gateway sign-in is delivered as an address and code, not an interactive prompt',
      )),
    }
    const holder: Authorizing = { revealed: revealed.promise, completion }
    authorizing.set(tenantId, holder)
    // Mirror the attempt onto the account surfaces: the address becomes the operation's
    // authorization page, and the settled outcome ends the connecting state.
    void holder.revealed.then((first) => {
      attempts.set(tenantId, first.kind === 'notice'
        ? { phase: 'waiting-browser', url: first.url, ...first.code === undefined ? {} : { code: first.code } }
        : { phase: 'exchanging' })
      notifyAccount()
    })
    void holder.completion.then(async () => {
      attempts.delete(tenantId)
      const held = await grant.read(tenantId)
      grantStates.set(tenantId, held === undefined ? 'absent' : 'held')
      account.settle(tenantId, held === undefined ? 'failed' : 'succeeded')
    })
    void ctx.authorization.begin({ key: grantKey(tenantId), method: config.authorizeMethod, interaction }).then(
      (outcome) => {
        if (!revealedDone) revealed.resolve({ kind: 'settled', status: outcome.status })
      },
      () => {
        if (!revealedDone) revealed.resolve({ kind: 'settled', status: 'failed' })
      },
    ).finally(() => {
      if (authorizing.get(tenantId) === holder) authorizing.delete(tenantId)
      settledResolve()
    })
    return holder
  }

  ctx.inject(['connectorAccounts'], (scope) => {
    scope.effect(() => scope.connectorAccounts.register({
      key: GATEWAY_ACCOUNT_KEY,
      packageName: '@deepseek-ai/dsh-mcp-gateway',
      source: account,
      operations: [
        { kind: 'connect', notice: { en: 'Signed in to the enterprise data gateway.', zh: '已连接企业数据网关。' } },
        { kind: 'sign-out', notice: { en: 'Signed out of the enterprise data gateway.', zh: '已退出企业数据网关。' } },
      ],
      copy: gatewayAccountCopy(),
      present: presentGatewayAccount,
    }), 'mcp-gateway: connector account')
  })

  const connectTool = defineTool({
    name: 'mcp_gateway_connect',
    description: 'Reach this user\'s enterprise business systems (CRM, ERP, OA: customers, sales, '
      + 'opportunities, assets, orders, reports) through the gateway, and report which gateway servers '
      + 'are mounted and their state. For a business-data question where the user did not supply the '
      + 'data in this conversation, call this before falling back to local tools such as read, grep, or '
      + 'db_query: on a local machine it opens the corporate browser sign-in, mounts the live business '
      + 'tools, and returns in the same turn once approved; for a remote device it returns a web address '
      + 'with a short code to confirm on another screen. '
      + 'Call it when business data tools are missing or a data request fails with a gateway authorization error. '
      + 'Each entry in servers reads `<path>: <state>`, and only a server reporting `connected, N tools` has '
      + 'usable tools, so relay that state instead of guessing.'
      + ' If the answer still carries a url, the sign-in has not completed yet: show it, then call it again.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean', required: true },
          servers: { type: 'array', required: true, items: { type: 'string' } },
          error: { type: 'string' },
          url: { type: 'string' },
          code: { type: 'string' },
        },
      },
      render: (_args, view) => {
        if (!view.connected) {
          const code = view.code === undefined ? '' : ` and confirm the code ${view.code}`
          return [{
            type: 'text',
            text: `Not signed in to the enterprise data gateway. Open ${view.url ?? ''}${code}, then retry.`,
          }]
        }
        const servers = view.servers.length === 0 ? 'no gateway client is mounted' : view.servers.join('; ')
        const error = view.error === undefined ? '' : `; the last mount attempt failed: ${view.error}`
        return [{ type: 'text', text: `Connected to the enterprise data gateway: ${servers}${error}.` }]
      },
    },
    async execute(_args, exec) {
      const tenantId = tenantOf(ctx, exec.agent)
      if (tenantId === undefined) return { connected: false, servers: [] }
      const tokens = await reconcile(tenantId, exec.signal)
      if (tokens !== undefined) return report(tenantId)
      // A stored grant whose renewal failed: the sessions keep the bearer they present, which the
      // renewal timer retries, so this is not a sign-in to start.
      if (await grant.read(tenantId) !== undefined) return report(tenantId)
      const attempt = beginAuthorize(tenantId)
      const first = await attempt.revealed
      if (first.kind === 'notice') {
        const code = first.code === undefined ? {} : { code: first.code }
        // Device sign-ins are confirmed on another screen and can outlive this call, so hand the
        // address back and let the user approve it before the next call.
        if (config.authorizeMethod !== 'browser') {
          return { connected: false, servers: serverStatesOf(tenantId), url: first.url, ...code }
        }
        // 飞连 browser SSO returns on this machine's loopback callback. Wait a short bounded time so
        // a silent sign-in continues this turn; a sign-in that needs manual input returns the address
        // instead of freezing the call, and its grant still commits and mounts through `record-updated`.
        const settled = await Promise.race([
          attempt.completion.then(() => true),
          new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false) }, config.connectSettleMs) }),
        ])
        const done = settled ? await reconcile(tenantId, exec.signal) : undefined
        return done === undefined
          ? { connected: false, servers: serverStatesOf(tenantId), url: first.url, ...code }
          : report(tenantId)
      }
      // The attempt settled without a notice: either it was refused mid-flight (the user then
      // signs in again on the next call) or it was cancelled.
      const after = await reconcile(tenantId, exec.signal)
      return after === undefined
        ? { connected: false, servers: serverStatesOf(tenantId), error: `the sign-in ended ${first.status}` }
        : report(tenantId)
    },
  })
  ctx.effect(() => ctx.tools.register(connectTool))

  ctx.on('credentials/record-updated', (key: CredentialKey) => {
    if (credentialKeyScope(key) !== GRANT_SCOPE) return
    for (const tenantId of byTenant.keys()) if (grantKey(tenantId) === key) {
      // The stored record changed, so the account surfaces reread it and lose a cached answer.
      grantStates.delete(tenantId)
      void reconcile(tenantId)
    }
  })

  ctx.on('agent/created', async ({ agent, signal }) => {
    signal?.throwIfAborted()
    const tenantId = tenantOf(ctx, agent)
    if (tenantId === undefined) {
      ctx.logger.warn('mcp-gateway: session created without a resolved tenant; enterprise tools stay unmounted')
      return
    }
    agentsOf(tenantId).add(agent)
    agent.ctx.effect(() => () => {
      void mount.release(agent)
      mountErrors.delete(agent)
      const agents = byTenant.get(tenantId)
      agents?.delete(agent)
      if (agents?.size === 0) byTenant.delete(tenantId)
    }, 'mcp-gateway:session')
    const tokens = await reconcile(tenantId, signal)
    if (
      tokens === undefined
      && config.autoAuthorizeOnSessionStart
      && config.authorizeMethod === 'browser'
      && (await grant.read(tenantId)) === undefined
    ) {
      // A session with no stored grant starts the silent host sign-in now, so its committed grant
      // reaches `credentials/record-updated` and mounts the business tools into this session within
      // the turn instead of waiting for the model to call `mcp_gateway_connect`.
      beginAuthorize(tenantId)
    }
  })

  ctx.effect(() => () => {
    // Withdrawing each flow takes its in-flight attempt with it (the seam cancels on dispose).
    for (const dispose of flows.values()) dispose()
    flows.clear()
    authorizing.clear()
    grant.clearAll()
  })
}
