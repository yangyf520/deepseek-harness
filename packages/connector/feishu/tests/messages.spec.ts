/** Exercise message identity and history parsing through the same CLI executor as account operations. */
import { Context } from '@deepseek-ai/cordis'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { createLarkHandle, type DmProvider, type LarkHandle } from '../src/messages.ts'
import { ScriptedSubprocess } from './harness.ts'

const signal = new AbortController().signal
let handle: LarkHandle
let provider: DmProvider
let subprocess: ScriptedSubprocess

beforeEach(async () => {
  const ctx = new Context()
  await ctx.plugin(ScriptedSubprocess)
  subprocess = ctx.subprocess as ScriptedSubprocess
  handle = createLarkHandle(subprocess, ctx.logger, { binDir: undefined, commandTimeoutMs: 5000 })
  provider = handle.provider
  onTestFinished(async () => {
    await handle.dispose()
    await ctx.fiber.dispose()
  })
})

it('requires a verified user with an open ID for private messages', async () => {
  const user = { available: true, status: 'ready', verified: false, openId: 'ou_owner',
    scope: 'search:message im:message:readonly im:message.p2p_msg:get_as_user im:message.send_as_user im:message.reactions:read' }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ appId: 'cli_app', identities: { user } }) }) }
  expect(await provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
  user.verified = true
  expect(await provider.authStatus(signal)).toEqual({ connected: true, openId: 'ou_owner' })
  user.scope = ''
  expect(await provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
  user.openId = ''
  expect(await provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
})

it('reads only the requested chat and keeps user text in the correct conversation', async () => {
  const message = {
    message_id: 'om_1', chat_id: 'oc_a', sender: { id: 'ou_a', sender_type: 'user' },
    msg_type: 'text', content: JSON.stringify({ text: '确认时间' }),
  }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ data: { messages: [message] } }) }) }
  expect(await provider.history('oc_a', 1, signal)).toMatchObject([{ text: '确认时间', senderId: 'ou_a' }])
  await expect(provider.history('oc_b', 1, signal)).rejects.toThrow('Invalid Feishu chat history')
})

it('reads the text of a rich-text message from OpenAPI history', async () => {
  const content = JSON.stringify({ title: '排期', content: [
    [{ tag: 'at', user_name: '示例同事' }, { tag: 'text', text: ' 明天几点？' }],
    [{ tag: 'a', text: '文档', href: 'https://example.com' }],
  ] })
  const item = {
    message_id: 'om_post', chat_id: 'oc_a', sender: { id: 'ou_a', sender_type: 'user' }, msg_type: 'post', body: { content },
  }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ code: 0, data: { items: [item] } }) }) }
  expect(await provider.history('oc_a', 1, signal)).toMatchObject([{ text: '排期\n示例同事 明天几点？\n文档' }])
})

it('reads only the published document revision and excludes comments', async () => {
  const document = { document_id: 'docA', revision_id: 3, content: '正文', reference_map: { comments: 'private' } }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ data: { document } }) }) }
  expect(await handle.readSection('docA', 'heading', 3, signal)).toBe('正文')
  expect(await handle.readSection('docA', 'heading', 2, signal)).toBeUndefined()
  expect(await handle.readSection('docB', 'heading', 3, signal)).toBeUndefined()
  expect(await handle.readSection('docA', '--help', 3, signal)).toBeUndefined()
})

it('never broadens an invalid space and returns only search hints', async () => {
  let calls = 0
  subprocess.respond = (process) => {
    calls++
    const results = [{ title_highlighted: '<h>激活</h>', summary_highlighted: '检查<hb>时间</hb>', token: 'hidden' }]
    process.reply({ stdout: JSON.stringify({ data: { results } }) })
  }
  expect(await handle.searchSpace('', '激活', signal)).toEqual([])
  expect(await handle.searchSpace('a,b', '激活', signal)).toEqual([])
  expect(await handle.searchSpace('a', 'x'.repeat(31), signal)).toEqual([])
  expect(calls).toBe(0)
  expect(await handle.searchSpace('space_1', '激活', signal)).toEqual([{ title: '激活', summary: '检查时间' }])
})

it('pins authorization and contact search to one app and profile and exposes only trusted device URLs', async () => {
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' },
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  const offers: string[] = []
  const user = { available: true, status: 'ready', verified: true, openId: 'ou_me', scope: '' }
  const link = 'https://accounts.feishu.cn/device'
  subprocess.respond = (process) => {
    const args = process.spec.argv.slice(1)
    expect(args.slice(-2)).toEqual(['--profile', 'ou_me'])
    const events = [
      { event: 'device_authorization', verification_uri_complete: 'https://feishu.cn.example.org/' },
      { event: 'device_authorization', verification_uri_complete: link },
      { event: 'authorization_complete', user_open_id: 'ou_me', missing: [] },
    ]
    if (args[1] === 'login') process.reply({ stdout: events.map(event => JSON.stringify(event)).join('\n') + '\n' })
    else if (args[1] === 'status') process.reply({ stdout: JSON.stringify({ appId: 'cli_app', identities: { user } }) })
    else process.reply({ stdout: JSON.stringify({ data: { users: [{ open_id: 'ou_a', localized_name: '甲', email: 'private' }] } }) })
  }
  await account.login((url) => { offers.push(url) }, signal)
  expect(offers).toEqual([link])
  expect(await account.provider.authStatus(signal, 'identity')).toMatchObject({
    connected: true, replies: false,
    missing: ['search:message', 'im:message:readonly', 'im:message.p2p_msg:get_as_user', 'im:message.send_as_user', 'im:message.reactions:read'],
  })
  user.scope = 'search:message im:message:readonly im:message.p2p_msg:get_as_user im:message.send_as_user im:message.reactions:read'
  expect(await account.contacts('甲', signal)).toEqual([{ openId: 'ou_a', name: '甲' }])
  expect(await account.provider.authStatus(signal)).toMatchObject({ connected: true })
  user.openId = 'ou_another'
  expect(await account.provider.authStatus(signal)).toMatchObject({ connected: false })
  await account.logout(signal)
})

it('reuses verified grants after CLI refresh and rejects a changed app, tenant, user or scope', async () => {
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' }, tenant: () => 'tenant_a',
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  let appId = 'cli_app'
  let tenant = 'tenant_a'
  const user = { openId: 'ou_me', available: true, verified: true, status: 'needs_refresh', scope: 'docx:document:readonly search:docs:read' }
  const requested: string[] = []
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    expect(args.slice(-2)).toEqual(['--profile', 'ou_me'])
    if (args[1] === 'status') {
      if (args.includes('--verify') && user.verified) user.status = 'ready'
      child.reply({ stdout: JSON.stringify({ appId, identities: { user } }) })
    } else if (args[1] === 'login') {
      requested.push(String(args[3]))
      child.reply({ stdout: '{"event":"authorization_complete","user_open_id":"ou_me","missing":[]}\n' })
    } else {
      expect(args[2]).toBe('/open-apis/authen/v1/user_info')
      child.reply({ stdout: JSON.stringify({ data: { open_id: 'ou_me', tenant_key: tenant } }) })
    }
  }
  await account.login(vi.fn(), signal, 'documents')
  expect(requested).toEqual([])
  expect(user.status).toBe('ready')
  expect(await account.provider.authStatus(signal)).toMatchObject({ connected: false })
  await account.login(vi.fn(), signal, 'replies')
  expect(requested[0]).toContain('im:message.send_as_user')
  expect(requested[0]).toContain('docx:document:readonly')
  const check = () => account.provider.authStatus(signal, 'documents')
  tenant = 'tenant_b'
  expect(await check()).toMatchObject({ connected: false })
  tenant = 'tenant_a'
  appId = 'cli_other'
  expect(await check()).toMatchObject({ connected: false })
  appId = 'cli_app'
  user.openId = 'ou_other'
  expect(await check()).toMatchObject({ connected: false })
  user.openId = 'ou_me'
  user.verified = false
  expect(await check()).toMatchObject({ connected: false })
  user.verified = true
  user.scope = ''
  expect(await check()).toMatchObject({ connected: false })
  await account.login(vi.fn(), signal, 'documents')
  expect(requested[1]).toBe('docx:document:readonly search:docs:read')
})

it('initializes only missing profiles over stdin and refuses a conflicting application', async () => {
  vi.stubEnv('OAUTH_APP_ID', 'cli_app')
  vi.stubEnv('OAUTH_APP_SECRET', 'fixture-secret')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' },
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  let initialized = 0
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    expect(args.join(' ')).not.toContain('fixture-secret')
    if (args[1] === 'status') {
      if (initialized) child.reply({ stdout: '{"appId":"cli_wrong"}' })
      else child.reply({ exitCode: 3, stderr: '{"ok":false,"error":{"subtype":"not_configured"}}' })
    } else if (args[1] === 'init') {
      expect(args).toEqual(['config', 'init', '--name', 'ou_me', '--app-id', 'cli_app', '--app-secret-stdin'])
      expect(child.spec.stdio.stdin).toEqual({ data: 'fixture-secret' })
      initialized++
      child.reply({})
    } else child.reply({ stdout: '{"event":"authorization_complete","user_open_id":"ou_me","missing":[]}\n' })
  }
  await account.login(vi.fn(), signal)
  await expect(account.login(vi.fn(), signal)).rejects.toThrow('application mismatch')
  expect(initialized).toBe(1)
})

it.each([
  ['ou_me', 'contact:user:search', 'optional', false],
  ['ou_me', 'im:message.send_as_user', 'required', true],
  ['ou_other', 'contact:user:search', 'account', true],
  ['ou_me', 'im:chat:update', undefined, false],
] as const)('handles partial login for %s without %s', async (owner, scope, reason, revoke) => {
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' },
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  let revoked = false
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    if (args[1] === 'status') child.reply({ stdout: '{"appId":"cli_app"}' })
    else if (args[1] === 'logout') { revoked = true; child.reply({}) }
    else {
      expect(args[2]).toBe('--scope')
      expect(args[3]).toContain('im:message:readonly')
      expect(args[3]).toContain('im:message.p2p_msg:get_as_user')
      expect(args[3]).toContain('contact:user.employee_number:read')
      expect(args[3]).toContain('contact:user.department:readonly')
      expect(args[3]).not.toMatch(/chat:update|docx:|group_msg/)
      const event = { event: 'authorization_complete', user_open_id: owner, missing: [scope, 'untrusted'] }
      child.reply({ exitCode: 3, stdout: JSON.stringify(event) + '\n' })
    }
  }
  expect(await account.login(vi.fn(), signal)).toEqual(reason ? { reason, missing: reason === 'account' ? [] : [scope] } : undefined)
  expect(revoked).toBe(revoke)
})

it('resolves an approval chat only for the exact bot and owner pair', async () => {
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' },
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  const pair = { chatter_id1: 'ou_bot', chatter_id2: 'ou_me', chat_id: 'oc_direct' }
  subprocess.respond = (child) => {
    expect(child.spec.argv.slice(1, 6)).toEqual(['api', 'POST', '/open-apis/im/v1/chat_p2p/batch_query', '--as', 'bot'])
    expect(child.spec.argv.slice(-2)).toEqual(['--profile', 'ou_me'])
    child.reply({ stdout: JSON.stringify({ data: { p2p_chats: [pair] } }) })
  }
  expect(await account.approvalChat('ou_bot', signal)).toBe('oc_direct')
  expect(await account.approvalChat('ou_wrong', signal)).toBeUndefined()
  pair.chatter_id2 = 'ou_other'
  expect(await account.approvalChat('ou_bot', signal)).toBeUndefined()
})

it('reads staff number and custom department numbers from the signed-in profile', async () => {
  const ctx = new Context()
  const account = createLarkHandle(subprocess, ctx.logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' },
  })
  onTestFinished(async () => { await account.dispose(); await ctx.fiber.dispose() })
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    expect(args.slice(-2)).toEqual(['--profile', 'ou_me'])
    if (args[2]?.includes('/users/')) {
      child.reply({ stdout: JSON.stringify({ ok: true, data: { user: { employee_no: 'E10001', department_ids: ['D100'] } } }) })
      return
    }
    child.reply({ stdout: JSON.stringify({ ok: true, data: { department: { name: '示例部门', department_id: 'D100' } } }) })
  }
  expect(await account.directory(signal)).toEqual({ employeeNo: 'E10001', departmentName: '示例部门', departmentId: 'D100' })
})

it('passes a web grant to managed messages and contact search without falling back after revocation', async () => {
  const web = { token: async (): Promise<string | undefined> => 'fixture-secret', login: vi.fn(), logout: vi.fn() }
  const client = createLarkHandle(subprocess, new Context().logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { appId: 'cli_app', owner: 'ou_owner' }, web: () => web,
  })
  onTestFinished(() => client.dispose())
  subprocess.respond = (child) => {
    expect(child.spec.argv).not.toContain('fixture-secret')
    if (['im', 'contact', 'api'].includes(child.spec.argv[1]!)) {
      expect(child.spec.argv).not.toContain('--profile')
      expect(child.spec.env?.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBe('fixture-secret')
    } else expect(child.spec.env).toBeUndefined()
    child.reply({ stdout: JSON.stringify({ messages: [] }) })
  }
  expect(await client.provider.authStatus(signal, 'identity')).toMatchObject({ connected: true, replies: true })
  expect(await client.provider.history('oc_a', 1, signal)).toEqual([])
  subprocess.respond = (child) => {
    expect(child.spec.argv).not.toContain('--profile')
    expect(child.spec.argv).not.toContain('fixture-secret')
    expect(child.spec.env?.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBe('fixture-secret')
    child.reply({ stdout: JSON.stringify({ data: { users: [{ open_id: 'ou_a', localized_name: '甲' }] } }) })
  }
  expect(await client.contacts('甲', signal)).toEqual([{ openId: 'ou_a', name: '甲' }])
  await client.logout(signal)
  expect(web.logout).toHaveBeenCalledOnce()
  web.token = async () => undefined
  await expect(client.contacts('甲', signal)).rejects.toThrow('authorization unavailable')
  web.token = async () => { throw new Error('expired') }
  expect(await client.provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
})

it('offers a Feishu device link for reply login when a web grant is mounted', async () => {
  const web = { token: async (): Promise<string | undefined> => undefined, login: vi.fn(), logout: vi.fn() }
  const client = createLarkHandle(subprocess, new Context().logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { appId: 'cli_app', owner: 'ou_owner' }, web: () => web,
  })
  onTestFinished(() => client.dispose())
  const offers: string[] = []
  const user = { available: true, status: 'ready', verified: true, openId: 'ou_owner', scope: '' }
  const link = 'https://accounts.feishu.cn/device'
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    expect(args.slice(-2)).toEqual(['--profile', 'ou_owner'])
    if (args[1] === 'login') {
      child.reply({ stdout: [
        JSON.stringify({ event: 'device_authorization', verification_uri_complete: link }),
        JSON.stringify({ event: 'authorization_complete', user_open_id: 'ou_owner', missing: [] }),
      ].join('\n') + '\n' })
    } else child.reply({ stdout: JSON.stringify({ appId: 'cli_app', identities: { user } }) })
  }
  await client.login((url) => { offers.push(url) }, signal)
  expect(offers).toEqual([link])
  expect(web.login).not.toHaveBeenCalled()
  user.scope = 'search:message im:message:readonly im:message.p2p_msg:get_as_user im:message.send_as_user im:message.reactions:read'
  expect(await client.provider.authStatus(signal)).toMatchObject({ connected: true, replies: true })
})

it('does not advance a poll over incomplete private message results', async () => {
  subprocess.respond = (child) => {
    child.reply({ stdout: '{"data":{"messages":[],"has_more":true}}' })
  }
  await expect(provider.searchInbound({ since: '2026-01-01', pageSize: 50, maxPages: 10, senderIds: [] }, signal))
    .rejects.toThrow('Incomplete Feishu search window')
})

it('uses the mounted bot for approval and rejects a chat for another owner', async () => {
  const pair = { chatter_id1: 'ou_bot', chatter_id2: 'ou_me', chat_id: 'oc_direct' }
  const queryApproval = vi.fn(async () => ({ data: { p2p_chats: [pair] } }))
  const account = createLarkHandle(subprocess, new Context().logger, {
    binDir: undefined, commandTimeoutMs: 5000, personal: { owner: 'ou_me', appId: 'cli_app' }, queryApproval,
  })
  onTestFinished(() => account.dispose())
  expect(await account.approvalChat('ou_bot', signal)).toBe('oc_direct')
  expect(queryApproval).toHaveBeenCalledWith('ou_bot', signal)
  pair.chatter_id2 = 'ou_other'
  expect(await account.approvalChat('ou_bot', signal)).toBeUndefined()
})

it('drains capped search batches with the same filters and deduplicates overlapping results', async () => {
  const item = (message_id: string) => ({ message_id, chat_id: 'oc_a', sender: { id: 'ou_a' } })
  const requests: string[][] = []
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    requests.push(args)
    child.reply({ stdout: JSON.stringify(requests.length === 1
      ? { data: { messages: [item('new'), item('middle')], has_more: true, page_token: 'next' } }
      : { messages: [item('middle'), item('old')], has_more: false }) })
  }
  const rows = await provider.searchInbound({ since: '2026-01-01', pageSize: 1, maxPages: 2, senderIds: ['ou_a'], chatId: 'oc_a' }, signal)
  expect(rows.map(row => row.messageId)).toEqual(['new', 'middle', 'old'])
  expect(requests).toHaveLength(2)
  expect(requests[0]).toEqual(expect.arrayContaining(['--sender', 'ou_a', '--chat-id', 'oc_a', '--start', '2026-01-01']))
  expect(requests[1]).toEqual([...requests[0]!, '--page-token', 'next'])
})

it('stops a repeated continuation without exposing partial results or the cursor', async () => {
  let runs = 0
  subprocess.respond = (child) => {
    runs++
    child.reply({ stdout: '{"messages":[],"page_token":"private","has_more":true}' })
  }
  await expect(provider.searchInbound({ since: '2026-01-01', pageSize: 50, maxPages: 10, senderIds: [] }, signal))
    .rejects.toThrow(/^Incomplete Feishu search window$/u)
  expect(runs).toBe(2)
})

it('reads formatted text posts while keeping media and resource identifiers out of history text', async () => {
  const messages = [
    ['post', '方便提供版本号吗？'], ['post', '请看这里 ![Image](img_private)'], ['file', 'file_private'],
    ['image', 'img_private'], ['audio', '<audio key="file_private"/>'], ['media', 'file_private'],
  ].map(([msg_type, content], index) => ({ message_id: String(index), msg_type, content, sender: { id: 'ou_a' } }))
  subprocess.respond = (child) => {
    expect(child.spec.argv).toContain('/open-apis/im/v1/messages')
    expect(child.spec.argv).not.toContain('--download-resources')
    child.reply({ stdout: JSON.stringify({ messages }) })
  }
  const history = await provider.history('oc_a', messages.length, signal)
  expect(history.map(row => row.attachment)).toEqual([undefined, 'mixed', 'file', 'image', 'audio', 'video'])
  expect(history.map(row => row.text)).toEqual(['方便提供版本号吗？', '', '', '', '', ''])
  expect(provider.leaksPlatformId('img_private')).toBe(true)
  expect(provider.leaksPlatformId('file_private')).toBe(true)
  expect(provider.leaksPlatformId('profile_name')).toBe(false)
})

it('keeps a numeric error code verbatim when the CLI has already extracted the text', async () => {
  subprocess.respond = (child) => {
    child.reply({ stdout: JSON.stringify({ messages: [
      { message_id: 'om_1', sender: { id: 'ou_a' }, msg_type: 'text', content: '500' },
    ] }) })
  }
  expect(await provider.history('oc_a', 1, signal)).toMatchObject([{ text: '500' }])
})

it('loads private message details when search returns only IDs', async () => {
  const requests: string[][] = []
  subprocess.respond = (child) => {
    const args = child.spec.argv.slice(1)
    requests.push(args)
    if (args[1] === '+messages-search') {
      child.reply({ stdout: JSON.stringify({ data: { message_ids: ['om_1'], has_more: false } }) })
      return
    }
    expect(args).toContain('/open-apis/im/v1/messages/mget')
    child.reply({ stdout: JSON.stringify({ code: 0, data: { items: [{
      message_id: 'om_1', chat_id: 'oc_a', msg_type: 'text', create_time: '1710000000000',
      sender: { id: 'ou_a', sender_type: 'user' }, body: { content: JSON.stringify({ text: '确认时间' }) },
    }] } }) })
  }
  expect(await provider.searchInbound({ since: '2026-01-01', pageSize: 50, maxPages: 1, senderIds: [] }, signal))
    .toMatchObject([{ messageId: 'om_1', chatId: 'oc_a', text: '确认时间', senderId: 'ou_a' }])
  expect(requests).toHaveLength(2)
})

it('reads OpenAPI history items for the requested chat', async () => {
  subprocess.respond = (child) => {
    expect(child.spec.argv).toContain('/open-apis/im/v1/messages')
    child.reply({ stdout: JSON.stringify({ code: 0, data: { items: [{
      message_id: 'om_1', chat_id: 'oc_a', msg_type: 'text',
      sender: { id: 'ou_a', sender_type: 'user' }, body: { content: JSON.stringify({ text: '确认时间' }) },
    }] } }) })
  }
  expect(await provider.history('oc_a', 1, signal)).toMatchObject([{ text: '确认时间', senderId: 'ou_a' }])
})

it('rejects malformed search batches instead of advancing beyond an unidentified conversation', async () => {
  subprocess.respond = (child) => {
    child.reply({ stdout: '{"messages":[{"chat_id":"","message_id":"om_a","sender":{"id":"ou_a"}}]}' })
  }
  await expect(provider.searchInbound({ since: '2026-01-01', pageSize: 50, maxPages: 10, senderIds: [] }, signal))
    .rejects.toThrow('Invalid Feishu search result')
})
