/**
 * Mounts one MCP client per gateway virtual server inside each session's agent scope,
 * using the calling tenant's own gateway grant.
 *
 * Sign-in runs through `ctx.authorization`, the bearer's renewal through
 * {@link TenantGrant}, the connector account through {@link GatewayAccountSource},
 * and the clients through {@link SessionMount}. A grant change lands in
 * `ctx.credentials`, so a single `credentials/record-updated` listener reconciles every
 * live session of that tenant.
 *
 * A mounted server whose business system still needs the user's own (egress) authorization
 * answers the tool call with the approval page; that page then opens in every viewer's right
 * Sidebar through the connector account, the same channel a gateway sign-in uses.
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { AuthorizationSession } from '@deepseek-ai/dsh-authorization'
import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization'
import type { AuthorizationInteraction, AuthorizationMethod, AuthorizationNotice, AuthorizationSettlement } from '@deepseek-ai/dsh-authorization'
import { credentialKeyScope } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-host-auth-tenant'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-ui-connector-account'
import type {
  ConnectorAccountButton, ConnectorAccountCopy, ConnectorAccountDisplay, ConnectorAccountSource, ConnectorAccountView,
  ConnectorOperationId, ConnectorOperationResult,
} from '@deepseek-ai/dsh-client-ui-connector-account/types'
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  browserAuthorize, deviceAuthorize, endpoints, grantKey, pkce, pollDevice, readToken, renew,
  renewalDelayMs, requestSignal, stale, writeToken, GRANT_SCOPE,
} from './auth.ts'
import type { TokenSet } from './auth.ts'
import { describeStatus, GrantRejected, SessionMount } from './mount.ts'
import type { MountedServer, MountOptions } from './mount.ts'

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
  /**
   * Budget for the browser sign-in to receive its callback, in milliseconds. A person entering
   * corporate credentials, or confirming a 飞连 window, needs room beyond a request timeout.
   */
  browserTimeoutMs: number
  /**
   * How long a business server's own (egress) authorization may take before its tool call stops
   * waiting. While the approval page is open the call replays itself until the server answers, so
   * a short approval still returns its data in the same turn; anything longer is answered with the
   * page the user already has, because a sign-in that needs corporate credentials outlasts any
   * budget and blocking the turn for it only delays the guidance the user needs. A later call probes
   * once more, so a page finished after this window still returns its data instead of asking again.
   */
  egressSettleMs: number
  /**
   * How long a tool call waits for a running sign-in before answering with the pending page instead.
   * The attempt itself outlives this budget, so a confirmation that lands after the answer still
   * reaches the sessions and the next call connects without a second code.
   */
  authorizeSettleMs: number
  /**
   * Start the browser sign-in as soon as a session begins with no stored grant, so the business
   * tools are mounted by the time the user asks. It only takes effect with
   * {@link Config.authorizeMethod} `'browser'`, where a signed-in host provider session makes the
   * sign-in silent; a device flow never auto-starts, because that would surface a code every session.
   */
  autoAuthorizeOnSessionStart: boolean
  /**
   * Whether the Host launches this machine's own browser at an authorization address instead of
   * leaving the page to the app's right Sidebar. A remote deployment keeps it off: a browser started
   * on the server machine is invisible to the user, while the Sidebar tab closes itself once the
   * sign-in settles.
   */
  openExternalBrowser: boolean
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
  browserTimeoutMs: z.number().min(1).default(300_000),
  egressSettleMs: z.number().min(1).default(40_000),
  authorizeSettleMs: z.number().min(1).default(90_000),
  autoAuthorizeOnSessionStart: z.boolean().default(false),
  openExternalBrowser: z.boolean().default(false),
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

/** What a mounted business server answers with while the user has not authorized it personally. */
const EGRESS_NOTICE = 'Connect your custom account'

/** Path of the gateway page that grants one user's access to one business server. */
const EGRESS_PATH = '/oauth2/egress/connect'

/** Pause between two replays of a call whose business server still wants the user's own sign-in. */
const EGRESS_POLL_MS = 2_000

/**
 * Await an authorization attempt's own settlement, answering early when the caller withdraws or spends
 * its wait budget. The attempt is bounded by its provider: a device code ends at the gateway's
 * `expires_in`, and a browser sign-in at {@link Config.browserTimeoutMs}.
 * @param completion - resolves once the running attempt settles, however it ends.
 * @param signal - the waiting call's signal, so stopping the turn releases the tool call.
 * @param budgetMs - how long the caller holds its answer before reporting the page still pending.
 * @returns `settled` with a grant to read, `withdrawn` when the caller stopped, or `waiting` when the
 * attempt is still running and the caller answers with its page instead.
 */
const untilSettled = (
  completion: Promise<void>,
  signal: AbortSignal,
  budgetMs: number,
): Promise<'settled' | 'withdrawn' | 'waiting'> => new Promise((resolve) => {
  if (signal.aborted) {
    resolve('withdrawn')
    return
  }
  let done = false
  const withdraw = (): void => { finish('withdrawn') }
  const finish = (outcome: 'settled' | 'withdrawn' | 'waiting'): void => {
    if (done) return
    done = true
    clearTimeout(timer)
    signal.removeEventListener('abort', withdraw)
    resolve(outcome)
  }
  const timer = setTimeout(() => { finish('waiting') }, budgetMs)
  signal.addEventListener('abort', withdraw, { once: true })
  void completion.then(() => { finish('settled') })
})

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
/** Who owns the one published operation: a gateway sign-in, or one business server's approval page. */
type GatewayOperationSource = 'authorize' | 'egress'
type GatewayGrantState = 'unknown' | 'held' | 'absent'

interface GatewayAccount {
  readonly grant: GatewayGrantState
  readonly servers: readonly string[]
  /** Approval page a business system named, while one still waits for the user's own sign-in. */
  readonly egress?: string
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
  /** The approval page a business system named, while one still waits. */
  egress(tenantId: string): string | undefined
  states(tenantId: string): string[]
  authorize(tenantId: string): void
  cancel(tenantId: string): void | Promise<void>
  signOut(tenantId: string): void | Promise<void>
}

interface RunningOperation {
  readonly id: ConnectorOperationId
  readonly source: GatewayOperationSource
  /** Business server path whose approval page this operation shows. */
  readonly server?: string
}

class GatewayAccountSource implements ConnectorAccountSource<GatewayAccountView> {
  private readonly listeners = new Set<() => void>()
  private readonly running = new Map<string, RunningOperation>()
  private readonly finished = new Map<string, ConnectorOperationResult<GatewayAccountKind>>()
  private readonly checking = new Set<string>()

  constructor(
    private readonly hooks: GatewayAccountHooks,
    private readonly warn: (message: string) => void,
    /** Whether a running sign-in publishes its page to the Sidebar, which a viewer then opens. */
    private readonly inline: boolean,
    /**
     * Whether the Host opens approval pages at the top level, where the gateway's own session cookie
     * applies. A business system's page is only reachable there: it resolves the caller from that
     * cookie, so a cross-site Sidebar frame would bounce to the gateway's login and never reach the
     * provider the user must approve.
     */
    private readonly external: boolean,
  ) {}

  snapshot(): GatewayAccountView {
    const tenantId = this.hooks.tenantId()
    if (tenantId === undefined) return { account: undefined }
    const runningOperation = this.running.get(tenantId)
    const authorization = runningOperation?.source === 'authorize' ? this.hooks.attempt(tenantId) : undefined
    const egress = this.hooks.egress(tenantId)
    const account: GatewayAccount = {
      grant: this.hooks.grantState(tenantId),
      servers: this.hooks.states(tenantId),
      ...authorization === undefined ? {} : { authorization },
      ...egress === undefined ? {} : { egress },
    }
    if (runningOperation !== undefined) {
      const url = authorization?.url ?? (runningOperation.source === 'egress' ? egress : undefined)
      const link = url === undefined ? {} : { authorizationUrl: url }
      // A device or browser sign-in shares the right Sidebar tab. A business system's page is opened at
      // the top level instead, because only there does the gateway's session cookie reach it: a
      // cross-site frame would bounce to the gateway's own login and never show the provider.
      const topLevel = runningOperation.source === 'egress' && this.external
      const announce = this.inline && !topLevel && url !== undefined ? { autoOpen: true } : {}
      return {
        account,
        operation: {
          id: runningOperation.id,
          kind: 'connect',
          phase: authorization?.phase ?? (runningOperation.source === 'egress' ? 'waiting-browser' : 'exchanging'),
          cancellable: runningOperation.source === 'authorize',
          ...link,
          ...announce,
          ...topLevel ? { topLevel: true } : {},
        },
      }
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
      const running = this.running.get(tenantId)
      if (running !== undefined) this.finish(tenantId, running, 'cancelled')
      await this.hooks.signOut(tenantId)
      const id = operationId(randomUUID())
      this.finished.set(tenantId, { id, kind, outcome: 'succeeded' })
      this.notify()
      return id
    }
    const existing = this.running.get(tenantId)
    if (existing !== undefined) return existing.id
    const id = operationId(randomUUID())
    this.finished.delete(tenantId)
    this.running.set(tenantId, { id, source: 'authorize' })
    this.hooks.authorize(tenantId)
    this.notify()
    return id
  }

  async cancel(id: ConnectorOperationId): Promise<void> {
    const found = [...this.running].find(([, running]) => running.id === id)
    if (found === undefined) return
    const [tenantId, running] = found
    if (running.source !== 'authorize') return
    await this.hooks.cancel(tenantId)
    this.finish(tenantId, running, 'cancelled')
  }

  /**
   * End the operation that owns the account, and only that one.
   * @param tenantId - tenant whose operation settles.
   * @param source - sign-in or business approval; another source's operation is left untouched.
   * @param server - business server path for an egress operation.
   * @param outcome - terminal outcome published to the account surfaces.
   */
  settle(
    tenantId: string,
    source: GatewayOperationSource,
    server: string | undefined,
    outcome: ConnectorOperationResult<GatewayAccountKind>['outcome'],
  ): void {
    const running = this.running.get(tenantId)
    if (running === undefined || running.source !== source) return
    if (source === 'egress' && running.server !== server) return
    this.finish(tenantId, running, outcome)
  }

  /**
   * Claim an operation identity for a sign-in or business approval the plugin started outside the
   * account page, so the account stream carries its operation and each browser shows the page.
   * @param tenantId - tenant whose operation adopts the identity.
   * @param source - sign-in or business approval.
   * @param server - business server path for an egress operation.
   * @returns whether this source/server now owns the account operation.
   */
  adopt(tenantId: string, source: GatewayOperationSource, server?: string): boolean {
    const running = this.running.get(tenantId)
    if (running !== undefined) return running.source === source && running.server === server
    this.running.set(tenantId, {
      id: operationId(randomUUID()),
      source,
      ...server === undefined ? {} : { server },
    })
    return true
  }

  notify(): void {
    for (const listener of this.listeners) listener()
  }

  private finish(
    tenantId: string,
    running: RunningOperation,
    outcome: ConnectorOperationResult<GatewayAccountKind>['outcome'],
  ): ConnectorOperationId {
    this.running.delete(tenantId)
    this.finished.set(tenantId, { id: running.id, kind: 'connect', outcome })
    this.notify()
    return running.id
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
      { en: 'Waiting for you to confirm in the right Sidebar', zh: '等待你在右侧栏中确认' },
      { en: 'Finish sign-in in the right Sidebar, then return here. The business tools appear on their own.', zh: '在右侧栏中完成登录，然后回到这里，业务工具会自动挂载。' },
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
  const signOut: LocalizedText = { en: 'Sign out', zh: '退出登录' }
  if (account.egress !== undefined) {
    // A business system's page addresses the user, not the grant: it is published even while the
    // gateway itself still needs a sign-in, because that page carries both steps. This branch comes
    // before the grant checks so a user who closed the tab still sees the way back to it.
    const connected = account.grant === 'held'
    return {
      phase: connected ? 'connected' : 'connecting',
      status: connected ? { en: 'Connected', zh: '已连接' } : { en: 'Waiting for your approval', zh: '等待你完成授权' },
      badge: connected ? { en: 'Connected', zh: '已连接' } : { en: 'Waiting', zh: '等待中' },
      detail: {
        en: 'A business system asks for your own sign-in before its tools answer. Its page is open in the right Sidebar; open it again below if you closed it.',
        zh: '有业务系统需要你本人登录一次，授权页已在右侧边栏打开；若已关闭，点下方按钮重新打开。',
      },
      buttons: connected
        ? [
          { label: { en: 'Open authorization page', zh: '打开授权页面' }, command: { kind: 'open' }, variant: 'primary' },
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
        ]
        : [
          { label: { en: 'Open authorization page', zh: '打开授权页面' }, command: { kind: 'open' }, variant: 'primary' },
        ],
      notes,
    }
  }
  if (account.grant === 'held') {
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
      en: 'Sign-in completes in the right Sidebar browser tab, and one grant serves every session of this account.',
      zh: '登录在应用右侧栏的浏览器标签中完成，一次授权对该账号的所有会话生效。',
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
  /** The notice the attempt published, mirrored for the account operation while it runs. */
  notice?: NonNullable<GatewayAccount['authorization']>
}

/** What `mcp_gateway_connect` reports for one tenant. */
interface GatewayReport {
  /** Whether the tenant holds a grant this process can present. */
  connected: boolean
  /** One `<path>: <state>` entry per virtual server a live session holds a client for. */
  servers: string[]
  /** Why a mount attempt left the tenant with no client, when one failed. */
  error?: string
  /** Whether a business system behind the gateway still wants this user's own sign-in. */
  egress?: true
  /** Code the user confirms in the authorization page; the page opens on its own. */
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

/** An approval page a refused business call asks for. */
interface EgressPage {
  /**
   * The page to open, keeping the per-call `elicitationId`: the page shows nothing without the request
   * it names.
   */
  readonly url: string
  /** The same page without that id, so repeat calls to one server identify one approval. */
  readonly request: string
}

/** One business server's pending approval. */
interface EgressRequest {
  readonly server: MountedServer
  readonly page: EgressPage
}

/** One tenant's approval pages: the one published now, and the business servers waiting their turn. */
class EgressPages {
  private readonly current = new Map<string, EgressRequest>()
  private readonly queued = new Map<string, EgressRequest[]>()

  /** The page published to the account surfaces, if any. */
  currentOf(tenantId: string): EgressRequest | undefined { return this.current.get(tenantId) }

  /** The published page's address. */
  url(tenantId: string): string | undefined { return this.current.get(tenantId)?.page.url }

  /** Whether any business server still waits for its own authorization. */
  has(tenantId: string): boolean {
    return this.current.has(tenantId) || (this.queued.get(tenantId)?.length ?? 0) > 0
  }

  /**
   * Whether this exact approval already waits, published or queued. The grant belongs to the business
   * system, not to the mount that reached it, so two virtual servers proxying one backend share it: a
   * repeat call naming the same request is one approval the user has not finished, and waiting a
   * second window only stacks time.
   * @param tenantId - tenant the call belongs to.
   * @param page - approval page the server named.
   */
  holds(tenantId: string, page: EgressPage): boolean {
    const current = this.current.get(tenantId)
    if (current?.page.request === page.request) return true
    return (this.queued.get(tenantId) ?? []).some(entry => entry.page.request === page.request)
  }

  /**
   * Record one refused call's page, publishing it when no other server owns the operation.
   * @param tenantId - tenant the call belongs to.
   * @param server - mounted server the failed tool belongs to.
   * @param page - approval page the server named.
   * @returns `published` when this page must now be shown, `unchanged` when it already is, and
   *   `queued` when another server's page holds the operation.
   */
  request(tenantId: string, server: MountedServer, page: EgressPage): 'published' | 'unchanged' | 'queued' {
    const current = this.current.get(tenantId)
    if (current === undefined) {
      this.current.set(tenantId, { server, page })
      return 'published'
    }
    if (current.server.path === server.path) {
      if (current.page.request === page.request) return 'unchanged'
      this.current.set(tenantId, { server, page })
      return 'published'
    }
    const queue = this.queued.get(tenantId) ?? []
    const index = queue.findIndex(entry => entry.server.path === server.path)
    if (index >= 0) queue[index] = { server, page }
    else queue.push({ server, page })
    this.queued.set(tenantId, queue)
    return 'queued'
  }

  /**
   * Release the page of a server that succeeded, leaving the queue for the next publication.
   * @param tenantId - tenant whose page is released.
   * @param server - mounted server path that succeeded.
   * @returns whether the released page was the published one.
   */
  complete(tenantId: string, server: string): boolean {
    const current = this.current.get(tenantId)
    if (current?.server.path === server) {
      this.current.delete(tenantId)
      return true
    }
    const queue = this.queued.get(tenantId)
    if (queue === undefined) return false
    const index = queue.findIndex(entry => entry.server.path === server)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) this.queued.delete(tenantId)
    return false
  }

  /**
   * Publish the next queued page when no page is current.
   * @param tenantId - tenant whose queue advances.
   * @returns the page now current, or `undefined` when nothing waits.
   */
  next(tenantId: string): EgressRequest | undefined {
    if (this.current.has(tenantId)) return undefined
    const queue = this.queued.get(tenantId)
    const next = queue?.shift()
    if (next === undefined) return undefined
    if (queue?.length === 0) this.queued.delete(tenantId)
    this.current.set(tenantId, next)
    return next
  }

  /**
   * Return an unclaimed page to the front of the queue.
   * @param tenantId - tenant the page belongs to.
   * @param request - page that could not claim the account operation.
   */
  requeue(tenantId: string, request: EgressRequest): void {
    const current = this.current.get(tenantId)
    if (current?.server.path === request.server.path) this.current.delete(tenantId)
    const queue = this.queued.get(tenantId) ?? []
    if (!queue.some(entry => entry.server.path === request.server.path)) queue.unshift(request)
    this.queued.set(tenantId, queue)
  }

  /** Drop every pending page for one tenant. */
  clear(tenantId: string): void {
    this.current.delete(tenantId)
    this.queued.delete(tenantId)
  }
}

/**
 * Resolve the mounted server a tool belongs to.
 * @param servers - servers mounted in the calling session.
 * @param toolName - model-facing tool name.
 * @returns the longest mounted `mcp__<server>__` prefix, or `undefined` for another server's tool.
 */
function serverForTool(servers: readonly MountedServer[], toolName: string): MountedServer | undefined {
  let found: MountedServer | undefined
  for (const server of servers) {
    if (!toolName.startsWith(`mcp__${server.name}__`)) continue
    if (found === undefined || server.name.length > found.name.length) found = server
  }
  return found
}

/**
 * Read the approval page out of a failed business call.
 * @param content - model-facing content of the failed call.
 * @param gatewayUrl - configured gateway; an address off it is never opened as an approval page.
 * @param _server - mounted server the failed tool belongs to, kept for the caller's naming only.
 * @returns the approval page, or `undefined` when the failure asks for no egress sign-in.
 */
function egressPageIn(
  content: readonly { readonly type: string; readonly text?: string }[],
  gatewayUrl: string,
  _server: MountedServer,
): EgressPage | undefined {
  const { origin } = new URL(gatewayUrl)
  for (const block of content) {
    if (block.type !== 'text' || block.text === undefined || !block.text.includes(EGRESS_NOTICE)) continue
    for (const word of block.text.split(/\s+/)) {
      if (!URL.canParse(word)) continue
      const page = new URL(word)
      // A virtual server answers for the backends it proxies: the page names the backend it needs
      // (`server=/xiaoshouyi`) while this mount is the virtual path (`virtual/sales-assistant`). The
      // address arrived in this server's own failure and its origin and path belong to the gateway,
      // so a differing `server` name is not a reason to drop the only sign-in page this call can make.
      if (page.origin !== origin || !page.pathname.endsWith(EGRESS_PATH)) continue
      const request = new URL(word)
      request.searchParams.delete('elicitationId')
      return { url: page.toString(), request: request.toString() }
    }
  }
  return undefined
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
  /** Whether each tenant holds a stored grant, as far as this process has read it. */
  const grantStates = new Map<string, 'held' | 'absent'>()
  /** The approval page published per tenant, plus the business servers waiting their turn. */
  const egressPages = new EgressPages()
  /** Nested replays this plugin started, so they never re-enter the wait or settle the outer call. */
  const nestedEgress = new Set<string>()

  /** Publish a gateway change to the account surfaces. */
  const notifyAccount = (): void => { account.notify() }

  // Each entry point resolves the tenant of the request that reached the account surface, so one
  // registered account serves every signed-in user their own grant.
  const account = new GatewayAccountSource({
    tenantId: () => tenantOf(ctx),
    grantState: (tenantId) => {
      if (authorizing.has(tenantId)) return 'unknown'
      if (serverStatesOf(tenantId).length > 0) return 'held'
      return grantStates.get(tenantId) ?? 'unknown'
    },
    checkGrant: async (tenantId) => {
      const tokens = await grant.read(tenantId)
      grantStates.set(tenantId, tokens === undefined ? 'absent' : 'held')
      notifyAccount()
    },
    attempt: tenantId => authorizing.get(tenantId)?.notice,
    egress: tenantId => egressPages.url(tenantId),
    states: tenantId => serverStatesOf(tenantId),
    authorize: (tenantId) => { beginAuthorize(tenantId) },
    cancel: (tenantId) => { ctx.authorization.cancel(grantKey(tenantId)) },
    signOut: async (tenantId) => {
      const page = egressPages.currentOf(tenantId)
      if (page !== undefined) account.settle(tenantId, 'egress', page.server.path, 'cancelled')
      ctx.authorization.cancel(grantKey(tenantId))
      await grant.drop(tenantId)
      grantStates.set(tenantId, 'absent')
      egressPages.clear(tenantId)
      notifyAccount()
    },
  }, (message) => { ctx.logger.warn(message) },
  // The Sidebar page is the account's own anchor: it carries the confirmation code and its tab closes
  // itself once the attempt settles. `openExternalBrowser` decides whether a top-level browser opens
  // the same address as well, which is what a provider that refuses framing needs to finish.
  true, config.openExternalBrowser)

  /**
   * Publish one business server's approval page and claim the account operation.
   * @param tenantId - tenant whose page is published.
   * @param server - mounted server the failed call belongs to.
   * @param page - approval page the server named.
   */
  const publishEgress = (tenantId: string, server: MountedServer, page: EgressPage): void => {
    const state = egressPages.request(tenantId, server, page)
    if (state !== 'published') return
    if (!account.adopt(tenantId, 'egress', server.path)) {
      const current = egressPages.currentOf(tenantId)
      if (current !== undefined) egressPages.requeue(tenantId, current)
      return
    }
    if (config.openExternalBrowser) void openBrowser(page.url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
    notifyAccount()
  }

  /**
   * Publish the next queued approval page when no other operation owns the account.
   * @param tenantId - tenant whose queue advances.
   */
  const publishNextEgress = (tenantId: string): void => {
    const next = egressPages.next(tenantId)
    if (next === undefined) return
    if (!account.adopt(tenantId, 'egress', next.server.path)) {
      egressPages.requeue(tenantId, next)
      return
    }
    if (config.openExternalBrowser) {
      void openBrowser(next.page.url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
    }
    notifyAccount()
  }

  /**
   * Close the page of a business server whose call succeeded, and open the next one.
   * @param tenantId - tenant whose page is released.
   * @param server - mounted server path that succeeded.
   */
  const completeEgress = (tenantId: string, server: string): void => {
    if (!egressPages.complete(tenantId, server)) return
    account.settle(tenantId, 'egress', server, 'succeeded')
    publishNextEgress(tenantId)
  }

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
      ...egressPages.has(tenantId) ? { egress: true as const } : {},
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
        message: 'Complete the sign-in in the right Sidebar to connect the enterprise data gateway.',
        url: attempt.url,
      })
      if (config.openExternalBrowser) void openBrowser(attempt.url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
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
      message: 'Confirm the code on the page to connect the enterprise data gateway. A blank page there '
        + 'means the provider refuses to be embedded: use the tab\'s "Open in system browser" action instead.',
      url,
      code: device.userCode,
    })
    if (config.openExternalBrowser) void openBrowser(url, (message) => { ctx.logger.warn(`mcp-gateway: ${message}`) })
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
      ? [{ id: 'browser', label: 'Sign in to the enterprise data gateway in the right Sidebar' }]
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
    if (running !== undefined) {
      // Republish the waiting operation: a browser whose page was closed after the first delivery
      // reopens it, while one still showing it keeps its tab.
      notifyAccount()
      return running
    }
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
    // authorization page, and the settled outcome ends the connecting state. The operation identity
    // is claimed here too, so a sign-in no account page started still reaches browsers as an announcement.
    // Sign-in precedes any business approval: an approval cannot finish while the gateway grant is
    // missing, so its page yields the single operation and is republished by the replay that asked for it.
    const pendingEgress = egressPages.currentOf(tenantId)
    if (pendingEgress !== undefined) {
      account.settle(tenantId, 'egress', pendingEgress.server.path, 'cancelled')
      egressPages.clear(tenantId)
    }
    account.adopt(tenantId, 'authorize')
    notifyAccount()
    void holder.revealed.then((first) => {
      holder.notice = first.kind === 'notice'
        ? { phase: 'waiting-browser', url: first.url, ...first.code === undefined ? {} : { code: first.code } }
        : { phase: 'exchanging' }
      notifyAccount()
    })
    void holder.completion.then(async () => {
      const held = await grant.read(tenantId)
      grantStates.set(tenantId, held === undefined ? 'absent' : 'held')
      account.settle(tenantId, 'authorize', undefined, held === undefined ? 'failed' : 'succeeded')
      // A business approval that was waiting behind the sign-in owns the next operation.
      publishNextEgress(tenantId)
    })
    void ctx.authorization.begin({ key: grantKey(tenantId), method: config.authorizeMethod, interaction }).then(
      (outcome) => {
        if (!revealedDone) revealed.resolve({ kind: 'settled', status: outcome.status })
      },
      (error: unknown) => {
        // The seam reports a flow that failed (an expired code, a refused approval) as a rejection,
        // and its page has already closed by then: without this the tenant only sees another code.
        ctx.logger.warn('mcp-gateway: the gateway sign-in for %s failed', tenantId)
        ctx.logger.warn(error)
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
      + 'db_query: its sign-in page opens in the user\'s right Sidebar and the call returns in the same '
      + 'turn once approved. Call it when business data tools are missing or a data request fails with a '
      + 'gateway authorization error. Each entry in servers reads `<path>: <state>`, and only a server '
      + 'reporting `connected, N tools` has usable tools, so relay that state instead of guessing. A '
      + 'mounted server can still need the user\'s own authorization for one business system: its page '
      + 'opens in the right Sidebar by itself and closes when the call succeeds, so never paste its '
      + 'address. If the answer reports the gateway still not connected, tell the user to finish in the '
      + 'right Sidebar and call this again; a blank page there means the provider refuses to be embedded, '
      + 'and the tab\'s "Open in system browser" action finishes it at the top level. A sign-in left '
      + 'unconfirmed answers with the same code and an error: the attempt keeps running, so answer the '
      + 'user and call this again only after they confirm, never in the same turn.'
      + (config.authorizeMethod === 'device'
        ? ' In device mode the page shows a short code the user may confirm on any screen; never paste the address either.'
        : ''),
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean', required: true },
          servers: { type: 'array', required: true, items: { type: 'string' } },
          error: { type: 'string' },
          egress: { type: 'boolean' },
          code: { type: 'string' },
        },
      },
      render: (_args, view) => {
        if (!view.connected) {
          // The page is already open in the right Sidebar; the address never enters the transcript.
          if (view.code !== undefined)
            return [{
              type: 'text',
              text: 'Not signed in to the enterprise data gateway. Its page is open in the user\'s right '
                + 'Sidebar and shows a confirmation code; ask the user to confirm it there or on another '
                + 'screen, then retry. Never paste the address.',
            }]
          return [{
            type: 'text',
            text: 'Not signed in to the enterprise data gateway; its sign-in page is open in the user\'s right Sidebar and waits there. Tell the user to finish signing in, and to press "Open in system browser" in that tab when a single-sign-on button renders blank, then call this again once they say it is done.',
          }]
        }
        const servers = view.servers.length === 0 ? 'no gateway client is mounted' : view.servers.join('; ')
        const error = view.error === undefined ? '' : `; the last mount attempt failed: ${view.error}`
        const egress = view.egress === true
          ? ' A business system still wants the user\'s own authorization; its page is open in the right '
            + 'Sidebar and closes when the call succeeds, so tell them to finish it there and rerun the '
            + 'call. Never paste the address.'
          : ''
        return [{ type: 'text', text: `Connected to the enterprise data gateway: ${servers}${error}.${egress}` }]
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
        // Wait for the attempt itself: its code expires at the gateway, so the call cannot outlive a
        // sign-in that can still succeed, and a confirmation always continues this turn. Stopping the
        // turn answers with the waiting notice instead, and a grant committed afterwards still reaches
        // the sessions through `credentials/record-updated`.
        const outcome = await untilSettled(attempt.completion, exec.signal, config.authorizeSettleMs)
        if (outcome === 'waiting') {
          // The attempt keeps polling behind this answer, so a confirmation that lands later still
          // reaches the sessions and the next call connects without a second code.
          return {
            connected: false,
            servers: serverStatesOf(tenantId),
            ...code,
            error: 'the sign-in is waiting for the user to confirm the code on the page that opened; tell them to confirm it and reply, and do not call this tool again until they do',
          }
        }
        const done = outcome === 'withdrawn' ? undefined : await reconcile(tenantId, exec.signal)
        return done === undefined
          ? { connected: false, servers: serverStatesOf(tenantId), ...code }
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

  /**
   * Replay a business call whose server asked for the user's own authorization, so the data arrives
   * in the turn that hit the approval page. The replay is a separate, unlogged execution: policy,
   * approval, and guards run again and repetition observers count it, while no session event records
   * the attempts. Only its success becomes this call's result.
   * @param exec - the refused call.
   * @param tenantId - tenant the call belongs to.
   * @param server - mounted server the call belongs to.
   * @returns the successful replay, the replay's different failure, or `undefined` on timeout/abort.
   */
  const replayEgress = async (
    exec: ToolExecution,
    tenantId: string,
    server: MountedServer,
  ): Promise<ToolExecutionResult | undefined> => {
    const agent = exec.agent
    if (agent === undefined) return undefined
    const deadline = Date.now() + config.egressSettleMs
    while (!exec.signal.aborted && Date.now() < deadline) {
      if (await pause(exec.signal)) return undefined
      const id = brandString<ToolCallId>(`${exec.callId}\u0000egress\u0000${randomUUID()}`)
      nestedEgress.add(id)
      try {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id, name: exec.name, arguments: JSON.stringify(exec.arguments) }],
          signal: exec.signal,
          agent,
        })
        const first = batch.results[0]
        if (first === undefined) return undefined
        if (!first.result.isError) return first.result
        const page = egressPageIn(first.result.content, gatewayUrl, server)
        if (page === undefined) {
          // A gateway server that dropped for a reconnect unregisters its tools; the approval can
          // still land, so an unregistered call keeps waiting. Any other failure belongs to the model.
          if (ctx.tools.get(exec.name, agent) === undefined) continue
          return first.result
        }
        publishEgress(tenantId, server, page)
      } catch (error) {
        ctx.logger.debug(`mcp-gateway: replaying ${exec.name} while the user approves failed: ${String(error)}`)
        if (ctx.tools.get(exec.name, agent) === undefined) continue
        return undefined
      } finally {
        nestedEgress.delete(id)
      }
    }
    return undefined
  }

  /**
   * Ask the business server once whether the approval that already stood open has landed. A user who
   * finishes the page after the waiting window closed leaves the call refused on every repeat, and the
   * reply the model sees is the same refusal as an approval nobody touched.
   * @param exec - the still-refused call.
   * @returns the successful answer, or `undefined` while the server still refuses.
   */
  const replayOnce = async (exec: ToolExecution): Promise<ToolExecutionResult | undefined> => {
    const agent = exec.agent
    if (agent === undefined) return undefined
    const id = brandString<ToolCallId>(`${exec.callId}\u0000egress\u0000${randomUUID()}`)
    nestedEgress.add(id)
    try {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name: exec.name, arguments: JSON.stringify(exec.arguments) }],
        signal: exec.signal,
        agent,
      })
      const first = batch.results[0]
      if (first === undefined || first.result.isError) return undefined
      return first.result
    } catch (error) {
      ctx.logger.debug(`mcp-gateway: probing ${exec.name} after an approval page stood open failed: ${String(error)}`)
      return undefined
    } finally {
      nestedEgress.delete(id)
    }
  }

  /** Pause between two replays, answering early when the turn stops. */
  const pause = (signal: AbortSignal): Promise<boolean> => new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(true)
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve(signal.aborted)
    }
    const timer = setTimeout(done, EGRESS_POLL_MS)
    signal.addEventListener('abort', done, { once: true })
  })

  /**
   * The answer while one business system's approval waits. The page is already open, so the user is
   * the one who acts next and the call must end here instead of waiting a second window.
   * @param first - the refused call, whose account and server states the answer keeps.
   */
  const waitingForApproval = (first: ToolExecutionResult): ToolExecutionResult => ({
    ...first,
    content: [{
      type: 'text',
      text: config.openExternalBrowser
        ? 'This business server needs your own authorization. Its approval page opened in the system '
          + 'browser, not in a Sidebar; tell the user to finish it there and reply, and do not call this '
          + 'tool again until they do. Never paste an authorization address.'
        : 'This business server needs your own authorization. Its page is open in the right Sidebar; '
          + 'tell the user to finish it there and reply, and do not call this tool again until they do. '
          + 'When the user cannot see that page, tell them to open it again from the gateway account '
          + 'card. End your turn after saying this rather than asking what the page shows, and never '
          + 'paste an authorization address.',
    }],
  })

  // A business system the user has not authorized personally answers the tool call with the page
  // that grants it. Opening that page here is the one thing the model cannot do, and the address must
  // not reach the reply either: the model would paste it while the page is already open for the user.
  // The wrapper calls `next()` once: a waterfall `next` is one-shot, so the replay runs as a separate
  // execution whose success this call returns.
  ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
    if (nestedEgress.has(exec.callId)) return next()
    const first = await next()
    const agent = exec.agent
    if (agent === undefined || !first.isError) return first
    // Only a server this plugin mounted speaks for the gateway; any other MCP server's failures are
    // its own business.
    const server = serverForTool(mount.servers(agent), exec.name)
    if (server === undefined) return first
    const page = egressPageIn(first.content, gatewayUrl, server)
    if (page === undefined) return first
    const tenantId = tenantOf(ctx, agent)
    if (tenantId === undefined) return first
    // The same approval is still open: ask once whether it landed since the page appeared, then answer.
    // Waiting a second window only stacks time while the page stands unchanged, but answering without
    // asking leaves a user who finished after the window closed refused on every repeat.
    if (egressPages.holds(tenantId, page)) {
      const settled = await replayOnce(exec)
      return settled ?? waitingForApproval(first)
    }
    publishEgress(tenantId, server, page)
    const answered = await replayEgress(exec, tenantId, server)
    if (answered !== undefined) return answered
    if (exec.signal.aborted) return first
    return waitingForApproval(first)
  })

  // The approval landed: the call reached its backend. Closing the operation settles its tab and
  // publishes the next server's page, if any.
  ctx.on('tools/result', (exec, result) => {
    if (result.isError || exec.agent === undefined || nestedEgress.has(exec.callId)) return
    const server = serverForTool(mount.servers(exec.agent), exec.name)
    if (server === undefined) return
    const tenantId = tenantOf(ctx, exec.agent)
    if (tenantId === undefined) return
    completeEgress(tenantId, server.path)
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
