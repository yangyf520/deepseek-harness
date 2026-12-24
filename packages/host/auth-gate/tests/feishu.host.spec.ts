/** Exercise the browser login and identity cookie without contacting a provider. */
import { IncomingMessage, ServerResponse } from 'node:http'
import { CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { Socket } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply, type Config } from '../src/index.ts'

/** Drive one registered Feishu web route over synthetic Node HTTP objects. */
function routeInvoker(socket: Socket, routes: Map<string, WebRoute>) {
  return async function invoke(path: string, query = '', cookie = '') {
    const request = new IncomingMessage(socket)
    request.headers = { host: 'host.example', 'x-forwarded-proto': 'https', cookie }
    request.url = path + '/feishu' + query
    const response = new ServerResponse(request)
    response.setHeader('cache-control', 'no-store')
    await routes.get(path)!.handler(request, response)
    return response
  }
}

it('uses the Feishu connector environment credentials for the default OAuth channel', async () => {
  vi.stubEnv('OAUTH_TYPE', '')
  vi.stubEnv('OAUTH_APP_ID', '')
  vi.stubEnv('OAUTH_APP_SECRET', '')
  vi.stubEnv('OAUTH_APP_ID', 'cli_env')
  vi.stubEnv('OAUTH_APP_SECRET', 'fixture')
  const ctx = new Context()
  const socket = new Socket()
  onTestFinished(async () => { vi.unstubAllEnvs(); socket.destroy(); await ctx.fiber.dispose() })
  ctx.provide('connection', { authentication: new ConnectionAuthentication(ctx) } as never)
  ctx.provide('webServer', { register() { return () => {} } } as WebServer)
  await ctx.plugin({ apply(scope: Context) {
    apply(scope, { channels: {}, adminUsers: [], identitySecret: 'test-only',
      identityCookieMaxAgeSec: 3600, oauthHttpTimeoutMs: 5000, stateTtlMs: 60000, maxPendingStates: 5 })
  } }).await()
  expect(ctx.authIdentity?.enforcing()).toBe(true)
})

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
    .mockResolvedValueOnce(Response.json({ code: 0, data: { user: { employee_no: 'E10001', department_ids: ['D100'] } } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { department: { name: '示例部门', department_id: 'D100' } } }))
    .mockImplementation(async () => Response.json({ code: 1 }))
  vi.stubGlobal('fetch', exchange)
  const invoke = routeInvoker(socket, routes)
  const login = await invoke('/auth/login')
  const url = new URL(String(login.getHeader('location')))
  expect(url.searchParams.get('scope')?.split(' ')).toEqual([
    'contact:user.base:readonly', 'contact:contact.base:readonly', 'contact:user.employee_number:read',
    'contact:user.department:readonly', 'contact:department.base:readonly',
  ])
  const query = '?code=fixture&state=' + url.searchParams.get('state')!
  expect((await invoke('/auth/callback', query)).statusCode).toBe(400)
  expect(exchange).not.toHaveBeenCalled()
  const state = String(login.getHeader('set-cookie')).split(';')[0]!
  const callback = await invoke('/auth/callback', query, state)
  expect(callback.statusCode).toBe(303)
  const cookie = String(callback.getHeader('set-cookie')).split(';')[0]!
  const identity = ctx.authIdentity?.userOfHeaders({ cookie })
  expect(identity).toMatchObject({ userId: 'ou_user', appId: 'cli_a', tenantKey: 'tenant_a', role: 'member',
    employeeNo: 'E10001', departmentName: '示例部门', departmentId: 'D100' })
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
  expect(exchange).toHaveBeenCalledTimes(4)
  for (const [open_id, tenant_key] of [['ou_other', 'tenant_a'], ['ou_user', 'tenant_b'], ['ou_user', 'tenant_a']] as const) {
    const matches = open_id === 'ou_user' && tenant_key === 'tenant_a'
    const done = grant.login((value) => { link = value }, new AbortController().signal).then(() => true, () => false)
    const page = await invoke('/auth/login', new URL(link, 'https://host.example').search, cookie)
    const target = new URL(String(page.getHeader('location')))
    const scope = target.searchParams.get('scope')
    expect(scope).toContain('im:message:readonly')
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
    scope: 'search:message im:message:readonly im:message.p2p_msg:get_as_user im:message.send_as_user im:message.reactions:read',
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

it('lets a scanning device finish reply OAuth without the desktop identity cookie', async () => {
  const ctx = new Context()
  const socket = new Socket()
  onTestFinished(async () => { vi.unstubAllGlobals(); socket.destroy(); await ctx.fiber.dispose() })
  const routes = new Map<string, WebRoute>()
  ctx.provide('connection', { authentication: new ConnectionAuthentication(ctx) } as never)
  ctx.provide('webServer', { register(route: WebRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } as WebServer)
  await ctx.plugin({ apply(scope: Context) {
    apply(scope, { channels: { feishu: { enabled: true, preset: 'feishu', appId: 'cli_a', appSecret: 'fixture',
      redirectUri: 'https://host.example/auth/callback/feishu' } }, adminUsers: [], identitySecret: 'test-only',
    identityCookieMaxAgeSec: 3600, oauthHttpTimeoutMs: 5000, stateTtlMs: 60000, maxPendingStates: 5 })
  } }).await()
  const invoke = routeInvoker(socket, routes)
  const exchange = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'login-fixture' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { open_id: 'ou_user', tenant_key: 'tenant_a' } }))
    .mockImplementation(async () => Response.json({ code: 1 }))
  vi.stubGlobal('fetch', exchange)
  const login = await invoke('/auth/login')
  const start = new URL(String(login.getHeader('location')))
  const signed = await invoke('/auth/callback', '?code=fixture&state=' + start.searchParams.get('state')!,
    String(login.getHeader('set-cookie')).split(';')[0]!)
  const cookie = String(signed.getHeader('set-cookie')).split(';')[0]!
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
  const done = grant.login((value) => { link = value }, new AbortController().signal).then(() => true, () => false)
  expect((await invoke('/auth/login', '?reply=missing')).statusCode).toBe(403)
  const page = await invoke('/auth/login', new URL(link, 'https://host.example').search)
  expect(page.statusCode).toBe(302)
  const target = new URL(String(page.getHeader('location')))
  const session = String(page.getHeader('set-cookie')).split(';')[0]!
  const scope = target.searchParams.get('scope')
  exchange.mockResolvedValueOnce(Response.json({ scope, access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ data: { open_id: 'ou_user', tenant_key: 'tenant_a' } }))
  const result = await invoke('/auth/callback', '?code=fixture&state=' + target.searchParams.get('state')!, session)
  expect(result.statusCode).toBe(200)
  expect(result.getHeader('set-cookie')).toBeUndefined()
  expect(await done).toBe(true)
  expect(await grant.token()).toBe('fixture-access')
  expect(cookie).toContain('dsh-identity=')
  dispose()
})

it('fills /auth/me from the registered directory reader when the cookie has no department', async () => {
  const ctx = new Context()
  const socket = new Socket()
  onTestFinished(async () => { vi.unstubAllGlobals(); socket.destroy(); await ctx.fiber.dispose() })
  const routes = new Map<string, WebRoute>()
  ctx.provide('connection', { authentication: new ConnectionAuthentication(ctx) } as never)
  ctx.provide('webServer', { register(route: WebRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } as WebServer)
  await ctx.plugin({ apply(scope: Context) {
    apply(scope, { channels: { feishu: { enabled: true, preset: 'feishu', appId: 'cli_a', appSecret: 'fixture',
      redirectUri: 'https://host.example/auth/callback/feishu' } }, adminUsers: [], identitySecret: 'test-only',
    identityCookieMaxAgeSec: 3600, oauthHttpTimeoutMs: 5000, stateTtlMs: 60000, maxPendingStates: 5 })
  } }).await()
  const exchange = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'login-fixture' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { open_id: 'ou_user', tenant_key: 'tenant_a' } }))
    .mockImplementation(async () => Response.json({ code: 1 }))
  vi.stubGlobal('fetch', exchange)
  const invoke = routeInvoker(socket, routes)
  const login = await invoke('/auth/login')
  const start = new URL(String(login.getHeader('location')))
  const signed = await invoke('/auth/callback', '?code=fixture&state=' + start.searchParams.get('state')!,
    String(login.getHeader('set-cookie')).split(';')[0]!)
  const cookie = String(signed.getHeader('set-cookie')).split(';')[0]!
  const identity = ctx.authIdentity!.userOfHeaders({ cookie })!
  expect(identity).toMatchObject({ userId: 'ou_user', appId: 'cli_a' })
  expect(identity.departmentName).toBeUndefined()
  expect(await ctx.authIdentity!.withDirectory(identity)).not.toHaveProperty('departmentName')
  const dispose = ctx.authIdentity!.registerDirectory('cli_a', 'ou_user', async () => ({
    employeeNo: 'E10001', departmentName: '示例部门', departmentId: 'D100',
  }))
  expect(await ctx.authIdentity!.withDirectory(identity)).toMatchObject({
    employeeNo: 'E10001', departmentName: '示例部门', departmentId: 'D100',
  })
  dispose()
})
