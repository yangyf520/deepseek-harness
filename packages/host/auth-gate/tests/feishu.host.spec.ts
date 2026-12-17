/** Exercise the browser login and identity cookie without contacting a provider. */
import { IncomingMessage, ServerResponse } from 'node:http'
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
  const query = '?code=fixture&state=' + url.searchParams.get('state')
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
  channel.appId = 'cli_b'
  expect(ctx.authIdentity?.userOfHeaders({ cookie })).toBeUndefined()
})
