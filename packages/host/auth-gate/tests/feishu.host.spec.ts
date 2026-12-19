/** Exercise the browser login and identity cookie without contacting a provider. */
import { IncomingMessage, ServerResponse } from 'node:http'
import { CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { Socket } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply, type Config } from '../src/index.ts'

it('binds minimal Feishu sign-in to the browser, application and organization without storing the token', async () => {
  const ctx = new Context()
  const socket = new Socket()
  onTestFinished(async () => { vi.unstubAllGlobals(); socket.destroy(); await ctx.fiber.dispose() })
  const routes = new Map<string, WebRoute>()
  ctx.provide('connection', { authentication: new ConnectionAuthentication(ctx) } as never)
  ctx.provide('webServer', { register(route: WebRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } as WebServer)
  const channel: Config['channels'][string] = { enabled: true, preset: 'feishu', appId: 'cli_a', appSecret: 'fixture',
    redirectUri: 'https://host.example/auth/callback/feishu' }
  await ctx.plugin({ apply(scope: Context) {
    apply(scope, { channels: { feishu: channel }, adminUsers: [], identitySecret: 'test-only',
      identityCookieMaxAgeSec: 3600, oauthHttpTimeoutMs: 5000, stateTtlMs: 60000, maxPendingStates: 5 })
  } }).await()
  const exchange = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'private-fixture' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { open_id: 'ou_user', tenant_key: 'tenant_a' } }))
  vi.stubGlobal('fetch', exchange)
  async function invoke(path: string, query = '', cookie = '') {
    const request = new IncomingMessage(socket)
    request.headers = { host: 'host.example', 'x-forwarded-proto': 'https', cookie }
    request.url = path + '/feishu' + query
    const response = new ServerResponse(request)
    response.setHeader('cache-control', 'no-store')
    await routes.get(path)!.handler(request, response)
    return response
  }
  const login = await invoke('/auth/login')
  const url = new URL(String(login.getHeader('location')))
  expect(url.searchParams.get('scope')).toBe('contact:user.base:readonly')
  const query = '?code=fixture&state=' + url.searchParams.get('state')!
  expect((await invoke('/auth/callback', query)).statusCode).toBe(400)
  expect(exchange).not.toHaveBeenCalled()
  const state = String(login.getHeader('set-cookie')).split(';')[0]!
  const callback = await invoke('/auth/callback', query, state)
  expect(callback.statusCode).toBe(303)
  const cookie = String(callback.getHeader('set-cookie')).split(';')[0]!
  const identity = ctx.authIdentity?.userOfHeaders({ cookie })
  expect(identity).toMatchObject({ userId: 'ou_user', appId: 'cli_a', tenantKey: 'tenant_a', role: 'member' })
  expect(JSON.stringify(identity)).not.toContain('private-fixture')
  expect((await invoke('/auth/callback', query, state)).statusCode).toBe(400)
  let record: CredentialRecord | undefined
  class TestCredentials extends CredentialProvider {
    override resolve = vi.fn<CredentialProvider['resolve']>()
    override describe = vi.fn<CredentialProvider['describe']>()
    override set = vi.fn<CredentialProvider['set']>()
    override unset = vi.fn<CredentialProvider['unset']>()
    override describeRecord = vi.fn<CredentialProvider['describeRecord']>()
    override listRecords = vi.fn<CredentialProvider['listRecords']>()
    override deleteRecord = vi.fn<CredentialProvider['deleteRecord']>()
    override readRecord = async () => record
    override modifyRecord: CredentialProvider['modifyRecord'] = async (_key, mutate) => {
      record = await mutate(record) ?? record
      return record
    }
  }
  new TestCredentials(ctx)
  const gate = ctx.authIdentity!
  gate.claimedTenant = () => 'tenant_a'
  const dispose = gate.registerReply('cli_a', 'ou_user', async () => ({}))
  const grant = gate.replyGrant('cli_a', 'ou_user')!
  let link = ''
  const cancel = new AbortController()
  const canceled = grant.login((value) => { link = value }, cancel.signal)
  cancel.abort()
  await expect(canceled).rejects.toThrow()
  expect((await invoke('/auth/login', new URL(link, 'https://host.example').search, cookie)).statusCode).toBe(403)
  const waiting = new AbortController()
  const aborted = grant.login((value) => { link = value }, waiting.signal)
  const page = await invoke('/auth/login', new URL(link, 'https://host.example').search, cookie)
  const target = new URL(String(page.getHeader('location')))
  const session = String(page.getHeader('set-cookie')).split(';')[0]!
  waiting.abort()
  await expect(aborted).rejects.toThrow()
  const stale = await invoke('/auth/callback', '?code=fixture&state=' + target.searchParams.get('state')!, cookie + '; ' + session)
  expect(stale.statusCode).toBe(403)
  expect(exchange).toHaveBeenCalledTimes(2)
  for (const [open_id, tenant_key] of [['ou_other', 'tenant_a'], ['ou_user', 'tenant_b'], ['ou_user', 'tenant_a']] as const) {
    const matches = open_id === 'ou_user' && tenant_key === 'tenant_a'
    const done = grant.login((value) => { link = value }, new AbortController().signal).then(() => true, () => false)
    const page = await invoke('/auth/login', new URL(link, 'https://host.example').search, cookie)
    const target = new URL(String(page.getHeader('location')))
    const scope = target.searchParams.get('scope')
    expect(scope).toContain('im:message.send_as_user')
    expect(scope).toContain('contact:user:search')
    expect(scope).not.toContain('im:chat')
    const session = String(page.getHeader('set-cookie')).split(';')[0]!
    exchange.mockResolvedValueOnce(Response.json({ scope, access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ data: { open_id, tenant_key } }))
    const result = await invoke('/auth/callback', '?code=fixture&state=' + target.searchParams.get('state')!, cookie + '; ' + session)
    expect(result.getHeader('set-cookie')).toBeUndefined()
    expect(await done).toBe(matches)
    expect(await grant.canSearch()).toBe(matches)
    expect(await grant.token()).toBe(matches ? 'fixture-access' : undefined)
  }
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3601_000)
  onTestFinished(() => { now.mockRestore() })
  exchange.mockResolvedValueOnce(Response.json({
    scope: 'search:message im:message.p2p_msg:get_as_user im:message.send_as_user',
    access_token: 'rotated', refresh_token: 'replacement', expires_in: 3600,
  })).mockResolvedValueOnce(Response.json({ data: { open_id: 'ou_user', tenant_key: 'tenant_a' } }))
  expect(await grant.token()).toBe('rotated')
  expect(await grant.token()).toBe('rotated')
  expect(await grant.canSearch()).toBe(false)
  now.mockRestore()
  const oldHandle = gate.replyFor('cli_a', 'ou_user')!
  const retired = grant.login(vi.fn(), new AbortController().signal)
  dispose()
  await expect(retired).rejects.toThrow('incomplete')
  const unmount = gate.registerReply('cli_a', 'ou_user', async () => ({}))
  await expect(oldHandle({ action: 'enable' })).rejects.toThrow('Expired registration')
  await expect(grant.logout()).rejects.toThrow('Expired authorization')
  expect(await grant.token()).toBeUndefined()
  expect(await gate.replyGrant('cli_a', 'ou_user')?.token()).toBe('rotated')
  unmount()
  channel.appId = 'cli_b'
  expect(ctx.authIdentity?.userOfHeaders({ cookie })).toBeUndefined()
})
