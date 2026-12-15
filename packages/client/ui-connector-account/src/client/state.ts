/**
 * The page's one subscription to the registered accounts, and what only this browser knows about them: the operations
 * it started, whose authorization pages open here, and the notice to show.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteStream } from '@deepseek-ai/dsh-api-gateway/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-browser/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import type { ConnectorAccountEntry, ConnectorAccountsView, ConnectorOperationId } from '../types.ts'
import type { ConnectorAccountNotice, ConnectorAccountsState } from './types.ts'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** The query parameter an authorization page carries to identify the one call awaiting it. */
const APPROVAL_ID_PARAM = 'elicitationId'

/** Where an authorization page now shows, and the surface to close once its sign-in settles. */
export interface AuthorizationPage {
  /** Whether the page is showing in some surface. */
  readonly showing: boolean
  /** The Sidebar tab hosting the page. */
  readonly tabId?: TabId
  /** The top-level window this app opened, held so the settled sign-in can close it. */
  readonly popup?: Window
}

/** One page opened for an operation: the address it shows and the surface holding it. */
type OpenedPage = { readonly tabId: TabId | undefined; readonly popup: Window | undefined; readonly url: string }

/**
 * Open an authorization page in the right Sidebar's Browser tab, falling back to a new top-level tab when
 * the Sidebar cannot host it. HTTPS pages and HTTP pages on a loopback address such as a local
 * authorization server open; other values open nothing.
 * @param ctx - the browser context, read softly for the Sidebar services.
 * @param url - the page an operation waits on; other values open nothing.
 * @param replaceTab - the live tab holding this page's previous address, moved to the new one in its place
 *   instead of adding a second tab.
 * @param topLevelOnly - open a page that resolves its caller from the provider's own session cookie at the
 *   top level: a cross-site frame sends no such cookie and would stop at that provider's login.
 * @returns where the page shows and the surface to close afterwards; a refused Sidebar open and a
 * popup-blocked top-level tab open both leave the page unshown, so the caller can retry on a later
 * delivery.
 */
export function openAuthorizationPage(
  ctx: Context, url: string | undefined, replaceTab?: TabId, topLevelOnly = false,
): AuthorizationPage {
  if (url === undefined || !URL.canParse(url)) return { showing: false }
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))) {
    return { showing: false }
  }
  const sidebar = topLevelOnly ? undefined : ctx.get('sidebarRight')
  if (sidebar !== undefined && ctx.get('sidebarRightTabs')?.get('browser') !== undefined) {
    try {
      sidebar.openTab('browser', {
        params: { url },
        ...(replaceTab === undefined ? {} : { replaceTab }),
      })
      // `openTab` reveals and activates what it placed, so the active tab is the page's host.
      const active = sidebar.active()
      return active?.kind === 'browser' ? { showing: true, tabId: active.id } : { showing: true }
    } catch (sidebarError) {
      // `openTab` refuses while no Session is on screen; the top-level tab below still shows the page.
      ctx.logger.debug('connector-account: sidebar cannot host the authorization page: %s', sidebarError)
    }
  }
  // `noopener` and `noreferrer` both make `open` answer null, which would leave a window nobody can
  // close, so the link back into this app is cut explicitly instead.
  const popup = window.open(url, '_blank')
  if (popup === null) return { showing: false }
  popup.opener = null
  return { showing: true, popup }
}

/**
 * The page address with the id a sign-in carries for one call removed, so repeat deliveries of the same
 * request identify one page. A malformed address identifies itself.
 * @param url - an authorization page address.
 * @returns the address without its `elicitationId` parameter.
 */
function pageIdentity(url: string): string {
  if (!URL.canParse(url)) return url
  const parsed = new URL(url)
  if (!parsed.searchParams.has(APPROVAL_ID_PARAM)) return url
  parsed.searchParams.delete(APPROVAL_ID_PARAM)
  return parsed.toString()
}

/** One Host subscription per browser, shared by every account surface on the page. */
export class BrowserAccounts {
  /** The accounts, stream state, and notice every surface on the page reads. */
  readonly state: SnapshotStore<ConnectorAccountsState> = createSnapshotStore<ConnectorAccountsState>({
    accounts: new Map(), linked: true, notice: undefined,
  })

  /**
   * The page address this browser opened for an operation it started, keyed by account and by that address
   * without its per-call approval id. It lasts until the stream delivers the operation's result or the
   * account leaves.
   */
  private readonly followed = new Map<string, { readonly id: ConnectorOperationId; readonly opened: Map<string, OpenedPage> }>()
  /** Pages this browser opened for operations it did not start, keyed by account, deduped per operation like {@link followed}. */
  private readonly announced = new Map<string, { readonly id: ConnectorOperationId; readonly opened: Map<string, OpenedPage> }>()
  private seq = 0
  private disposed = false
  private readonly stream: RemoteStream<ConnectorAccountsView>
  private readonly observing: Promise<void>

  /**
   * @param ctx - the browser context carrying the Remote client.
   * @param remote - the `connectorAccounts` Remote.
   */
  constructor(private readonly ctx: Context, remote: Pick<ClientRemote['connectorAccounts'], 'watch'>) {
    this.stream = ctx.remote.$stream<ConnectorAccountsView>({
      name: 'Connector accounts', open: signal => remote.watch(signal),
      ended: () => new Error('Connector accounts stream ended'),
      carrierFailed: () => { this.patch({ linked: false }) },
    })
    this.observing = this.observe()
  }

  /**
   * Follow an operation this browser started, replacing the account's previous one.
   * @param key - the account key.
   * @param id - the operation the Host started.
   */
  follow(key: string, id: ConnectorOperationId): void {
    if (this.disposed) return
    // A sign-in this browser starts replaces the one it followed, so the pages of the replaced sign-in
    // close instead of stacking under the new one.
    const previous = this.followed.get(key)
    if (previous !== undefined) this.closePages(previous.opened)
    this.followed.set(key, { id, opened: new Map() })
    // The stream may have delivered the operation before the start call answered.
    const entry = this.state.getSnapshot().accounts.get(key)
    if (entry !== undefined) this.track(entry)
  }

  /** Report that a Remote call this browser made did not finish; the Host keeps the diagnostic. */
  failed(): void {
    this.notify({ kind: 'action-failed' })
  }

  /** Clear the notice once it has been shown. */
  dismissNotice(): void {
    this.patch({ notice: undefined })
  }

  /**
   * Stop observing the Host; afterwards the page opens no page and reports nothing more. Host-owned operations keep
   * running.
   * @returns after the stream closes.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.stream.dispose()
    await this.observing
  }

  private async observe(): Promise<void> {
    try {
      for await (const item of this.stream) {
        // An item the stream yielded just before disposal must not reach the disposed page.
        if (this.disposed) return
        this.show(item.value.accounts)
        item.accept()
      }
    } catch (error) {
      // A terminal failure, such as a Host without the registry, leaves the buttons disabled until the page reloads.
      if (this.disposed) return
      this.patch({ linked: false })
      this.ctx.logger.warn('connector accounts stream failed; reload the page to reconnect: %s', error)
    }
  }

  private show(entries: readonly ConnectorAccountEntry[]): void {
    const accounts = new Map(entries.map(entry => [entry.key, entry]))
    for (const key of [...this.followed.keys()]) if (!accounts.has(key)) this.followed.delete(key)
    for (const key of [...this.announced.keys()]) if (!accounts.has(key)) this.announced.delete(key)
    this.patch({ accounts, linked: true })
    for (const entry of entries) this.track(entry)
  }

  /** Open each new page of the followed operation once, announce each page of an operation the
   * registrant set to auto-open, and settle the tabs once either operation's result arrives. */
  private track(entry: ConnectorAccountEntry): void {
    const followed = this.followed.get(entry.key)
    const operation = entry.operation
    if (operation !== undefined && followed?.id !== operation.id && operation.autoOpen === true) {
      // A sign-in the Host runs for its human: every browser viewing the account shows its page once.
      let announced = this.announced.get(entry.key)
      if (announced?.id !== operation.id) {
        // The Host moved the account to a newer sign-in: pages of the one it replaced wait on nothing,
        // so they close rather than stack beside the page this delivery carries.
        if (announced !== undefined) this.closePages(announced.opened)
        announced = { id: operation.id, opened: new Map() }
        this.announced.set(entry.key, announced)
      }
      const page = operation.authorizationUrl
      // Mark only a page that actually opened, and open each page at most once per operation: a popup the
      // user dismissed stays dismissed instead of returning on the next stream delivery.
      if (page !== undefined) this.openPage(announced, page, operation.topLevel === true)
    }
    if (followed !== undefined) {
      const url = operation?.id === followed.id ? operation.authorizationUrl : undefined
      if (url !== undefined) this.openPage(followed, url, operation?.topLevel === true)
    }
    this.settle(entry)
  }

  /**
   * Show one operation's page in a single Sidebar tab. A page carries a per-call approval id, so a repeat
   * delivery of the same request differs in that id alone: it moves the tab holding that request to the new
   * address rather than stacking a second tab on the first.
   * @param tracked - the pages opened for the account's current operation.
   * @param url - the page address.
   * @param topLevelOnly - the operation's page resolves its caller from the provider's own session
   *   cookie, so only a top-level tab shows it; the Sidebar frame would stop at that provider's login.
   */
  private openPage(
    tracked: { readonly id: ConnectorOperationId; readonly opened: Map<string, OpenedPage> },
    url: string,
    topLevelOnly = false,
  ): void {
    const page = pageIdentity(url)
    const shown = tracked.opened.get(page)
    if (shown === undefined) {
      const opened = openAuthorizationPage(this.ctx, url, undefined, topLevelOnly)
      if (opened.showing) tracked.opened.set(page, { tabId: opened.tabId, popup: opened.popup, url })
      return
    }
    // A delivery carrying a newer approval id moves the tab that already shows this page instead of stacking
    // a second one; an identical delivery changes nothing, a tab the user closed stays closed, and a page in
    // a top-level popup has no tab to move.
    if (shown.url === url || shown.tabId === undefined || !this.tabShows(shown.tabId)) return
    openAuthorizationPage(this.ctx, url, shown.tabId, topLevelOnly)
    tracked.opened.set(page, { tabId: shown.tabId, popup: shown.popup, url })
  }

  /** Whether the Sidebar still hosts one opened tab; only a hosted tab is moved to a newer address. */
  private tabShows(tabId: TabId): boolean {
    const sidebar = this.ctx.get('sidebarRight')
    return sidebar !== undefined && sidebar.openTabs.getSnapshot().some(tab => tab.tabId === tabId)
  }

  /** Report a followed operation's success and close the Browser tabs this browser opened for the sign-in either map still holds. */
  private settle(entry: ConnectorAccountEntry): void {
    const result = entry.result
    if (result === undefined) return
    const followed = this.followed.get(entry.key)
    if (followed?.id === result.id) {
      this.followed.delete(entry.key)
      this.closePages(followed.opened)
      if (result.notice !== undefined) this.notify({ kind: 'succeeded', text: result.notice })
    }
    const announced = this.announced.get(entry.key)
    if (announced?.id === result.id) {
      this.announced.delete(entry.key)
      this.closePages(announced.opened)
    }
  }

  /** Close the pages one sign-in opened: its Sidebar tabs, and the top-level windows this app opened. */
  private closePages(pages: ReadonlyMap<string, OpenedPage>): void {
    const sidebar = this.ctx.get('sidebarRight')
    for (const { tabId, popup } of pages.values()) {
      try {
        if (tabId !== undefined) sidebar?.close(tabId)
        else if (popup !== undefined && !popup.closed) popup.close()
      } catch (closeError) {
        // The tab may belong to a Session that left the screen while the sign-in ran.
        this.ctx.logger.debug('connector-account: the authorization page stays open: %s', closeError)
      }
    }
  }

  private notify(
    notice: { readonly kind: 'succeeded'; readonly text: LocalizedText } | { readonly kind: 'action-failed' },
  ): void {
    if (this.disposed) return
    this.seq += 1
    const next: ConnectorAccountNotice = { ...notice, seq: this.seq }
    this.patch({ notice: next })
  }

  private patch(change: Partial<ConnectorAccountsState>): void {
    this.state.set({ ...this.state.getSnapshot(), ...change })
  }
}
