/**
 * Per-tenant gateway grant: read the stored bearer, renew it when it enters its
 * renewal window, persist the result, and keep a proactive renewal scheduled so an
 * idle session's grant does not lapse mid-use.
 *
 * Renewal writes through `ctx.credentials`, so a changed bearer reaches mounted
 * sessions only through the `credentials/record-updated` event the plugin listens
 * to; this module never mounts or releases a client.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  endpoints, grantKey, readToken, renew, renewalDelayMs, requestSignal, stale, writeToken,
} from './auth.ts'
import type { TokenSet } from './auth.ts'

/**
 * Floor between renewals. A gateway that issues grants shorter than the renewal window would
 * otherwise renew in a loop, and a rejected renewal would retry without pause.
 */
const MIN_RENEWAL_DELAY_MS = 5_000

/** What grant handling reads from the resolved plugin config. */
export interface GrantOptions {
  /** Gateway origin, without a trailing slash. */
  readonly gatewayUrl: string
  /** OAuth client id registered at the gateway's identity provider. */
  readonly clientId: string
  /** Budget for one gateway HTTP request, in milliseconds. */
  readonly requestTimeoutMs: number
  /** How long before expiry a grant is renewed, in milliseconds. */
  readonly renewalSkewMs: number
}

/** One tenant's stored grant and its scheduled renewal. */
export class TenantGrant {
  private readonly renewing = new Map<string, Promise<TokenSet | undefined>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * @param ctx - plugin context used for credential reads, writes, and logging.
   * @param options - gateway wiring for discovery, renewal, and the renewal window.
   */
  constructor(
    private readonly ctx: Context,
    private readonly options: GrantOptions,
  ) {}

  /**
   * Read the tenant's stored grant without renewing it.
   * @param tenantId - tenant whose record is read.
   * @returns the stored grant, or `undefined` when none exists or the read failed.
   */
  async read(tenantId: string): Promise<TokenSet | undefined> {
    try {
      return await readToken(this.ctx, tenantId)
    } catch (error) {
      this.ctx.logger.warn(`mcp-gateway: reading the grant for ${tenantId} failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Resolve a grant this tenant can present right now, renewing one inside its renewal window
   * and keeping the next renewal scheduled whether the renewal succeeded or not.
   * @param tenantId - tenant whose grant is resolved.
   * @returns the grant to present, or `undefined` when none is stored or renewal failed.
   */
  async acquire(tenantId: string): Promise<TokenSet | undefined> {
    const stored = await this.read(tenantId)
    if (stored === undefined) return undefined
    if (!stale(stored, this.options.renewalSkewMs)) {
      this.arm(tenantId, stored)
      return stored
    }
    const renewed = await this.renew(tenantId, stored)
    // A failed renewal keeps the stored grant as the tenant's only credential, so the retry is
    // scheduled from it; the next read finds it still stale and tries again after the floor.
    this.arm(tenantId, renewed ?? stored)
    return renewed
  }

  /**
   * Store one tenant's grant. The record write fires `credentials/record-updated`, which is how
   * the plugin learns to remount the tenant's sessions.
   * @param tenantId - tenant the grant belongs to.
   * @param tokens - the grant to store.
   */
  async commit(tenantId: string, tokens: TokenSet): Promise<void> {
    await writeToken(this.ctx, tenantId, tokens)
  }

  /**
   * Forget a grant the gateway rejected. The record delete fires `credentials/record-updated`, so
   * the plugin releases the tenant's sessions through the same path any other change uses.
   * @param tenantId - tenant whose stored grant is dropped.
   */
  async drop(tenantId: string): Promise<void> {
    this.clear(tenantId)
    try {
      await this.ctx.credentials.deleteRecord(grantKey(tenantId))
    } catch (error) {
      this.ctx.logger.warn(`mcp-gateway: dropping the grant for ${tenantId} failed: ${String(error)}`)
    }
  }

  /**
   * Cancel one tenant's scheduled renewal.
   * @param tenantId - tenant whose timer is cleared.
   */
  clear(tenantId: string): void {
    const timer = this.timers.get(tenantId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(tenantId)
  }

  /** Cancel every scheduled renewal; called when the plugin is disposed. */
  clearAll(): void {
    for (const tenantId of [...this.timers.keys()]) this.clear(tenantId)
  }

  /**
   * Renew one tenant's grant, sharing a single in-flight request across callers.
   * @param tenantId - tenant whose grant is renewed.
   * @param tokens - the stale grant.
   * @returns the renewed grant, or `undefined` when renewal is impossible or rejected.
   */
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

  /**
   * Schedule the tenant's next renewal from the grant it now holds.
   * @param tenantId - tenant whose grant is scheduled.
   * @param tokens - the grant that will need renewing.
   */
  private arm(tenantId: string, tokens: TokenSet): void {
    this.clear(tenantId)
    const delay = renewalDelayMs(tokens, this.options.renewalSkewMs)
    if (delay === undefined) return
    const timer = setTimeout(() => {
      this.timers.delete(tenantId)
      // A successful renewal writes the record, and the plugin's `credentials/record-updated`
      // listener remounts and re-arms from the fresh grant; a failed one re-arms here from the
      // stored grant. Either way the tenant keeps a single pending renewal.
      void this.acquire(tenantId)
    }, Math.max(delay, MIN_RENEWAL_DELAY_MS))
    timer.unref()
    this.timers.set(tenantId, timer)
  }
}
