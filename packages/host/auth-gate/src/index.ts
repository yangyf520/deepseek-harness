/**
 * auth-gate host plugin: OAuth identity resolution and HTTP gate.
 * Provides multi-provider OAuth login (Feishu, DingTalk, WeCom, WeChat),
 * identity cookie management, and user info injection into the SPA.
 * @module @deepseek-ai/dsh-host-auth-gate
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialKey, credentialRef, type CredentialRecord, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { TLSSocket } from 'node:tls'
import { dirname } from 'node:path'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Who each request's operator is; absent when this plugin is not mounted. */
    authIdentity?: AuthIdentity
  }
}

/* ── Runtime state ────────────────────────────────────────────────────── */

/** Derived fields `apply` populates once per host process; the plugin is a singleton. */
interface Runtime {
  adminUsers: string[]
  identitySecret: string | undefined
  identityCookieMaxAgeSec: number
  oauthHttpTimeoutMs: number
  stateTtlMs: number
  maxPendingStates: number
  /** Whether at least one channel is configured well enough to sign someone in. */
  enforcing: boolean
}

const DEFAULT_RUNTIME: Runtime = {
  adminUsers: [],
  identitySecret: undefined,
  identityCookieMaxAgeSec: 86_400,
  oauthHttpTimeoutMs: 15_000,
  stateTtlMs: 600_000,
  maxPendingStates: 1_000,
  enforcing: false,
}

let runtime: Runtime = { ...DEFAULT_RUNTIME }
let activeChannels: Record<string, ChannelConfig> = {}

/* ── Identity types ─────────────────────────────────────────────────────── */

/** Authenticated user derived from OAuth provider. */
export interface AuthUser {
  appId?: string
  tenantKey?: string
  provider: string
  userId: string
  displayName?: string
  englishName?: string
  /**
   * The employer's staff number. The identity provider's directory owns it, not
   * the signed-in user, so unlike {@link AuthUser.englishName} it can authorize.
   */
  employeeId?: string
  /** Feishu staff number from `employee_no`, distinct from {@link AuthUser.employeeId} when both exist. */
  employeeNo?: string
  /** Department display names, joined when the account belongs to more than one. */
  departmentName?: string
  /** Custom department numbers, not `open_department_id`. */
  departmentId?: string
  avatarUrl?: string
  /**
   * When this cookie was minted, in epoch milliseconds. The browser drops the
   * cookie at `Max-Age`, but a transport that captured the request headers keeps
   * presenting it, so the Host checks this itself. Absent on a cookie minted
   * before this field existed: it stays accepted until the browser expires it.
   */
  issuedAt?: number
}

/** Browser principal carrying the authenticated user. */
const IDENTITY_COOKIE = 'dsh-identity'

/**
 * Derive the role from the `adminUsers` allowlist — server-authoritative, never from the cookie.
 * @param user - identity resolved from an OAuth callback.
 * @returns `admin` when the staff number or provider user id is allowlisted, otherwise `member`.
 */
function resolveRole(user: AuthUser): 'admin' | 'member' {
  if (runtime.adminUsers.length === 0) return 'member'
  // A display name or English name is editable by the user at the identity
  // provider, so neither may grant a role. The staff number (this tenant sets its
  // directory id as the Feishu `user_id`) and the immutable provider `open_id` are
  // both provider-owned, so either may match the allowlist; the staff number wins.
  const candidates = [user.employeeId, user.userId]
  return runtime.adminUsers.some(entry => candidates.some(
    value => typeof value === 'string' && value.trim().toLowerCase() === entry,
  )) ? 'admin' : 'member'
}

/* ── Helpers ────────────────────────────────────────────────────────────── */

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.split(':')[0]
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

function pathnameOf(req: IncomingMessage): string {
  return new URL(req.url ?? '/', 'http://x').pathname
}

/**
 * A carrier of the identity cookie header: Node request headers, a Fetch
 * `Headers`, or a plain header record. Connection admission names its Peer
 * from the last two before any HTTP request exists.
 */
export type IdentityHeaders =
  | IncomingMessage['headers']
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>

/**
 * The `cookie` header of one request or header set.
 * @param headers - Node request headers, a Fetch `Headers`, or a plain header record.
 * @returns the cookie header, or `undefined` when none is present.
 */
function cookieHeaderOf(headers: IdentityHeaders): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get('cookie') ?? undefined
  const value = (headers as Readonly<Record<string, string | readonly string[] | undefined>>)['cookie']
  return typeof value === 'string' ? value : value?.join('; ')
}

/**
 * Parse a header set's `cookie` header into name/value pairs.
 * @param headers - headers carrying the cookie.
 * @returns every cookie the headers carry; empty when they send none.
 */
function parseCookies(headers: IdentityHeaders): Record<string, string> {
  const cookie = cookieHeaderOf(headers)
  if (!cookie) return {}
  return Object.fromEntries(
    cookie.split(';').map((c): [string, string] => {
      const [k, ...v] = c.trim().split('=')
      return [k ?? '', v.join('=')]
    }),
  )
}

/**
 * Whether one request reached the Host over a transport a browser treats as protected.
 * @param req - incoming HTTP request.
 * @returns true for direct TLS, or for a fronting proxy that reports `https`.
 */
function isSecureRequest(req: IncomingMessage): boolean {
  if (req.socket instanceof TLSSocket) return true
  const forwarded = req.headers['x-forwarded-proto']
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded
  return proto?.split(',')[0]?.trim() === 'https'
}

/**
 * The origin the client used to reach this request: the scheme it negotiated
 * (direct TLS, or a fronting proxy reporting `https`) plus the `Host` header.
 * Redirection targets follow this instead of a configured address, so the same
 * build works on loopback, a LAN address, a hostname, or a TLS-terminating proxy.
 * `X-Forwarded-Host` is never read: any client can set it, and a redirect built
 * from it would carry the launch token to an address this process did not verify.
 * @param req - incoming HTTP request.
 * @returns the absolute origin, or `undefined` when the request names no host.
 */
function requestOrigin(req: IncomingMessage): string | undefined {
  const rawHost = req.headers.host
  const host = typeof rawHost === 'string' ? rawHost : rawHost?.[0]
  if (host === undefined || host === '') return undefined
  return `${isSecureRequest(req) ? 'https:' : 'http:'}//${host}`
}

/**
 * Pin the verified identity onto the response.
 * @param req - request naming the scheme the browser used, so a Host behind a TLS
 * terminating proxy issues a `Secure` cookie while plain-http loopback does not.
 * @param res - response to set the cookie on.
 * @param user - authenticated user whose public claims travel in the payload.
 */
function setIdentityCookie(req: IncomingMessage, res: ServerResponse, user: AuthUser): void {
  const { issuedAt: _i, ...safe } = user
  const json = Buffer.from(JSON.stringify({ ...safe, issuedAt: Date.now() })).toString('base64url')
  // `SameSite=Lax` stays fixed: this cookie is only ever first-party, so `None`
  // would widen exposure with no consumer while `Strict` would drop the top-level
  // navigation returning from the identity provider.
  const secure = isSecureRequest(req) ? '; Secure' : ''
  res.setHeader('set-cookie', `${IDENTITY_COOKIE}=${signIdentity(json)}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${runtime.identityCookieMaxAgeSec}`)
}

/**
 * Expire the identity cookie with the same attributes `setIdentityCookie`
 * writes, so a browser matches and drops it. Sign-out reaches `/auth/logout`.
 * @param req - request whose secure scheme selects the `Secure` attribute.
 * @param res - response to write the clearing `set-cookie` header on.
 */
function clearIdentityCookie(req: IncomingMessage, res: ServerResponse): void {
  const secure = isSecureRequest(req) ? '; Secure' : ''
  res.setHeader('set-cookie', `${IDENTITY_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`)
}

/** Cache for the identity HMAC key; `apply` populates it from `Config.identitySecret` when set. */
let identityKeyCache: Buffer | undefined

/**
 * The key authenticating every identity cookie. `apply` pins it from
 * `Config.identitySecret` so replicas agree; otherwise the first start
 * generates one and persists it under `$DSH_HOME/state`, so a restart does not
 * invalidate live sessions.
 * @returns the HMAC key for identity payloads.
 */
function identityKey(): Buffer {
  if (identityKeyCache !== undefined) return identityKeyCache
  const pinned = runtime.identitySecret?.trim()
  if (pinned !== undefined && pinned !== '') {
    identityKeyCache = Buffer.from(pinned, 'utf8')
    return identityKeyCache
  }
  const path = dshHomePath('state', 'identity-cookie.key')
  try {
    identityKeyCache = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64url')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const generated = randomBytes(32)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, generated.toString('base64url'), { mode: 0o600 })
    identityKeyCache = generated
  }
  return identityKeyCache
}

/** Sign one JSON payload as `<payload>.<hmac>`. */
function signIdentity(json: string): string {
  return `${json}.${createHmac('sha256', identityKey()).update(json).digest('base64url')}`
}

/**
 * Verify a signed identity payload.
 * @param raw - the cookie value as `<payload>.<hmac>`.
 * @returns the payload, or undefined when the signature is absent or wrong.
 */
function verifyIdentity(raw: string): string | undefined {
  const dot = raw.lastIndexOf('.')
  if (dot <= 0) return undefined
  const json = raw.slice(0, dot)
  const signature = raw.slice(dot + 1)
  const expected = createHmac('sha256', identityKey()).update(json).digest('base64url')
  if (signature.length !== expected.length) return undefined
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? json : undefined
}

/**
 * Whether a decoded cookie payload carries the identity fields the Host reads.
 * @param value - parsed JSON from a signed identity cookie.
 * @returns whether the payload is a usable {@link AuthUser}.
 */
function isAuthUser(value: unknown): value is AuthUser {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.provider === 'string' && typeof record.userId === 'string'
}

/**
 * Whether a cookie's mint time is still inside the configured lifetime.
 * A payload minted before {@link AuthUser.issuedAt} existed carries none and
 * stays accepted: the browser expires it at `Max-Age`, and rejecting it would
 * sign every live browser out on upgrade.
 * @param issuedAt - claimed mint time from the cookie payload.
 * @returns whether the claim is absent, or a finite time inside the lifetime.
 */
function isFreshIssue(issuedAt: unknown): boolean {
  if (issuedAt === undefined) return true
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return false
  return Date.now() - issuedAt <= runtime.identityCookieMaxAgeSec * 1_000
}

/**
 * Read the authenticated user from the signed identity cookie.
 * @param headers - headers carrying the identity cookie.
 * @returns the user the cookie proves, or undefined when it is absent, unsigned, malformed, or past its lifetime.
 */
function userFromHeaders(headers: IdentityHeaders): AuthUser | undefined {
  const raw = parseCookies(headers)[IDENTITY_COOKIE]
  if (!raw) return undefined
  const json = verifyIdentity(raw)
  if (json === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(json, 'base64url').toString())
    if (!isAuthUser(parsed) || !isFreshIssue(parsed.issuedAt)) return undefined
    const channel = activeChannels[parsed.provider]
    if (runtime.enforcing && (!channel?.enabled || (channel.preset === 'feishu'
      && (parsed.appId !== channel.appId || !parsed.tenantKey)))) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Request identity as the gate reports it: the cookie's claims plus the role the
 * Host's allowlist decides, which a cookie never carries.
 */
export type GateIdentity = AuthUser & { role: 'admin' | 'member' }

/**
 * Identify the operator one request signs for, with the role the Host decides.
 * @param request - HTTP request or WebSocket upgrade carrying the identity cookie.
 * @returns the identity and its server-authoritative role, or `undefined` when its cookie is absent, unsigned, or malformed.
 */
function identityOf(request: IncomingMessage): GateIdentity | undefined {
  const user = userFromHeaders(request.headers)
  return user === undefined ? undefined : { ...user, role: resolveRole(user) }
}

/**
 * Reply OAuth may start on a device that scanned the settings QR and has no DSH
 * identity cookie. A present cookie must still name the pending owner.
 * @param request - login or callback request.
 * @param channelId - Feishu channel that owns the pending grant.
 * @param intent - pending reply authorization, if the UUID is still live.
 * @returns whether this request may continue the reply authorization.
 */
function replyRequestAllowed(
  request: IncomingMessage,
  channelId: string,
  intent: { matches(user: GateIdentity | undefined): boolean } | undefined,
): boolean {
  if (!intent) return false
  const user = identityOf(request)
  return user === undefined || (user.provider === channelId && intent.matches(user))
}

/**
 * Request identity seam: who each HTTP request or WebSocket upgrade names.
 * A Host that mounts no gate names nobody, which is the single-user answer.
 */
export class AuthIdentity extends Service {
  claimSignedUser?: (user: GateIdentity) => void
  claimedTenant?: (provider: string, app: string, owner: string) => string | undefined

  private replyChannel(app: string) {
    const matches = Object.entries(this.channels).filter(([, item]) => item.enabled && item.preset === 'feishu' && item.appId === app)
    return matches.length === 1 ? matches[0] : undefined
  }

  /**
   * @param app - configured application.
   * @param owner - application-scoped open ID.
   * @returns the organization verified at sign-in, if uniquely bound.
   */
  replyTenant(app: string, owner: string): string | undefined {
    const channel = this.replyChannel(app)
    return channel && this.claimedTenant?.(channel[0], app, owner)
  }
  /**
   * @param app - configured Feishu application.
   * @param owner - registered account in the claimed tenant.
   * @returns Host-only credentials for the managed private message client.
   */
  replyGrant(app: string, owner: string) {
    const tenant = this.replyTenant(app, owner)
    const entry = enabledChannels(this.channels).find(([, c]) => c.preset === 'feishu' && c.appId === app)
    const store = this.ctx.get('credentials')
    const account = JSON.stringify([app, owner])
    const registration = this.personal.get(account)
    if (!tenant || !entry || !store || !registration) return undefined
    const { intents } = this.oauth
    const [provider, channel] = entry
    const key = credentialKey('auth-gate', 'feishu-' + createHash('sha256').update(JSON.stringify([app, tenant, owner])).digest('hex'))
    const valid = () => this.personal.get(account) === registration && this.replyTenant(app, owner) === tenant
    const ctx = this.ctx
    return {
      async canSearch() {
        const record = await store.readRecord(key)
        return Boolean(record && valid() && readGrant(record).contacts)
      },
      async token() {
        const record = await store.readRecord(key)
        if (!record || !valid()) return undefined
        const cached = readGrant(record)
        if (cached.until > Date.now()) return cached.access
        const updated = await store.modifyRecord(key, async (current) => {
          if (!current || !valid()) return undefined
          const grant = readGrant(current)
          if (grant.until > Date.now()) return undefined
          const preset = effectivePreset(channel)
          const secret = await resolveAppSecret(ctx, channel)
          const response = await fetch(preset.tokenUrl, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: grant.refresh,
              client_id: app, client_secret: secret }), signal: AbortSignal.timeout(runtime.oauthHttpTimeoutMs),
          })
          if (!response.ok) throw new Error('Feishu refresh failed')
          const next = parseGrant(await response.json())
          const user = await fetchUserInfo(preset, next.access)
          if (!valid() || user.open_id !== owner || user.tenant_key !== tenant) throw new Error('Feishu account changed')
          return { kind: 'grant', payload: next }
        })
        return updated && valid() ? readGrant(updated).access : undefined
      },
      login(offer: (link: string) => void, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted()
        if (!valid()) return Promise.reject(new Error('Expired authorization'))
        const id = randomUUID()
        return new Promise((resolve, reject) => {
          const finish = (ok = false) => {
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
            intents.delete(id)
            if (ok) resolve()
            else reject(new Error('Feishu approval incomplete'))
          }
          const cancel = () => { finish() }
          const timer = setTimeout(cancel, runtime.stateTtlMs)
          signal.addEventListener('abort', cancel, { once: true })
          intents.set(id, {
            account,
            matches: user => valid() && user?.provider === provider && user.appId === app
              && user.userId === owner && user.tenantKey === tenant,
            async save(data) {
              const payload = parseGrant(data)
              await store.modifyRecord(key, () => {
                if (!valid() || !intents.has(id)) throw new Error('Expired authorization')
                return Promise.resolve({ kind: 'grant' as const, payload })
              })
              finish(true)
            },
            cancel,
          })
          offer('/auth/login/' + encodeURIComponent(provider) + '?reply=' + id)
        })
      },
      async logout() {
        if (!valid()) throw new Error('Expired authorization')
        for (const intent of intents.values()) if (intent.account === account) intent.cancel()
        await store.deleteRecord(key)
      },
    }
  }

  /** The tenant plugin resolves previously claimed roots for background work without a request. */
  claimedRoot?: (provider: string, userId: string, onClaim?: (root: string) => void) => string | undefined

  /**
   * Find a previously claimed tenant directory without creating a claim from unverified input.
   * @param app - OAuth application of a background task.
   * @param userId - provider-issued account ID.
   * @param onClaim - Start background work inside the verified member context.
   * @returns a private working directory only for an enabled, uniquely matched Feishu channel.
   */
  replyRoot(app: string, userId: string, onClaim?: (root: string) => void): string | undefined {
    const channel = this.replyChannel(app)
    if (!channel) return undefined
    if (this.claimedTenant && !this.replyTenant(app, userId)) return undefined
    return this.claimedRoot?.(channel[0], userId, onClaim)
  }

  /** The tenant plugin checks the active user and the session directory together. */
  replyUser?: (cwd: string) => GateIdentity | undefined

  /**
   * Resolve the operator of a private Web knowledge session under the same OAuth app.
   * @param app - application used by the account profiles.
   * @param cwd - original session directory.
   * @returns an open ID only inside the current tenant's private space.
   */
  knowledgeOwner(app: string, cwd: string): string | undefined {
    const user = this.replyUser?.(cwd)
    if (!user) return undefined
    if (this.claimedTenant && (user.appId !== app || !user.tenantKey
      || this.replyTenant(app, user.userId) !== user.tenantKey)) return undefined
    const channel = this.channels[user.provider]
    if (!channel?.enabled || channel.preset !== 'feishu' || channel.appId !== app || !this.replyRoot(app, user.userId)) return undefined
    return user.userId
  }

  private readonly enrollments = new Map<string, (owner: string, request: unknown) => Promise<unknown>>()

  /**
   * Allow a signed-in Feishu user to request an account in one application.
   * @param app - OAuth app enabled for self-service.
   * @param enroll - handler receiving the signed identity separately from untrusted input.
   * @returns registration disposer.
   */
  registerEnrollment(app: string, enroll: (owner: string, request: unknown) => Promise<unknown>): () => void {
    if (this.enrollments.has(app)) throw new Error('Duplicate reply enrollment')
    this.enrollments.set(app, enroll)
    return () => { this.enrollments.delete(app) }
  }

  private readonly personal = new Map<string, (request: unknown) => Promise<unknown>>()
  private readonly directories = new Map<string, () => Promise<FeishuDirectory>>()

  /**
   * Bind one settings handler to an application-scoped OAuth identity.
   * @param app - Feishu application.
   * @param owner - verified open ID.
   * @param handle - feature request handler.
   * @returns registration disposer.
   */
  registerReply(app: string, owner: string, handle: (request: unknown) => Promise<unknown>): () => void {
    const key = JSON.stringify([app, owner])
    if (this.personal.has(key)) throw new Error('Duplicate personal reply account')
    const registration = (input: unknown) => {
      if (this.personal.get(key) !== registration) return Promise.reject(new Error('Expired registration'))
      return handle(input)
    }
    this.personal.set(key, registration)
    return () => {
      if (this.personal.get(key) !== registration) return
      this.personal.delete(key)
      for (const intent of this.oauth.intents.values()) if (intent.account === key) intent.cancel()
    }
  }

  /**
   * Look up the private reply handler for a signed-in account.
   * @param app - server-configured OAuth app.
   * @param owner - signed identity.
   * @returns the current user's handler, if mounted.
   */
  replyFor(app: string, owner: string): ((request: unknown) => Promise<unknown>) | undefined {
    const handle = this.personal.get(JSON.stringify([app, owner]))
    const enroll = this.enrollments.get(app)
    return handle ?? (enroll && this.replyRoot(app, owner) ? input => enroll(owner, input) : undefined)
  }


  /**
   * @param ctx - owning Host plugin Context.
   * @param channels - enabled OAuth channels.
   * @param oauth - requests shared only by this gate and its routes.
   */
  constructor(ctx: Context, private readonly channels: Record<string, ChannelConfig> = {}, private readonly oauth = new OAuthFlows()) {
    super(ctx, 'authIdentity')
  }

  /**
   * Identify the operator a request signs for.
   * @param request - HTTP request or WebSocket upgrade carrying the identity cookie.
   * @returns the identity with its server-authoritative role, or `undefined` when the request carries none.
   */
  userOf(request: IncomingMessage): GateIdentity | undefined {
    return identityOf(request)
  }

  /**
   * Bind one directory reader to an application-scoped OAuth identity.
   * @param app - Feishu application.
   * @param owner - verified open ID.
   * @param read - lookup that uses the account's already granted directory access.
   * @returns registration disposer.
   */
  registerDirectory(app: string, owner: string, read: () => Promise<FeishuDirectory>): () => void {
    const key = JSON.stringify([app, owner])
    if (this.directories.has(key)) throw new Error('Duplicate directory reader')
    this.directories.set(key, read)
    return () => {
      if (this.directories.get(key) !== read) return
      this.directories.delete(key)
    }
  }

  /**
   * Fill staff number and department for the personal settings page.
   * Cookie claims stay unchanged when no reader is registered or the lookup is unavailable.
   * @param user - identity already verified from the request cookie.
   * @returns the same identity, with directory fields when the account's registered profile can read them.
   */
  async withDirectory(user: GateIdentity): Promise<GateIdentity> {
    const read = user.appId ? this.directories.get(JSON.stringify([user.appId, user.userId])) : undefined
    if (!read) return user
    try {
      return { ...user, ...await read() }
    } catch (_directoryUnavailable) {
      // Directory fields stay absent when the registered account profile cannot read them.
      return user
    }
  }

  /**
   * Identify the operator a header set signs for, for a caller that holds request
   * headers without a request: Connection admission names its Peer before any
   * HTTP request exists.
   * @param headers - headers carrying the identity cookie.
   * @returns the identity with its server-authoritative role, or `undefined` when the headers carry none.
   */
  userOfHeaders(headers: IdentityHeaders): GateIdentity | undefined {
    const user = userFromHeaders(headers)
    return user === undefined ? undefined : { ...user, role: resolveRole(user) }
  }

  /**
   * Whether a request presented an identity cookie at all, whatever its state.
   * A transport that captured its request headers keeps presenting the cookie
   * after it expires or is signed out, so a consumer must tell that apart from
   * an entry that never named a user.
   * @param request - HTTP request or WebSocket upgrade carrying the identity cookie.
   * @returns whether a non-empty identity cookie is present.
   */
  claimsIdentity(request: IncomingMessage): boolean {
    const raw = parseCookies(request.headers)[IDENTITY_COOKIE]
    return raw !== undefined && raw !== ''
  }

  /**
   * Whether this Host can sign anyone in: one enabled channel carries a complete
   * OAuth configuration. Without it the gate admits every request unnamed, so a
   * consumer that requires a named tenant cannot hold that line and has to say so
   * instead of refusing in silence.
   * @returns true when a signed-in request can reach {@link AuthIdentity.userOf}.
   */
  enforcing(): boolean {
    return runtime.enforcing
  }
}

/* ── OAuth presets ──────────────────────────────────────────────────────── */

interface OAuth2Preset {
  authorizeUrl: string
  tokenUrl: string
  userinfoUrl: string
  scope: string
  claims: { userId: string; displayName?: string; englishName?: string; employeeId?: string; avatar?: string }
}

const OAUTH2_PRESETS = {
  feishu: {
    authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
    tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
    userinfoUrl: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
    scope: 'contact:user.base:readonly contact:contact.base:readonly contact:user.employee_number:read contact:user.department:readonly contact:department.base:readonly',
    claims: { userId: 'open_id', displayName: 'name', englishName: 'en_name', employeeId: 'user_id', avatar: 'avatar_url' },
  },
  dingtalk: {
    authorizeUrl: 'https://login.dingtalk.com/oauth2/auth',
    tokenUrl: 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
    userinfoUrl: 'https://api.dingtalk.com/v1.0/contact/users/me',
    scope: 'openid',
    claims: { userId: 'unionId', displayName: 'nick', avatar: 'avatarUrl' },
  },
  wecom: {
    authorizeUrl: 'https://open.weixin.qq.com/connect/oauth2/authorize',
    tokenUrl: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
    userinfoUrl: 'https://qyapi.weixin.qq.com/cgi-bin/user/getuserinfo',
    scope: 'snsapi_base',
    claims: { userId: 'UserId', displayName: 'Name', avatar: 'Avatar' },
  },
  'wechat-scan': {
    authorizeUrl: 'https://open.weixin.qq.com/connect/qrconnect',
    tokenUrl: 'https://api.weixin.qq.com/sns/oauth2/access_token',
    userinfoUrl: 'https://api.weixin.qq.com/sns/userinfo',
    scope: 'snsapi_login',
    claims: { userId: 'openid', displayName: 'nickname', avatar: 'headimgurl' },
  },
} as const satisfies Record<string, OAuth2Preset>

/** Preset ids this build ships: the providers whose endpoints and claim names are known. */
type BuiltinPreset = keyof typeof OAUTH2_PRESETS

/** One configured login channel. */
interface ChannelConfig {
  /** Provider whose OAuth protocol and identity claims the channel uses. */
  preset: BuiltinPreset
  /** Whether this channel accepts login requests. */
  enabled: boolean
  /** Provider application that issued the user identifier. */
  appId: string
  /** Inline secret (typically an env reference from `cordis.yml`). */
  appSecret?: string
  /** Credential ref name resolved through `ctx.credentials`. */
  appSecretRef?: string
  /** Callback registered with the identity provider. */
  redirectUri: string
  /** Override the preset's authorize endpoint for a private or self-hosted identity provider. */
  authorizeUrl?: string
  /** Override the preset's token endpoint; the platform's exchange protocol still applies. */
  tokenUrl?: string
  /** Override the preset's userinfo endpoint; the platform's claim mapping still applies. */
  userinfoUrl?: string
}

/** Resolve one channel's endpoints: the built-in preset, with any per-channel override applied. */
function effectivePreset(channel: ChannelConfig): OAuth2Preset {
  const base = OAUTH2_PRESETS[channel.preset]
  return {
    authorizeUrl: channel.authorizeUrl ?? base.authorizeUrl,
    tokenUrl: channel.tokenUrl ?? base.tokenUrl,
    userinfoUrl: channel.userinfoUrl ?? base.userinfoUrl,
    scope: base.scope,
    claims: base.claims,
  }
}

const PROVIDER_LABELS: Record<string, string> = {
  feishu: '飞书 Feishu', dingtalk: '钉钉 DingTalk', wecom: '企业微信 WeCom', 'wechat-scan': '微信扫码 WeChat',
}

/** True when at least one channel is fully configured. */
function hasCredentials(channel: ChannelConfig): boolean {
  return (channel.appSecret !== undefined && channel.appSecret !== '') ||
    (channel.appSecretRef !== undefined && channel.appSecretRef !== '')
}

function gateActive(channels: Record<string, ChannelConfig>): boolean {
  for (const channel of Object.values(channels)) {
    if (!channel.enabled) continue
    if (channel.appId && hasCredentials(channel) && channel.redirectUri) return true
  }
  return false
}

function enabledChannels(channels: Record<string, ChannelConfig>): [string, ChannelConfig][] {
  return Object.entries(channels).filter(([, c]) =>
    c.enabled && Boolean(c.appId && hasCredentials(c) && c.redirectUri))
}

/* ── OAuth flow ─────────────────────────────────────────────────────────── */

/**
 * Pick the callback address the provider should return to. A configured
 * loopback redirect follows the request's authority and scheme, so the same
 * build serves loopback, a LAN address, a hostname, and a TLS-terminating
 * proxy; any other host keeps the configured value.
 * @param configured - redirect URI from the channel configuration.
 * @param req - incoming request whose Host and protocol name the reachable address.
 * @returns the redirect URI to send to the provider.
 */
function effectiveRedirectUri(
  configured: string,
  req: IncomingMessage,
): string {
  const origin = requestOrigin(req)
  if (origin === undefined) return configured
  try {
    const redirect = new URL(configured)
    const request = new URL(origin)
    if (!isLoopbackHostname(redirect.hostname)) return configured
    redirect.protocol = request.protocol
    redirect.hostname = request.hostname
    redirect.port = request.port
    return redirect.toString()
  } catch {
    return configured
  }
}

interface CredentialsResolve {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
}

async function resolveAppSecret(ctx: Context, channel: ChannelConfig): Promise<string> {
  if (channel.appSecret !== undefined && channel.appSecret !== '') return channel.appSecret
  if (channel.appSecretRef === undefined || channel.appSecretRef === '') {
    throw new Error('channel needs appSecret or appSecretRef')
  }
  const credentials = ctx.get('credentials') as CredentialsResolve | undefined
  if (!credentials) throw new Error('ctx.credentials is required to resolve appSecretRef')
  const resolved = await credentials.resolve(credentialRef(channel.appSecretRef))
  if (!resolved) throw new Error(`credential "${channel.appSecretRef}" is not configured`)
  return resolved.value
}
// Feishu user-identity reads need im:message:readonly; lark-cli search also validates reaction access.
const replyScopes = [
  'search:message',
  'im:message:readonly',
  'im:message.p2p_msg:get_as_user',
  'im:message.send_as_user',
  'im:message.reactions:read',
]
class OAuthFlows {
  readonly intents = new Map<string, {
    account: string
    matches(user: GateIdentity | undefined): boolean
    save(data: unknown): Promise<void>
    cancel(): void
  }>()
  readonly pendingStates = new Map<string, { reply?: string; channelId: string; expiresAt: number; redirectUri: string }>()
}

function parseGrant(data: unknown) {
  if (!data || typeof data !== 'object' || !('scope' in data) || typeof data.scope !== 'string'
    || !('access_token' in data) || typeof data.access_token !== 'string' || !data.access_token
    || !('refresh_token' in data) || typeof data.refresh_token !== 'string' || !data.refresh_token
    || !('expires_in' in data) || typeof data.expires_in !== 'number' || data.expires_in <= 0
    || ('code' in data && data.code !== 0)) throw new Error('Incomplete Feishu grant')
  const scopes = new Set(data.scope.split(/[\s,]+/u))
  if (!replyScopes.every(scope => scopes.has(scope))) throw new Error('Missing private message permissions')
  return { contacts: scopes.has('contact:user:search'), access: data.access_token, refresh: data.refresh_token, until: Date.now() + data.expires_in * 1000 }
}

function readGrant(record: CredentialRecord) {
  const value = record.kind === 'grant' && record.payload
  if (!value || typeof value !== 'object' || !('access' in value) || typeof value.access !== 'string' || !value.access
    || !('refresh' in value) || typeof value.refresh !== 'string' || !value.refresh
    || !('until' in value) || typeof value.until !== 'number') throw new Error('Invalid Feishu grant')
  return { contacts: 'contacts' in value && value.contacts === true, access: value.access, refresh: value.refresh, until: value.until }
}

function pruneExpiredStates({ pendingStates }: OAuthFlows, now = Date.now()): void {
  for (const [state, entry] of pendingStates) {
    if (entry.expiresAt <= now) pendingStates.delete(state)
  }
}

function channelIdFromPath(pathname: string, prefix: string): string {
  if (!pathname.startsWith(prefix)) return ''
  return pathname.slice(prefix.length).split('/').filter(Boolean)[0] ?? ''
}

async function exchangeCode(
  channel: ChannelConfig, preset: OAuth2Preset, code: string, secret: string, redirectUri: string,
): Promise<{ token: string; data: unknown }> {
  if (channel.preset === 'wecom') {
    const url = new URL(preset.tokenUrl)
    url.searchParams.set('corpid', channel.appId)
    url.searchParams.set('corpsecret', secret)
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(runtime.oauthHttpTimeoutMs) })
    const data = await res.json() as Record<string, string>
    return { token: data.access_token ?? '', data }
  }
  const payload = {
    grant_type: 'authorization_code', client_id: channel.appId,
    client_secret: secret, code, redirect_uri: redirectUri,
  }
  const useJson = channel.preset === 'feishu' || channel.preset === 'dingtalk'
  const res = await fetch(preset.tokenUrl, {
    method: 'POST',
    body: useJson ? JSON.stringify(payload) : new URLSearchParams(payload),
    headers: { 'content-type': useJson ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(runtime.oauthHttpTimeoutMs),
  })
  if (!res.ok) throw new Error('Token exchange failed')
  const data = await res.json() as Record<string, unknown>
  const errCode = data.code
  if (typeof errCode === 'number' && errCode !== 0) {
    throw new Error('Token exchange failed')
  }
  const token = data.access_token ?? data.user_access_token
  if (typeof token !== 'string' || !token) throw new Error('token exchange returned no access_token')
  return { token, data }
}

async function fetchUserInfo(preset: OAuth2Preset, token: string): Promise<Record<string, string>> {
  const res = await fetch(preset.userinfoUrl, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(runtime.oauthHttpTimeoutMs),
  })
  if (!res.ok) throw new Error('Identity lookup failed')
  const data = await res.json() as { code?: number; data?: Record<string, string> }
  if (typeof data.code === 'number' && data.code !== 0) {
    throw new Error('Identity lookup failed')
  }
  const nested = data.data
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) return nested
  return data as Record<string, string>
}

/** Directory fields shown on the personal settings page. */
export interface FeishuDirectory {
  employeeNo?: string
  departmentName?: string
  departmentId?: string
}

function mapClaims(preset: OAuth2Preset, raw: Record<string, string>): AuthUser {
  const user: AuthUser = { provider: 'oauth2', userId: raw[preset.claims.userId] ?? '' }
  const dn = preset.claims.displayName ? raw[preset.claims.displayName] : undefined
  if (dn !== undefined) user.displayName = dn
  const en = preset.claims.englishName ? raw[preset.claims.englishName] : undefined
  if (en !== undefined) user.englishName = en
  const emp = preset.claims.employeeId ? raw[preset.claims.employeeId] : undefined
  if (emp !== undefined && emp !== '') user.employeeId = emp
  const av = preset.claims.avatar ? raw[preset.claims.avatar] : undefined
  if (av !== undefined) user.avatarUrl = av
  return user
}

/* ── Route handlers ─────────────────────────────────────────────────────── */

/**
 * The login entry a reader clicks to start over: the sole channel's own URL when
 * one is enabled, so the link is one redirect deep, and the channel list
 * otherwise.
 * @param channels - configured login channels.
 * @returns the path to offer on a retry.
 */
function loginEntryHref(channels: Record<string, ChannelConfig>): string {
  const enabled = enabledChannels(channels)
  const sole = enabled.length === 1 ? enabled[0] : undefined
  return sole === undefined ? '/auth' : `/auth/login/${encodeURIComponent(sole[0])}`
}

/**
 * Answer one failed login attempt with a page the reader can act on.
 * An expired or replayed `state`, a cancelled consent, a channel that is no
 * longer configured, and a provider error would otherwise end in bare text that
 * leaves no route back into the product, which is what a refresh or a saved
 * callback link produces. The status keeps its exact meaning for logs and
 * monitors; the body names the cause and links to the login entry. Redirecting
 * is not an option: one enabled channel makes `/auth` start OAuth at once, so a
 * failure that returns there repeats the provider round trip forever.
 * @param res - response to answer.
 * @param status - status describing the failure.
 * @param reason - one-line cause in the reader's terms, already localized.
 * @param channels - configured login channels, for the retry link.
 */
function renderLoginRetry(
  res: ServerResponse,
  status: number,
  reason: string,
  channels: Record<string, ChannelConfig>,
): void {
  const href = loginEntryHref(channels)
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>登录未完成 · Sign-in incomplete</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.5 system-ui;background:#0b0d10;color:#e8eaed}
.card{width:min(360px,90vw);padding:24px;border:1px solid #333;border-radius:12px;background:#14181d}
h1{margin:0 0 12px;font-size:18px}p{margin:0 0 20px;color:#a8b0ba}
a{display:block;padding:10px;background:#3370ff;color:#fff;text-decoration:none;border-radius:6px;text-align:center}</style>
</head><body><div class="card"><h1>登录未完成 · Sign-in incomplete</h1><p>${reason}</p>
<a href="${href}">重新登录 · Sign in again</a></div></body></html>`)
}

/** GET /auth — redirect to sole channel or show minimal login links. */
function landingHandler(oauth: OAuthFlows, channels: Record<string, ChannelConfig>, req: IncomingMessage, res: ServerResponse): void {
  const enabled = enabledChannels(channels)
  if (enabled.length === 0) { res.writeHead(503); res.end('No OAuth channels configured'); return }
  const sole = enabled[0]
  if (enabled.length === 1 && sole !== undefined) {
    beginLogin(oauth, channels, sole[0], req, res)
    return
  }
  const links = enabled.map(([id]) =>
    `<a href="/auth/login/${encodeURIComponent(id)}" style="display:block;padding:10px;margin:8px 0;background:#333;color:#fff;text-decoration:none;border-radius:6px;text-align:center">${PROVIDER_LABELS[id] ?? id}</a>`,
  ).join('')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Sign in</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.5 system-ui;background:#0b0d10;color:#e8eaed}
.card{width:min(320px,90vw);padding:24px;border:1px solid #333;border-radius:12px;background:#14181d}h1{margin:0 0 16px;font-size:18px}</style>
</head><body><div class="card"><h1>Sign in</h1>${links}</div></body></html>`)
}

/** GET /auth/login/:channel — begin OAuth for a specific channel. */
function loginHandler(oauth: OAuthFlows, channels: Record<string, ChannelConfig>, req: IncomingMessage, res: ServerResponse): void {
  const channelId = channelIdFromPath(pathnameOf(req), '/auth/login/')
  beginLogin(oauth, channels, channelId, req, res)
}

function beginLogin(oauth: OAuthFlows, channels: Record<string, ChannelConfig>, channelId: string,
  req: IncomingMessage, res: ServerResponse): void {
  const channel = channels[channelId]
  if (!channel || !channel.enabled) {
    renderLoginRetry(res, 404, '该登录方式当前不可用。 · This sign-in method is unavailable.', channels)
    return
  }
  const { pendingStates, intents } = oauth
  const reply = new URL(req.url ?? '', 'http://x').searchParams.get('reply')
  if (reply && (channel.preset !== 'feishu' || !replyRequestAllowed(req, channelId, intents.get(reply)))) {
    res.writeHead(403).end()
    return
  }
  pruneExpiredStates(oauth)
  // Login URLs are unauthenticated, so the pending map needs a hard bound:
  // drop the oldest attempt instead of letting any caller grow process memory.
  while (pendingStates.size >= runtime.maxPendingStates) {
    const oldest = pendingStates.keys().next().value
    if (oldest === undefined) break
    pendingStates.delete(oldest)
  }
  const state = randomUUID()
  const redirectUri = effectiveRedirectUri(channel.redirectUri, req)
  pendingStates.set(state, { ...reply && { reply }, channelId, expiresAt: Date.now() + runtime.stateTtlMs, redirectUri })
  const preset = effectivePreset(channel)
  const url = new URL(preset.authorizeUrl)
  url.searchParams.set('client_id', channel.appId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', reply ? [preset.scope, 'offline_access', 'contact:user:search', ...replyScopes].join(' ') : preset.scope)
  url.searchParams.set('state', state)
  if (channel.preset === 'wechat-scan') url.searchParams.set('appid', channel.appId)
  const secure = isSecureRequest(req) ? '; Secure' : ''
  res.writeHead(302, { location: url.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'set-cookie': `dsh_oauth_state=${state}; Path=/auth/callback; HttpOnly; SameSite=Lax${secure}; Max-Age=${Math.ceil(runtime.stateTtlMs / 1000)}` })
  res.end()
}

/** GET /auth/callback/:channel — OAuth callback, exchanges code for identity. */
async function callbackHandler(
  ctx: Context, oauth: OAuthFlows, channels: Record<string, ChannelConfig>,
  req: IncomingMessage, res: ServerResponse,
): Promise<void> {
  const channelId = channelIdFromPath(pathnameOf(req), '/auth/callback/')
  const channel = channels[channelId]
  if (!channel || !channel.enabled) {
    ctx.logger.error('auth-gate callback: channel not found or disabled', { channelId, hasChannel: !!channel })
    renderLoginRetry(res, 404, '该登录方式当前不可用。 · This sign-in method is unavailable.', channels)
    return
  }
  const url = new URL(req.url ?? '', 'http://x')
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const { pendingStates, intents } = oauth
  if (!code && state && parseCookies(req.headers).dsh_oauth_state === state) {
    const pending = pendingStates.get(state)
    if (pending?.reply && pending.channelId === channelId) {
      intents.get(pending.reply)?.cancel()
      pendingStates.delete(state)
      res.writeHead(403).end()
      return
    }
  }
  if (!code) {
    ctx.logger.error('auth-gate callback: provider returned no code')
    renderLoginRetry(res, 400, '登录被取消或未返回结果，请重新登录。 · The provider returned no sign-in result. Start again.', channels)
    return
  }
  pruneExpiredStates(oauth)
  const pending = state ? pendingStates.get(state) : undefined
  if (!pending || pending.channelId !== channelId || parseCookies(req.headers).dsh_oauth_state !== state) {
    ctx.logger.error('auth-gate callback: invalid or expired state', {
      hasPending: !!pending,
      pendingChannelId: pending?.channelId,
      requestChannelId: channelId,
      pendingStatesSize: pendingStates.size,
    })
    renderLoginRetry(res, 400, '本次登录已过期或已使用，请重新登录。 · This sign-in attempt expired or was already used. Start again.', channels)
    return
  }
  pendingStates.delete(state)
  if (pending.reply && !replyRequestAllowed(req, channelId, intents.get(pending.reply))) {
    res.writeHead(403).end()
    return
  }
  try {
    const preset = effectivePreset(channel)
    const secret = await resolveAppSecret(ctx, channel)
    const { token, data } = await exchangeCode(channel, preset, code, secret, pending.redirectUri)
    const raw = await fetchUserInfo(preset, token)
    const user = mapClaims(preset, raw)
    if (!user.userId) {
      if (pending.reply) throw new Error('Missing Feishu identity')
      ctx.logger.error('auth-gate callback: userinfo carried no user id', { channelId })
      renderLoginRetry(res, 502, '身份提供方未返回账号标识。 · The identity provider returned no account identifier.', channels)
      return
    }
    user.provider = channelId
    if (channel.preset === 'feishu') {
      if (typeof raw.tenant_key !== 'string' || !raw.tenant_key || !/^ou_[\w-]+$/u.test(user.userId)) throw new Error('Missing Feishu identity')
      user.appId = channel.appId
      user.tenantKey = raw.tenant_key
    }
    if (pending.reply) {
      const intent = intents.get(pending.reply)
      const existing = identityOf(req)
      if (!intent || (existing !== undefined && !intent.matches(existing)) || !intent.matches({ ...user, role: resolveRole(user) })) {
        intent?.cancel()
        res.writeHead(403).end()
        return
      }
      await intent.save(data)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end('<script>window.close()</script>授权完成，可以关闭此页。')
      return
    }
    setIdentityCookie(req, res, user)
    // Hand the browser to /auth/complete on the authority and scheme it arrived
    // on, so a proxy, a LAN address, or a hostname never strands the return leg
    // on the configured address. The launch token stays out of this URL:
    // /auth/complete reads the advertised entry for this origin, and a callback
    // link that survives in a browser history or a proxy log therefore grants nothing.
    const origin = requestOrigin(req) ?? new URL(pending.redirectUri).origin
    res.writeHead(303, {
      'cache-control': 'no-store',
      'location': `${origin}/auth/complete`,
      'referrer-policy': 'no-referrer',
    })
    res.end()
  } catch {
    if (pending.reply) { intents.get(pending.reply)?.cancel(); res.writeHead(403).end(); return }
    ctx.logger.error('auth-gate callback: OAuth exchange failed', { channelId })
    renderLoginRetry(res, 500, '登录未完成，请稍后重试。 · Sign-in did not complete. Try again shortly.', channels)
  }
}

/* ── Browser-session self-heal ──────────────────────────────────────────── */

/**
 * The paths the Web carrier serves as the index document: the application root
 * and its file name. These are the only requests Connection can answer with the
 * browser-session 401, because every other path either resolves to a file in the
 * distribution or is owned by an API route.
 */
const INDEX_PATHS = new Set(['/', '/index.html'])

/**
 * Copy request headers without Origin or Fetch Metadata.
 * An identity-provider return can keep those markers on later same-origin hops,
 * and the browser-session cookie is `SameSite=Strict`, so Connection's
 * cross-site refusal would otherwise hide a missing session as 403.
 * @param headers - incoming Node request headers.
 * @returns a shallow copy that still carries Host and Cookie.
 */
function hostFenceHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const next = { ...headers }
  delete next.origin
  delete next['sec-fetch-site']
  delete next['sec-fetch-mode']
  delete next['sec-fetch-dest']
  delete next['sec-fetch-user']
  return next
}

/**
 * The tokenized entry URL for an index request the browser session cannot serve,
 * or `undefined` when the request may proceed.
 *
 * Connection answers a missing or unusable browser-session cookie with a plain
 * 401 that tells the reader to reopen the URL the process printed at startup.
 * That dead end is reached from every environment where that address is not at
 * hand: a restarted process, a different hostname or port, an expired cookie, or
 * an OAuth return leg whose cookie the browser withheld. The launch token is
 * still current here, so the gate re-enters the root with it, and the exchange
 * mints a fresh cookie bound to the authority the request actually used.
 *
 * Admission uses Host and Cookie only: Origin and `sec-fetch-*` on this hop
 * still describe the identity provider. A Host the fence rejects stays refused.
 *
 * The caller answers with a same-site document that navigates to that entry.
 * A 302 would keep the identity-provider redirect chain, and the Strict
 * browser-session cookie minted one hop later would still be withheld.
 * @param entryUrls - this process's advertised authenticated entry URLs.
 * @param connection - Host Connection, consulted for its own rejection reason.
 * @param req - identity-authenticated request for the application root.
 * @returns the absolute entry URL to open, or `undefined` to delegate.
 */
function stalledEntryRedirect(
  entryUrls: readonly string[],
  connection: HostConnectionHandle,
  req: IncomingMessage,
): string | undefined {
  if (req.method !== 'GET' || !INDEX_PATHS.has(pathnameOf(req))) return undefined
  // Only a missing credential heals; an authority the Host fence rejects stays refused.
  const admission = connection.admit({
    headers: hostFenceHeaders(req.headers), method: req.method, url: req.url,
  })
  if (!('rejection' in admission) || admission.rejection !== 401) return undefined
  const origin = requestOrigin(req)
  if (origin === undefined) return undefined
  const entry = entryUrls.find(url => new URL(url).origin === origin)
  // The exchange itself arrives carrying that URL, so it delegates and Connection
  // mints the cookie instead of redirecting onto itself.
  return entry === undefined || new URL(req.url ?? '/', origin).href === entry ? undefined : entry
}

/* ── Plugin entry ───────────────────────────────────────────────────────── */

export const name = 'auth-gate'

/** One login channel as it appears in `cordis.yml`. */
const ChannelSchema = z.object({
  preset: z.union([z.const('feishu'), z.const('dingtalk'), z.const('wecom'), z.const('wechat-scan')]).required(),
  enabled: z.boolean().default(true),
  appId: z.string().required(),
  appSecret: z.string(),
  appSecretRef: z.string(),
  redirectUri: z.string().required(),
  authorizeUrl: z.string(),
  tokenUrl: z.string(),
  userinfoUrl: z.string(),
})

/** Deployment knobs for the OAuth gate; every value can be sourced from `cordis.yml` or `!!js`. */
export interface Config {
  /** Login channels keyed by channel id. Empty disables the gate. */
  channels: Record<string, ChannelConfig>
  /** Case-insensitive staff numbers or provider user ids that resolve to the `admin` role; editable name fields never grant a role. */
  adminUsers: string[]
  /** Secret that pins the identity cookie across replicas; per-process random when unset. */
  identitySecret?: string
  /** Lifetime in seconds of the identity cookie; every login re-pins it. */
  identityCookieMaxAgeSec: number
  /** Upper bound on one OAuth HTTP exchange. */
  oauthHttpTimeoutMs: number
  /** TTL of one pending OAuth state. */
  stateTtlMs: number
  /** Cap on concurrently pending login attempts; oldest dropped first. */
  maxPendingStates: number
}

export const Config: z<Config> = z.object({
  channels: z.dict(ChannelSchema).default({}),
  adminUsers: z.array(String).default([]),
  identitySecret: z.string(),
  identityCookieMaxAgeSec: z.number().min(60).default(86_400),
  oauthHttpTimeoutMs: z.number().min(1).default(15_000),
  stateTtlMs: z.number().min(1).default(600_000),
  maxPendingStates: z.number().min(1).default(1_000),
})

/**
 * OAuth identity plugin.
 * - HTTP routes: /auth, /auth/login/:id, /auth/callback/:id, /auth/me
 * - Identity cookie management
 * - User info injection into SPA HTML
 * @param ctx - plugin context.
 * @param config - resolved gate configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const channels: Record<string, ChannelConfig> = Object.keys(config.channels).length ? config.channels : (() => {
    const appId = process.env.OAUTH_APP_ID
    const appSecret = process.env.OAUTH_APP_SECRET
    const type = process.env.OAUTH_TYPE || (appId ? 'feishu' : undefined)
    if (type !== 'feishu' || !appId || !appSecret) return config.channels
    return { feishu: { preset: 'feishu', enabled: true, appId, appSecret, redirectUri: process.env.OAUTH_REDIRECT_URI || 'http://127.0.0.1:3080/auth/callback/feishu' } }
  })()
  activeChannels = channels
  runtime = {
    adminUsers: config.adminUsers.map(s => s.trim().toLowerCase()).filter(Boolean),
    identitySecret: config.identitySecret,
    identityCookieMaxAgeSec: config.identityCookieMaxAgeSec,
    oauthHttpTimeoutMs: config.oauthHttpTimeoutMs,
    stateTtlMs: config.stateTtlMs,
    maxPendingStates: config.maxPendingStates,
    enforcing: gateActive(channels),
  }
  const oauth = new OAuthFlows()
  // Request-time state stays at module scope because the WebServer handlers are plain
  // functions; releasing it with the plugin keeps a reloaded gate from redeeming another
  // configuration's pending OAuth states, cookie key, or admin allowlist.
  ctx.effect(() => () => {
    for (const intent of oauth.intents.values()) intent.cancel()
    oauth.pendingStates.clear()
    activeChannels = {}
    identityKeyCache = undefined
    runtime = { ...DEFAULT_RUNTIME }
  }, 'auth-gate: request state')
  // A new secret invalidates any file-persisted key cached by an earlier apply() in this process.
  if (config.identitySecret !== undefined && config.identitySecret !== '') {
    identityKeyCache = Buffer.from(config.identitySecret, 'utf8')
  }

  // Publish request identity on the seam other plugins read, so they never
  // reach into this plugin's cookie format or allowlist themselves.
  const identity = new AuthIdentity(ctx, channels, oauth)

  // `admit` reads Connection's authentication provider from the calling scope:
  // the gate inspects the entry URL ahead of the index response, so this scope
  // must inject that service or the inspection throws where it should answer 401.
  ctx.inject(['webServer', 'connection', 'connection.authentication'], (sctx) => {
    // The authenticated entry URLs (launch-token carrying) that the Host's auth
    // provider advertises on the WebServer seam, replacing the old Connection
    // helper.
    const entryUrlsFor = (origin: string): readonly string[] => {
      const entries: WebEntryUrl[] = []
      sctx.emit('webserver/entry-url', `${origin}/`, entries)
      return entries.map(entry => entry.url)
    }
    // A single enabled channel links its login directly; several fall back to the /auth landing page.
    const loginHref = loginEntryHref(channels)

    // HTTP gate: identity cookie first, then the browser-session handshake that
    // Connection would otherwise end with its dead-end 401.
    sctx.on('webserver/request', (req, res, next) => {
      if (!gateActive(channels)) return next()
      const pathname = pathnameOf(req)
      if (pathname === '/auth' || pathname.startsWith('/auth/')) return next()
      if (pathname === '/manifest.webmanifest' || pathname === '/favicon.ico') return next()
      if (identityOf(req) === undefined) {
        res.writeHead(302, { location: '/auth' })
        res.end()
        return Promise.resolve()
      }
      const originForEntry = requestOrigin(req)
      const entry = originForEntry === undefined ? undefined
        : stalledEntryRedirect(entryUrlsFor(originForEntry), sctx.connection, req)
      if (entry !== undefined) {
        writeSameSiteNavigation(res, entry)
        return Promise.resolve()
      }
      return next()
    })

    sctx.effect(() => sctx.webServer.register({ kind: 'exact', path: '/auth/im-reply', handler: async (req, res) => {
      res.setHeader('cache-control', 'no-store')
      const user = identityOf(req)
      if (!user) { res.writeHead(401).end(); return }
      const channel = channels[user.provider]
      if (req.method !== 'POST' || !req.headers.origin || req.headers.origin !== requestOrigin(req)
        || req.headers['content-type'] !== 'application/json') { res.writeHead(403).end(); return }
      try {
        if (!channel?.enabled || channel.preset !== 'feishu') { res.writeHead(403).end(); return }
        identity.claimSignedUser?.(user)
        if (identity.claimedTenant && identity.replyTenant(channel.appId, user.userId) !== user.tenantKey) {
          res.writeHead(401).end(); return
        }
        const handle = identity.replyFor(channel.appId, user.userId)
        if (!handle) { res.writeHead(403).end(); return }
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += String(chunk)
          if (body.length > 16384) { res.writeHead(413).end(); return }
        }
        const response = await handle(JSON.parse(body))
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response))
      } catch (error) {
        sctx.logger.warn('Personal reply request failed: %s', error instanceof Error ? error.stack ?? error.message : 'unknown')
        res.writeHead(400).end()
      }
    } }))

    // /auth/me — return current user info from identity cookie.
    sctx.effect(() => sctx.webServer.register({ kind: 'exact', path: '/auth/me', handler: async (req, res) => {
      const signedIn = identityOf(req)
      if (!signedIn) { res.writeHead(401); res.end('not authenticated'); return }
      const body = await identity.withDirectory(signedIn)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    } }))

    // OAuth routes are the pre-login entry points; they must answer anonymous
    // requests, so each declares `auth: 'anonymous'` to skip the browser-session
    // admission every authenticated route requires. `/auth/me` stays `required`.
    sctx.effect(() => sctx.webServer.register({ kind: 'exact', path: '/auth', auth: 'anonymous', handler: (req, res) => { landingHandler(oauth, channels, req, res) } }))
    sctx.effect(() => sctx.webServer.register({ kind: 'prefix', path: '/auth/login', auth: 'anonymous', handler: (req, res) => { loginHandler(oauth, channels, req, res) } }))
    sctx.effect(() => sctx.webServer.register({ kind: 'prefix', path: '/auth/callback', auth: 'anonymous', handler: (req, res) => callbackHandler(sctx, oauth, channels, req, res) }))
    sctx.effect(() => sctx.webServer.register({ kind: 'exact', path: '/auth/complete', auth: 'anonymous', handler: (req, res) => {
      const origin = requestOrigin(req)
      completeHandler(req, res, origin === undefined ? [] : entryUrlsFor(origin))
    } }))
    // /auth/logout — drop the identity cookie and go straight to the login page.
    sctx.effect(() => sctx.webServer.register({ kind: 'exact', path: '/auth/logout', auth: 'anonymous', handler: (req, res) => {
      clearIdentityCookie(req, res)
      res.writeHead(302, { location: loginHref })
      res.end()
    } }))
  })
}

/**
 * Escape a URL for an HTML attribute. Entry URLs come from this process, and
 * the attribute still has to survive `&` in a query string.
 * @param value - absolute or root-relative navigation target.
 * @returns the attribute-safe text.
 */
function htmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/**
 * End the current redirect chain with a same-site document that opens `location`.
 * Browsers withhold `SameSite=Strict` cookies on every hop of a chain that
 * started at the identity provider, including the hop after the launch-token
 * exchange. A document navigation from this origin is same-site, so the minted
 * cookie is sent on the following index request.
 * @param res - response to complete.
 * @param location - absolute or root-relative URL to open.
 */
function writeSameSiteNavigation(res: ServerResponse, location: string): void {
  res.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'referrer-policy': 'no-referrer',
  })
  res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${htmlAttribute(location)}"><script>location.replace(${JSON.stringify(location)})</script>`)
}

/**
 * GET /auth/complete — re-enter the application for a browser that already holds
 * the identity cookie. The OAuth callback lands here, and so does a reader who
 * kept an old bookmark; unsigned callers are sent back to `/auth`.
 * The navigation target is this origin's advertised entry URL, which carries the
 * process launch token so the Strict browser-session cookie can be minted even
 * when the identity-provider return withheld it.
 * @param req - request naming the authority and scheme the browser used.
 * @param res - response to complete.
 * @param entryUrls - authenticated entry URLs advertised for this origin.
 */
function completeHandler(req: IncomingMessage, res: ServerResponse, entryUrls: readonly string[]): void {
  const origin = requestOrigin(req)
  if (identityOf(req) === undefined || origin === undefined) {
    res.writeHead(303, { 'cache-control': 'no-store', location: '/auth' })
    res.end()
    return
  }
  const entry = entryUrls.find(url => new URL(url).origin === origin)
  writeSameSiteNavigation(res, entry ?? '/')
}
