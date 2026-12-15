// @vitest-environment jsdom
/** The browser follows every registered account through one Host stream and keeps only what this browser started. */
import { Context } from '@deepseek-ai/cordis'
import { RemoteStreamCarrierError, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { BrowserAccounts, openAuthorizationPage } from '../src/client/state.ts'
import type { ConnectorAccountEntry, ConnectorAccountsView, ConnectorOperationId } from '../src/types.ts'

const OP = 'op-1' as ConnectorOperationId
const NEXT = 'op-2' as ConnectorOperationId
const FIXTURE = '@acme/fixture'
const OTHER = 'mcp:other'
const COPY = { title: 'Fixture account', hint: 'Shared.', activation: { title: 'Connect', body: 'On.', connect: 'Connect' } }

function entry(key: string, extra: Partial<ConnectorAccountEntry> = {}): ConnectorAccountEntry {
  return { key, copy: COPY, display: { phase: 'disconnected', status: 'Not connected', buttons: [], notes: [] }, ...extra }
}

const waiting = (url?: string, id = OP): Partial<ConnectorAccountEntry> =>
  ({ operation: { id, ...url === undefined ? {} : { authorizationUrl: url } } })

function fixture() {
  const queue: ConnectorAccountsView[] = []
  let wake: (() => void) | undefined, closed = false, failure: Error | undefined, accepted = 0
  let options!: RemoteStreamOptions<ConnectorAccountsView>
  const open = () => ({
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (failure !== undefined) throw failure
        // A queued item still arrives after close, as an item the stream yielded just before disposal does.
        const next = queue.shift()
        if (next !== undefined) { yield { value: next, accept: () => { accepted++ } }; continue }
        if (closed) return
        await new Promise<void>((resolve) => { wake = resolve })
      }
    },
    dispose: vi.fn(async () => { closed = true; wake?.() }),
  })
  const streams: Array<ReturnType<typeof open>> = []
  const remote = { watch: vi.fn() }
  const ctx = new Context()
  ctx.provide('remote', {
    $stream: (value: typeof options) => {
      options = value
      closed = false
      failure = undefined
      streams.push(open())
      return streams.at(-1)
    },
  })
  // A returned window means the page opened; a `null` return models a blocked popup.
  const windowOpen = vi.spyOn(window, 'open').mockReturnValue({} as Window)
  const browser = new BrowserAccounts(ctx, remote)
  onTestFinished(async () => { await browser.dispose(); windowOpen.mockRestore(); await ctx.fiber.dispose() })
  return {
    ctx, browser, remote, open: windowOpen, streams, options: () => options,
    state: () => browser.state.getSnapshot(),
    deliver(view: ConnectorAccountsView) { queue.push(view); wake?.() },
    async publish(...entries: ConnectorAccountEntry[]) {
      const target = accepted + 1
      this.deliver({ accounts: entries })
      await vi.waitFor(() => { expect(accepted).toBe(target) })
    },
    fail(error: Error) { failure = error; wake?.() },
  }
}

it('mirrors the Host accounts by key and reports carrier loss until the next item', async () => {
  const b = fixture()
  expect(b.state()).toEqual({ accounts: new Map(), linked: true, notice: undefined })
  const open = b.options().open(new AbortController().signal)
  expect(b.remote.watch).toHaveBeenCalledOnce()
  expect(open).toBe(b.remote.watch.mock.results[0]?.value)
  await b.publish(entry(FIXTURE), entry(OTHER))
  expect([...b.state().accounts.keys()]).toEqual([FIXTURE, OTHER])
  b.options().carrierFailed?.(new RemoteStreamCarrierError('offline'))
  expect(b.state().linked).toBe(false)
  await b.publish(entry(FIXTURE))
  expect(b.state().linked).toBe(true)
  expect([...b.state().accounts.keys()]).toEqual([FIXTURE])
  expect(b.options().ended(true).message).toBe('Connector accounts stream ended')
})

it('opens each new authorization page of an operation this browser started once, and no other account\'s', async () => {
  const b = fixture()
  b.browser.follow(FIXTURE, OP)
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')), entry(OTHER, waiting('https://example.com/other')))
  expect(b.open.mock.calls).toEqual([['https://example.com/a', '_blank']])
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')))
  await b.publish(entry(FIXTURE, waiting('http://127.0.0.1:8123/authorize')))
  // Another browser's operation on the same account opens nothing here.
  await b.publish(entry(FIXTURE, waiting('https://example.com/b', NEXT)))
  expect(b.open.mock.calls.map(([url]) => url)).toEqual(['https://example.com/a', 'http://127.0.0.1:8123/authorize'])
})

it('opens the page at once when the stream delivered the operation before the start call answered', async () => {
  const b = fixture()
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')))
  expect(b.open).not.toHaveBeenCalled()
  b.browser.follow(FIXTURE, OP)
  expect(b.open).toHaveBeenCalledWith('https://example.com/a', '_blank')
})

it('opens each new page of an operation the registrant announced, once per operation, without this browser starting it', async () => {
  const b = fixture()
  const announced = (url: string, id = OP): Partial<ConnectorAccountEntry> =>
    ({ operation: { id, authorizationUrl: url, autoOpen: true } })
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  expect(b.open.mock.calls).toEqual([['https://example.com/a', '_blank']])
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  expect(b.open).toHaveBeenCalledOnce()
  // A later operation of the same account announces its page again.
  await b.publish(entry(FIXTURE, announced('https://example.com/b', NEXT)))
  expect(b.open.mock.calls.map(([url]) => url)).toEqual(['https://example.com/a', 'https://example.com/b'])
  // Withdrawing the account drops its announcement record; a re-registration starts a fresh one.
  await b.publish(entry(OTHER))
  await b.publish(entry(FIXTURE, announced('https://example.com/c', OP)))
  expect(b.open.mock.calls.map(([url]) => url)).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c'])
})

it('opens an announced page once, moves its hosted tab to a newer approval id, and leaves a closed tab closed', async () => {
  const b = fixture()
  const openTab = vi.fn()
  const hosted = new Set<TabId>(['page' as TabId])
  b.ctx.provide('sidebarRight', {
    openTab,
    active: () => ({ id: 'page' as TabId, kind: 'browser', contentId: 'browser', title: 'Browser' }),
    openTabs: { getSnapshot: () => [...hosted].map(tabId => ({ sessionId: 'session' as never, tabId, kind: 'browser', contentId: 'browser' })) },
  })
  b.ctx.provide('sidebarRightTabs', { get: (kind: string) => (kind === 'browser' ? {} : undefined) })
  const announced = { operation: { id: OP, authorizationUrl: 'https://example.com/a', autoOpen: true } }
  await b.publish(entry(FIXTURE, announced))
  expect(openTab).toHaveBeenCalledOnce()
  // The page is still hosted, so a republished delivery adds no second tab.
  await b.publish(entry(FIXTURE, announced))
  expect(openTab).toHaveBeenCalledOnce()
  // A newer approval id for the same page moves the hosted tab instead of stacking another one.
  await b.publish(entry(FIXTURE, { operation: { id: OP, authorizationUrl: 'https://example.com/a?elicitationId=2', autoOpen: true } }))
  expect(openTab).toHaveBeenCalledTimes(2)
  expect((openTab.mock.calls[1]![1] as { replaceTab?: TabId }).replaceTab).toBe('page')
  // The user closed the tab: republishing the same operation leaves it closed instead of reopening a page
  // the user dismissed.
  hosted.clear()
  await b.publish(entry(FIXTURE, announced))
  expect(openTab).toHaveBeenCalledTimes(2)
})

it('retries an announced page a blocked popup did not open, and marks it once an open succeeds', async () => {
  const b = fixture()
  const announced = (url: string, id = OP): Partial<ConnectorAccountEntry> =>
    ({ operation: { id, authorizationUrl: url, autoOpen: true } })
  b.open.mockReturnValue(null)
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  // An unopened page stays unmarked, so each delivery retries it.
  expect(b.open.mock.calls).toHaveLength(2)
  b.open.mockReturnValue({} as Window)
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  await b.publish(entry(FIXTURE, announced('https://example.com/a')))
  expect(b.open.mock.calls).toHaveLength(3)
})

it('reports the success of an operation this browser started once, and stops following it', async () => {
  const b = fixture()
  b.browser.follow(FIXTURE, OP)
  await b.publish(entry(FIXTURE, { result: { id: NEXT, notice: 'Other browser connected' } }))
  expect(b.state().notice).toBeUndefined()
  await b.publish(entry(FIXTURE, { result: { id: OP, notice: 'Fixture connected' } }))
  expect(b.state().notice).toEqual({ seq: 1, kind: 'succeeded', text: 'Fixture connected' })
  b.browser.dismissNotice()
  await b.publish(entry(FIXTURE, { result: { id: OP, notice: 'Fixture connected' } }))
  expect(b.state().notice).toBeUndefined()

  // A result without the registrant's text, or a cancelled or failed one, reports nothing.
  b.browser.follow(FIXTURE, NEXT)
  await b.publish(entry(FIXTURE, { result: { id: NEXT } }))
  expect(b.state().notice).toBeUndefined()
})

it('forgets the operation of an account the Host withdrew', async () => {
  const b = fixture()
  b.browser.follow(FIXTURE, OP)
  await b.publish(entry(OTHER))
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')))
  expect(b.open).not.toHaveBeenCalled()
})

it('reports a call that did not finish with a fresh notice each time', () => {
  const b = fixture()
  b.browser.failed()
  b.browser.failed()
  expect(b.state().notice).toEqual({ seq: 2, kind: 'action-failed' })
})

it('keeps the buttons disabled and logs a terminal stream failure, opening no second stream', async () => {
  const b = fixture()
  const warn = vi.spyOn(b.ctx.logger, 'warn').mockImplementation(() => {})
  await b.publish(entry(FIXTURE))
  b.fail(new Error('Host without the registry'))
  await vi.waitFor(() => { expect(b.state().linked).toBe(false) })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('connector accounts stream failed'), expect.any(Error))
  expect(b.streams).toHaveLength(1)
  expect([...b.state().accounts.keys()]).toEqual([FIXTURE])
})

it('opens nothing and reports nothing after disposal', async () => {
  const b = fixture()
  await b.browser.dispose()
  b.browser.follow(FIXTURE, OP)
  b.browser.failed()
  expect(b.state().notice).toBeUndefined()
})

it('shows nothing for a stream that fails while the page disposes it', async () => {
  const b = fixture()
  const disposing = b.browser.dispose()
  b.fail(new Error('carrier lost'))
  await disposing
  expect(b.state().linked).toBe(true)
})

it('ignores an item the stream yielded just before disposal', async () => {
  const b = fixture()
  const disposing = b.browser.dispose()
  b.deliver({ accounts: [entry(FIXTURE)] })
  await disposing
  expect(b.state().accounts.size).toBe(0)
})

it('opens only HTTPS pages and HTTP pages on loopback addresses', () => {
  // A context without the Sidebar services takes the top-level tab for every allowed page.
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
  onTestFinished(() => { windowOpen.mockRestore() })
  for (const url of [undefined, 'not a url', 'http://example.com/a', 'javascript:alert(1)']) openAuthorizationPage(ctx, url)
  expect(windowOpen).not.toHaveBeenCalled()
  for (const url of ['https://example.com/a', 'http://localhost:1/a', 'http://[::1]:1/a', 'http://127.0.0.1:1/a']) openAuthorizationPage(ctx, url)
  expect(windowOpen.mock.calls.map(([url]) => url)).toEqual([
    'https://example.com/a', 'http://localhost:1/a', 'http://[::1]:1/a', 'http://127.0.0.1:1/a',
  ])
})

it('hosts the page in the Sidebar Browser tab when the Sidebar can show it', () => {
  const openTab = vi.fn()
  const active = vi.fn(() => ({ id: 'page' as TabId, kind: 'browser', contentId: 'browser', title: 'Browser' }))
  const ctx = new Context()
  ctx.provide('sidebarRight', { openTab, active })
  ctx.provide('sidebarRightTabs', { get: (kind: string) => (kind === 'browser' ? {} : undefined) })
  onTestFinished(() => { void ctx.fiber.dispose() })
  const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
  onTestFinished(() => { windowOpen.mockRestore() })
  openAuthorizationPage(ctx, 'https://example.com/a')
  expect(openTab).toHaveBeenCalledWith('browser', { params: { url: 'https://example.com/a' } })
  expect(windowOpen).not.toHaveBeenCalled()
  expect(openAuthorizationPage(ctx, 'https://example.com/b')).toEqual({ showing: true, tabId: 'page' })
  // A tab the Browser did not end up activating hosts nothing this call may close.
  active.mockReturnValue({ id: 'guide' as TabId, kind: 'guide', contentId: 'guide', title: 'Guide' })
  expect(openAuthorizationPage(ctx, 'https://example.com/c')).toEqual({ showing: true, tabId: undefined })
})

it('falls back to a top-level tab when the Sidebar refuses the page', () => {
  const ctx = new Context()
  ctx.provide('sidebarRight', { openTab: vi.fn(() => { throw new Error('no Session on screen') }) })
  ctx.provide('sidebarRightTabs', { get: () => ({}) })
  onTestFinished(() => { void ctx.fiber.dispose() })
  const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null)
  onTestFinished(() => { windowOpen.mockRestore() })
  openAuthorizationPage(ctx, 'https://example.com/a')
  expect(windowOpen).toHaveBeenCalledWith('https://example.com/a', '_blank')
  // A blocked popup opened nothing, so a later delivery may retry the page.
  expect(openAuthorizationPage(ctx, 'https://example.com/b')).toEqual({ showing: false })
})

it('closes the Sidebar tab a settled sign-in opened, and keeps a page whose tab cannot close', async () => {
  const b = fixture()
  const close = vi.fn()
  b.ctx.provide('sidebarRight', {
    openTab: vi.fn(),
    active: () => ({ id: 'page' as TabId, kind: 'browser', contentId: 'browser', title: 'Browser' }),
    close,
  })
  b.ctx.provide('sidebarRightTabs', { get: (kind: string) => (kind === 'browser' ? {} : undefined) })
  b.browser.follow(FIXTURE, OP)
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')))
  expect(b.open).not.toHaveBeenCalled()
  await b.publish(entry(FIXTURE, { result: { id: OP, notice: 'Fixture connected' } }))
  expect(close).toHaveBeenCalledWith('page')

  // An announced sign-in this browser did not start closes its own tab too.
  await b.publish(entry(FIXTURE, { operation: { id: NEXT, authorizationUrl: 'https://example.com/b', autoOpen: true } }))
  close.mockImplementation(() => { throw new Error('Session left the screen') })
  const debug = vi.spyOn(b.ctx.logger, 'debug').mockImplementation(() => {})
  await b.publish(entry(FIXTURE, { result: { id: NEXT } }))
  expect(close).toHaveBeenCalledTimes(2)
  expect(debug).toHaveBeenCalledWith(expect.stringContaining('stays open'), expect.any(Error))
})

it('cuts the opener link of a top-level page it opened and closes that window once the sign-in settles', async () => {
  const b = fixture()
  const popup = { closed: false, close: vi.fn() } as unknown as Window
  b.open.mockReturnValue(popup)
  b.browser.follow(FIXTURE, OP)
  await b.publish(entry(FIXTURE, waiting('https://example.com/a')))
  expect(b.open).toHaveBeenCalledOnce()
  expect((popup as unknown as { opener: unknown }).opener).toBeNull()
  await b.publish(entry(FIXTURE, { result: { id: OP } }))
  expect(popup.close).toHaveBeenCalledOnce()
})
