/**
 * Per-user MCP gateway OAuth: discovery, PKCE, token exchange, and the grant record that carries it.
 * @module
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'

/** One user's gateway bearer set, stored as an opaque grant payload. */
export interface TokenSet {
  /** Bearer presented on MCP requests. */
  readonly accessToken: string
  /** Renewal secret, absent when the authorization omitted `offline_access`. */
  readonly refreshToken?: string
  /** Epoch milliseconds at which {@link TokenSet.accessToken} stops being accepted. */
  readonly expiresAt: number
}

/** Endpoints resolved from the gateway's metadata. */
export interface Endpoints {
  /** Authorization endpoint that begins a browser authorization-code sign-in. */
  readonly authorize: string
  /** Device authorization endpoint that issues the code the user enters. */
  readonly device: string
  /** Token endpoint that exchanges and renews codes. */
  readonly token: string
}

/** One device authorization the user has to approve in a browser. */
export interface DeviceGrant {
  /** Server-side secret polled until the user approves. */
  readonly deviceCode: string
  /** Short code the user reads off the message and confirms. */
  readonly userCode: string
  /** Address the user opens to approve. */
  readonly verificationUri: string
  /** Same address with the code pre-filled, when the server offers one. */
  readonly verificationUriComplete?: string
  /** Minimum delay between token polls. */
  readonly intervalMs: number
  /** Epoch milliseconds after which the code stops being accepted. */
  readonly expiresAt: number
}

const DISCOVERY_TTL_MS = 10 * 60_000
/**
 * Owner segment of every gateway grant record. Exported so the plugin can
 * filter `credentials/record-updated` events to its own keys.
 */
export const GRANT_SCOPE = 'mcp-gateway'
const SCOPES = 'openid profile email offline_access'

/**
 * Combine an absolute timeout budget and a caller abort into one signal.
 * @param timeoutMs - safety bound matching the plugin's `requestTimeoutMs`.
 * @param signal - the caller's own abort, so `agent/cancel` ends the fetch.
 * @returns a signal that aborts on either source.
 */
export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * One virtual MCP server as the gateway's discovery endpoint describes it.
 * @property name - the client-side namespace derived from {@link path}.
 * @property path - gateway-relative path segment forming the MCP endpoint URL.
 */
export interface VirtualServer {
  readonly name: string
  readonly path: string
}

/** Metadata resolved per gateway origin, so two deployments in one process do not evict each other. */
const discovered = new Map<string, { readonly at: number; readonly endpoints: Endpoints }>()

/**
 * Derive an RFC 7636 S256 verifier and challenge pair.
 * @returns the secret verifier and the challenge sent on the authorization request.
 */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

async function readJson(url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw new Error(`mcp-gateway: ${url} answered ${String(response.status)}`)
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null) throw new Error(`mcp-gateway: ${url} did not return a JSON object`)
  return body as Record<string, unknown>
}

function stringField(body: Record<string, unknown>, field: string, source: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value === '') throw new Error(`mcp-gateway: ${source} carries no "${field}"`)
  return value
}

function errorCode(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error
  }
  return fallback
}

/**
 * Resolve the authorization and token endpoints through RFC 9728 then RFC 8414.
 * @param gatewayUrl - gateway origin, without a trailing slash.
 * @param signal - cancellation of the discovery requests.
 * @returns the endpoints, cached per gateway for {@link DISCOVERY_TTL_MS}.
 */
export async function endpoints(gatewayUrl: string, signal?: AbortSignal): Promise<Endpoints> {
  const base = gatewayUrl.replace(/\/+$/, '')
  const cached = discovered.get(base)
  if (cached !== undefined && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.endpoints
  const resource = await readJson(`${base}/.well-known/oauth-protected-resource`, signal)
  const issuers = resource['authorization_servers']
  const issuer = Array.isArray(issuers) && typeof issuers[0] === 'string'
    ? issuers[0].replace(/\/+$/, '')
    : base
  const metadata = await readJson(`${issuer}/.well-known/oauth-authorization-server`, signal).catch(
    () => readJson(`${issuer}/.well-known/openid-configuration`, signal))
  const resolved: Endpoints = {
    authorize: stringField(metadata, 'authorization_endpoint', 'authorization server metadata'),
    device: stringField(metadata, 'device_authorization_endpoint', 'authorization server metadata'),
    token: stringField(metadata, 'token_endpoint', 'authorization server metadata'),
  }
  discovered.set(base, { at: Date.now(), endpoints: resolved })
  return resolved
}

/**
 * Start a device authorization for one user.
 * The gateway's client is registered for the whole gateway, so no resource
 * indicator is sent and one grant covers every virtual server it authorizes.
 * @param servers - resolved endpoints.
 * @param request - client identity and the PKCE challenge the poll must complete.
 * @returns the code the user approves and the timing needed to poll it.
 */
export async function deviceAuthorize(servers: Endpoints, request: {
  clientId: string
  challenge: string
  signal?: AbortSignal
}): Promise<DeviceGrant> {
  const response = await fetch(servers.device, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: request.clientId,
      scope: SCOPES,
      code_challenge: request.challenge,
      code_challenge_method: 'S256',
    }).toString(),
    ...request.signal === undefined ? {} : { signal: request.signal },
  })
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new Error(`mcp-gateway: device authorization rejected (${errorCode(body, String(response.status))})`)
  }
  if (typeof body !== 'object' || body === null) throw new Error('mcp-gateway: device authorization response is not a JSON object')
  const record = body as Record<string, unknown>
  const lifetime = typeof record['expires_in'] === 'number' ? record['expires_in'] : 600
  const interval = typeof record['interval'] === 'number' ? record['interval'] : 5
  const complete = record['verification_uri_complete']
  return {
    deviceCode: stringField(record, 'device_code', 'device authorization response'),
    userCode: stringField(record, 'user_code', 'device authorization response'),
    verificationUri: stringField(record, 'verification_uri', 'device authorization response'),
    ...typeof complete === 'string' && complete !== '' ? { verificationUriComplete: complete } : {},
    intervalMs: interval * 1000,
    expiresAt: Date.now() + lifetime * 1000,
  }
}

/** One browser sign-in: the address to open and the grant its callback yields. */
export interface BrowserGrant {
  /** Authorization address the user's browser opens; a signed-in provider session completes it silently. */
  readonly url: string
  /** Resolves once the loopback callback lands and its code is exchanged for tokens. */
  readonly tokens: Promise<TokenSet>
}

/**
 * Page shown in the tab that carried the sign-in, so the loopback callback is not left blank.
 * Only a top-level tab closes itself: the same page renders inside the sidebar's Browser tab,
 * where closing the window releases the frame's document and leaves it blank.
 * @param ok - whether a usable authorization code arrived.
 * @returns a self-contained HTML document.
 */
function callbackPage(ok: boolean): string {
  const heading = ok ? 'Sign-in complete' : 'Sign-in failed'
  const body = ok
    ? 'This tab closes on its own. If it stays open, close it and return to the session.'
    : 'Return to the session and start the gateway sign-in again.'
  const close = ok ? '<script>if (window.top === window) setTimeout(function () { window.close() }, 400)</script>' : ''
  return '<!doctype html><html><head><meta charset="utf-8"><title>Enterprise data gateway</title></head>'
    + `<body style="font:16px system-ui;padding:3rem;text-align:center"><h2>${heading}</h2><p>${body}</p>${close}</body></html>`
}

/**
 * Start a browser authorization-code (PKCE) sign-in against the gateway's identity provider.
 * A loopback server receives the redirect. When the user's browser already holds a provider session
 * (such as a signed-in 飞连) the provider redirects straight back, so no code is typed. The single
 * code is exchanged at the token endpoint, then the server closes.
 * @param servers - resolved endpoints, including the authorization endpoint.
 * @param request - client identity, the PKCE verifier and challenge, and an optional timeout.
 * @returns the authorization URL and a promise for the exchanged token set.
 * @throws when the callback carries an error, the state mismatches, or the window closes without a code.
 */
export async function browserAuthorize(servers: Endpoints, request: {
  clientId: string
  verifier: string
  challenge: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<BrowserGrant> {
  const state = randomBytes(16).toString('base64url')
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error)
    }
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('mcp-gateway: loopback sign-in server got no address')
  }
  const redirectUri = `http://127.0.0.1:${String(address.port)}/callback`
  const authorize = new URL(servers.authorize)
  authorize.searchParams.set('client_id', request.clientId)
  authorize.searchParams.set('redirect_uri', redirectUri)
  authorize.searchParams.set('response_type', 'code')
  authorize.searchParams.set('scope', SCOPES)
  authorize.searchParams.set('state', state)
  authorize.searchParams.set('code_challenge', request.challenge)
  authorize.searchParams.set('code_challenge_method', 'S256')

  const settle = Promise.withResolvers<TokenSet>()
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    server.close()
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', onAbort)
  }
  const fail = (message: string): void => {
    finish()
    settle.reject(new Error(`mcp-gateway: ${message}`))
  }
  const onAbort = (): void => {
    fail('browser sign-in aborted')
  }
  const timer = setTimeout(() => {
    fail('browser sign-in timed out before the callback')
  }, request.timeoutMs ?? 120_000)
  request.signal?.addEventListener('abort', onAbort, { once: true })

  server.on('request', (req, res) => {
    const from = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (from.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const error = from.searchParams.get('error')
    const code = from.searchParams.get('code')
    const arrivedState = from.searchParams.get('state')
    const usable = error === null && code !== null && arrivedState === state
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(callbackPage(usable))
    if (done) return
    if (error !== null || code === null || arrivedState !== state) {
      fail(error !== null ? `provider returned ${error}` : 'callback carried no matching code')
      return
    }
    finish()
    void (async () => {
      try {
        const outcome = await tokenCall(servers, {
          grant_type: 'authorization_code',
          client_id: request.clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: request.verifier,
        }, request.signal)
        if (outcome.ok) settle.resolve(outcome.tokens)
        else settle.reject(new Error(`mcp-gateway: code exchange rejected (${outcome.error})`))
      } catch (err) {
        settle.reject(err instanceof Error ? err : new Error(String(err)))
      }
    })()
  })

  return { url: authorize.toString(), tokens: settle.promise }
}

type TokenOutcome =
  | { readonly ok: true; readonly tokens: TokenSet }
  | { readonly ok: false; readonly error: string }

async function tokenCall(servers: Endpoints, form: Record<string, string>, signal?: AbortSignal): Promise<TokenOutcome> {
  const response = await fetch(servers.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    ...signal === undefined ? {} : { signal },
  })
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok) return { ok: false, error: errorCode(body, String(response.status)) }
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'malformed response' }
  const record = body as Record<string, unknown>
  const lifetime = typeof record['expires_in'] === 'number' ? record['expires_in'] : 3600
  const refreshToken = record['refresh_token']
  return {
    ok: true,
    tokens: {
      accessToken: stringField(record, 'access_token', 'token response'),
      ...typeof refreshToken === 'string' && refreshToken !== '' ? { refreshToken } : {},
      expiresAt: Date.now() + lifetime * 1000,
    },
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('mcp-gateway: device authorization aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = (): void => {
      clearTimeout(timer)
      reject(new Error('mcp-gateway: device authorization aborted'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Poll the token endpoint until the user approves the device authorization.
 * @param servers - resolved endpoints.
 * @param request - device code, PKCE verifier, and the polling window.
 * @returns the issued token set once approval lands.
 */
export async function pollDevice(servers: Endpoints, request: {
  clientId: string
  deviceCode: string
  verifier: string
  intervalMs: number
  expiresAt: number
  signal?: AbortSignal
}): Promise<TokenSet> {
  let intervalMs = request.intervalMs
  for (;;) {
    request.signal?.throwIfAborted()
    if (Date.now() >= request.expiresAt) throw new Error('mcp-gateway: device authorization expired before approval')
    const outcome = await tokenCall(servers, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: request.clientId,
      device_code: request.deviceCode,
      code_verifier: request.verifier,
    }, request.signal)
    if (outcome.ok) return outcome.tokens
    if (outcome.error === 'authorization_pending') {
      await sleep(intervalMs, request.signal)
      continue
    }
    if (outcome.error === 'slow_down') {
      intervalMs += 5_000
      await sleep(intervalMs, request.signal)
      continue
    }
    throw new Error(`mcp-gateway: device authorization rejected (${outcome.error})`)
  }
}

/**
 * Renew an expired token set with its refresh token.
 * @param servers - resolved endpoints.
 * @param request - client identity and the refresh secret.
 * @returns the renewed token set.
 */
export async function renew(servers: Endpoints, request: {
  clientId: string
  refreshToken: string
  signal?: AbortSignal
}): Promise<TokenSet> {
  const outcome = await tokenCall(servers, {
    grant_type: 'refresh_token',
    client_id: request.clientId,
    refresh_token: request.refreshToken,
  }, request.signal)
  if (!outcome.ok) throw new Error(`mcp-gateway: token renewal rejected (${outcome.error})`)
  return outcome.tokens
}

/**
 * Name the credential record that holds one tenant's gateway grant.
 * @param tenantId - tenant whose record is addressed.
 * @returns a stable key: the tenant name hashed into the record grammar.
 */
export function grantKey(tenantId: string): CredentialKey {
  return credentialKey(GRANT_SCOPE, `u-${createHash('sha256').update(tenantId).digest('hex').slice(0, 16)}`)
}

function asTokenSet(payload: unknown): TokenSet | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const value = payload as Record<string, unknown>
  const accessToken = value['accessToken']
  const expiresAt = value['expiresAt']
  const refreshToken = value['refreshToken']
  if (typeof accessToken !== 'string' || typeof expiresAt !== 'number') return undefined
  return {
    accessToken,
    ...typeof refreshToken === 'string' ? { refreshToken } : {},
    expiresAt,
  }
}

/**
 * Read the stored grant for one tenant.
 * @param ctx - context carrying `credentials`.
 * @param tenantId - tenant whose grant is read.
 * @returns the token set, or `undefined` when none was stored.
 */
export async function readToken(ctx: Context, tenantId: string): Promise<TokenSet | undefined> {
  const record = await ctx.credentials.readRecord(grantKey(tenantId))
  return record?.kind === 'grant' ? asTokenSet(record.payload) : undefined
}

/**
 * Persist one tenant's grant.
 * @param ctx - context carrying `credentials`.
 * @param tenantId - tenant whose grant is written.
 * @param tokens - token set to store.
 */
export async function writeToken(ctx: Context, tenantId: string, tokens: TokenSet): Promise<void> {
  await ctx.credentials.modifyRecord(grantKey(tenantId), () => Promise.resolve({ kind: 'grant', payload: tokens }))
}

/**
 * Report whether a token set needs renewal before use.
 * @param tokens - stored token set.
 * @param skewMs - how long before expiry the token counts as spent.
 * @returns whether the access token is expired or about to expire.
 */
export function stale(tokens: TokenSet, skewMs: number): boolean {
  return tokens.expiresAt - Date.now() < skewMs
}

/**
 * Time left until the access token enters its renewal window.
 * @param tokens - stored token set.
 * @param skewMs - how long before expiry the token counts as spent.
 * @returns milliseconds to wait, or `undefined` when there is no refresh token to renew with.
 */
export function renewalDelayMs(tokens: TokenSet, skewMs: number): number | undefined {
  if (tokens.refreshToken === undefined) return undefined
  return Math.max(0, tokens.expiresAt - skewMs - Date.now())
}
