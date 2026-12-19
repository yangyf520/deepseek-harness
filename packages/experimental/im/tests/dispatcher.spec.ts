/**
 * The default dispatcher (`config.defaultDispatch`): the innermost `im/message` listener that hands every addressed,
 * otherwise unhandled message to one shared hosted session, with a chat header and per-chat bindings.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Script } from 'node:vm'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Satori, h } from '@deepseek-ai/cordis-plugin-im-core'
import type { InboundMessage } from '@deepseek-ai/cordis-plugin-im-core'
import { createTextMode, FakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/src/testing.ts'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ImChatKey, ImMessageKey, ImSourceId, type ImConfig, type ImMessageEvent, type ImOutcome } from '../src/api.ts'
import { Config, DEFAULT_DISPATCHER_PROMPT } from '../src/config.ts'
import { PersonalDispatch, chatHeader, DISPATCHER_KEY, DISPATCHER_OWNER, ImDispatcher } from '../src/dispatcher.ts'
import { ImError } from '../src/error.ts'
import { ImService } from '../src/index.ts'
import { boot, cleanRoots, COMPOSITION, insertions, type SessionsHarness } from './support/sessions-harness.ts'

const GROUP = ImChatKey('fake:bot', 'chat')
const DIRECT = ImChatKey('fake:bot', 'dm')
const SOURCES: ImConfig['sources'] = [
  { id: 'team', bot: 'fake:bot', chats: ['chat'], writable: true, store: 'all' },
  { id: 'readers', bot: 'fake:bot', writable: false, store: 'all' },
]
const DISPATCHER = {
  agentPreset: COMPOSITION.agentPreset, provider: COMPOSITION.provider, model: COMPOSITION.model, cwd: COMPOSITION.cwd,
}

interface Harness {
  base: SessionsHarness
  service: ImService
  bot: FakeAdapter
}

const booted: Harness[] = []

/** Boot the real IM service over the sessions harness, optionally with a dispatcher. */
async function mount(
  dispatcher?: Record<string, unknown>, personalDispatch?: ImConfig['personalDispatch'], pool?: SessionsHarness['pool'],
): Promise<Harness> {
  const sources = personalDispatch ? personalDispatch.map(route => directSource(route.source)) : SOURCES
  const base = await boot({ ...pool && { pool }, withoutStart: true, config: { sources, retryIntervalMs: 60_000 } })
  const ctx = base.ctx
  await ctx.plugin(Satori)
  await ctx.plugin(FakeAdapter, { modes: { text: createTextMode() }, selfId: 'bot-user' })
  ctx.provide('attachments', { saveImages: async () => [] } as never)
  await ctx.plugin(ImService, Config({
    sources, ...personalDispatch && { personalDispatch }, retryIntervalMs: 60_000,
    ...dispatcher === undefined ? {} : { defaultDispatch: dispatcher },
  }))
  const bot = ctx.bots.find(candidate => candidate instanceof FakeAdapter) as FakeAdapter
  const harness: Harness = { base, service: ctx.im, bot }
  booted.push(harness)
  return harness
}

function inbound(id: string, patch: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id,
    chat: { id: 'chat', type: 'group' },
    sender: { id: 'user-1', name: 'User' },
    content: h('message', h.text(`hello ${id}`)),
    mentions: { self: true, all: false, users: [] },
    time: 1000,
    referrer: undefined,
    raw: null,
    ...patch,
  }
}

function deliver(bot: FakeAdapter, message: InboundMessage): Promise<void> {
  return bot.receive(bot.session({ type: 'message', id: message.id, timestamp: message.time, message }))
}

/** The outcome the store recorded for one message, once dispatch settled. */
async function outcomeOf(service: ImService, id: string): Promise<ImOutcome | undefined> {
  const key = ImMessageKey('fake:bot', id)
  await vi.waitFor(() => { expect(service.store.state(key)?.dispatch).toBe('done') }, { timeout: 5_000 })
  return service.store.state(key)?.outcome
}

afterEach(async () => {
  for (const harness of booted.splice(0)) await harness.base.ctx.fiber.dispose().catch(() => {})
})

afterAll(cleanRoots)

describe('default dispatcher configuration', () => {
  it('is absent by default and fills its defaults when configured', () => {
    expect(Config({}).defaultDispatch).toBeUndefined()
    expect(Config({ defaultDispatch: DISPATCHER }).defaultDispatch).toEqual({
      ...DISPATCHER, output: 'none', delivery: 'steer',
      prompt: { name: 'im:dispatcher', order: 81, text: DEFAULT_DISPATCHER_PROMPT },
    })
  })

  it('refuses a dispatcher without a composition field or with a relative cwd', () => {
    expect(() => Config({ defaultDispatch: { agentPreset: 'im' } })).toThrow()
    const config = Config({ defaultDispatch: { ...DISPATCHER, cwd: 'relative/dir' } }).defaultDispatch!
    expect(() => new ImDispatcher(config, { ensure: vi.fn(), get: vi.fn(), of: vi.fn(), deliveredTo: vi.fn() })).toThrow(ImError)
  })
})

describe('default dispatcher', () => {
  it('ignores an unhandled message when no dispatcher is configured', async () => {
    const { service, bot } = await mount()
    expect(service.dispatcher).toBeUndefined()
    await deliver(bot, inbound('m1'))
    expect(await outcomeOf(service, 'm1')).toEqual({ kind: 'ignored' })
    expect(service.sessions.list()).toEqual([])
  })

  it('hands addressed messages of every chat to one session that accumulates its bindings', async () => {
    const { base, service, bot } = await mount({ ...DISPATCHER, output: 'probe', restrict: { allow: ['im_send'] } })
    await deliver(bot, inbound('m1'))
    const first = await outcomeOf(service, 'm1')
    const record = service.sessions.get(DISPATCHER_KEY)!
    expect(record.owner).toBe(DISPATCHER_OWNER)
    expect(record.output).toBe('probe')
    expect(record.composition).toEqual({ ...COMPOSITION, restrict: { allow: ['im_send'], deny: [] } })
    expect(first).toEqual({ kind: 'handled', by: DISPATCHER_OWNER, sessions: [record.sessionId] })
    expect(record.bindings).toEqual([{ chat: GROUP, writable: true, home: true }])

    // A direct chat always addresses the bot; its read-only source keeps the new binding read-only.
    await deliver(bot, inbound('m2', { chat: { id: 'dm', type: 'direct' }, mentions: { self: false, all: false, users: [] } }))
    expect(await outcomeOf(service, 'm2')).toEqual({ kind: 'handled', by: DISPATCHER_OWNER, sessions: [record.sessionId] })
    expect(service.sessions.get(DISPATCHER_KEY)?.bindings).toEqual([
      { chat: GROUP, writable: true, home: true },
      { chat: DIRECT, writable: false },
    ])
    expect(service.sessions.list({ owner: DISPATCHER_OWNER })).toHaveLength(1)

    // A chat it already serves keeps its one binding.
    await deliver(bot, inbound('m3'))
    await outcomeOf(service, 'm3')
    expect(service.sessions.get(DISPATCHER_KEY)?.bindings).toHaveLength(2)

    // Each delivered message carries the header naming its chat.
    await vi.waitFor(async () => { expect(await insertions(base, record.sessionId)).toHaveLength(3) })
    const texts = (await insertions(base, record.sessionId))
      .map(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join(''))
    const group = service.chat(GROUP)!
    expect(texts[0]?.startsWith(`${chatHeader(group)}\n<im-message`)).toBe(true)
    expect(texts[1]?.startsWith('<im-chat key="fake:bot|dm" source="readers" type="direct" />\n')).toBe(true)
  })

  it('leaves own, unaddressed and already handled messages alone', async () => {
    const { base, service, bot } = await mount(DISPATCHER)
    await deliver(bot, inbound('m1', { mentions: { self: false, all: false, users: [] } }))
    expect(await outcomeOf(service, 'm1')).toEqual({ kind: 'ignored' })

    base.ctx.on('im/message', async (event: ImMessageEvent, next): Promise<ImOutcome> =>
      (event.message.text.includes('claimed') ? { kind: 'handled', by: 'spec' } : next()))
    await deliver(bot, inbound('m2', { content: h('message', h.text('claimed')) }))
    expect(await outcomeOf(service, 'm2')).toEqual({ kind: 'handled', by: 'spec' })
    expect(service.sessions.get(DISPATCHER_KEY)).toBeUndefined()

    // The intake never stores the bot's own platform echo, so an own message only reaches the listener directly.
    const own = service.store.get(ImMessageKey('fake:bot', 'm1'))!
    const self = { message: { ...own, addressed: true, sender: { ...own.sender, self: true } } } as ImMessageEvent
    expect(await service.dispatcher!.handle(self)).toEqual({ kind: 'ignored' })
  })

  it('renders its prompt section for the dispatcher session only', async () => {
    const { base, service, bot } = await mount({ ...DISPATCHER, prompt: { text: 'dispatcher guidance' } })
    await deliver(bot, inbound('m1'))
    await outcomeOf(service, 'm1')
    const dispatcher = await service.sessions.agent(DISPATCHER_KEY)
    const other = await service.sessions.ensure({
      key: `conversation:${GROUP}`, owner: 'conversation', composition: COMPOSITION,
      bindings: [{ chat: GROUP, writable: true, home: true }],
    })
    const conversation = await service.sessions.agent(other.sessionId)
    const prompt = async (agent: typeof dispatcher) => renderPrompt(await base.ctx.systemPrompt.assemble({ agent }))
    expect(await prompt(dispatcher)).toContain('dispatcher guidance')
    expect(await prompt(conversation)).not.toContain('dispatcher guidance')
    expect(service.dispatcher!.guidance(undefined)).toBe('')
  })

  it('keeps a message pending while its session key belongs to another owner', async () => {
    const { service, bot } = await mount(DISPATCHER)
    await service.sessions.ensure({ key: DISPATCHER_KEY, owner: 'squatter', composition: COMPOSITION, bindings: [] })
    await deliver(bot, inbound('m1'))
    await service.intake.idle()
    expect(service.store.state(ImMessageKey('fake:bot', 'm1'))?.dispatch).toBe('pending')

    // A failed binding update does not block the next one: each call reports the conflict again.
    const own = service.store.get(ImMessageKey('fake:bot', 'm1'))!
    const event = { message: own, source: SOURCES[0]! } as ImMessageEvent
    await expect(service.dispatcher!.handle(event)).rejects.toThrow(ImError)
    await expect(service.dispatcher!.handle(event)).rejects.toThrow(/belongs to squatter/)
  })

  it('does not re-deliver an already admitted message into a newer generation after reset', async () => {
    const { service, bot } = await mount(DISPATCHER)
    expect(service.sessions.deliveredTo('unhosted', 'm-none')).toBeUndefined()

    await deliver(bot, inbound('m1'))
    await outcomeOf(service, 'm1')
    const gen0 = service.sessions.get(DISPATCHER_KEY)!.sessionId

    await service.sessions.reset(DISPATCHER_KEY, 'clear')
    const gen1 = service.sessions.get(DISPATCHER_KEY)!.sessionId
    expect(gen1).not.toBe(gen0)

    const stored = service.store.get(ImMessageKey('fake:bot', 'm1'))!
    const deliverSpy = vi.fn().mockResolvedValue(undefined)
    const retry = await service.dispatcher!.handle({
      message: stored, source: SOURCES[0]!, bot, reply: vi.fn(), send: vi.fn(), deliver: deliverSpy,
    })
    expect(retry).toEqual({ kind: 'handled', by: DISPATCHER_OWNER, sessions: [gen0] })
    expect(deliverSpy).not.toHaveBeenCalled()
  })
})

describe('chatHeader', () => {
  it('escapes the attributes it names', () => {
    const chat = { key: ImChatKey('fake:bot', 'a"b'), bot: 'fake:bot', ref: { id: 'a"b', type: 'group' as const }, source: ImSourceId('<s>') }
    expect(chatHeader(chat)).toBe('<im-chat key="fake:bot|a&quot;b" source="&lt;s&gt;" type="group" />')
  })
})

const directSource = (id: string) => ({
  id, bot: 'fake:bot', users: ['user-' + id], chats: ['dm-' + id], directOnly: true, writable: true, store: 'addressed' as const,
})
const personalSources = ['a', 'b'].map(directSource)
const routes = personalSources.map(({ id }) => ({ ...DISPATCHER, source: id, restrict: { allow: ['im_reply'] } }))

function scriptCalls(base: SessionsHarness, names: string[], argumentsFor: (name: string) => object) {
  let step = 0
  vi.spyOn(base.model, 'stream').mockImplementation(async function* (options) {
    base.model.requests.push(options)
    const name = names[step++]
    if (name) {
      const id = ToolCallId(`call-${step}`)
      const args = JSON.stringify(argumentsFor(name))
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
}

describe('personal dispatch', () => {
  it('isolates twelve simultaneous direct requests across employees', async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => ({ ...routes[0]!, source: `staff-${i}` }))
    const { base, bot, service } = await mount(undefined, tasks)
    const release = base.model.gate()
    try {
      await Promise.all(tasks.map(({ source }) => deliver(bot, inbound(`task-${source}!`, {
        chat: { id: 'dm-' + source, type: 'direct' }, sender: { id: 'user-' + source },
      }))))
      await vi.waitFor(() => { expect(base.model.requests).toHaveLength(tasks.length) }, { timeout: 5000 })
      const records = service.sessions.list({ owner: DISPATCHER_OWNER })
      expect(new Set(records.map(item => item.sessionId)).size).toBe(tasks.length)
      for (const record of records) {
        const messages = JSON.stringify(await insertions(base, record.sessionId))
        const source = record.bindings[0]!.chat.split('dm-')[1]!
        expect(messages.match(/task-staff-\d+!/gu)).toEqual([`task-${source}!`])
      }
    } finally {
      release()
    }
  }, 10000)

  it.each(['ready', 'removed', 'restart'])('gates approved operations through review (%s)', async (mode) => {
    const allow = ['create_account', 'inspect_account', 'audit_account', 'im_reply']
    const verification = { mutations: ['create_account'], acceptance: 'inspect_account', review: 'audit_account', maxAttempts: 2 }
    const { base, service, bot } = await mount(undefined, [{ ...routes[0]!, restrict: { allow }, verification }])
    await base.ctx.plugin(ApprovalService)
    const executed: string[] = []
    const register = (harness: SessionsHarness) => allow.slice(0, 3).map(name => harness.ctx.tools.register({
      name, description: name, parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { passed: { type: 'boolean' }, approved: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => {
        executed.push(name)
        return { passed: name === 'inspect_account', approved: name === 'audit_account' }
      },
    }))
    const remove = register(base)
    const send = vi.spyOn(service, 'send')
    scriptCalls(base, mode === 'ready' ? allow : allow.slice(0, 1),
      name => name === 'im_reply' ? { message: '1', text: '测试账号已复核' } : {})
    await deliver(bot, inbound('run', { chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-a' } }))
    await vi.waitFor(() => { expect(send).toHaveBeenCalled() })
    const [key, , options] = send.mock.calls[0]!
    expect(key).toBe(ImChatKey('fake:bot', 'dm-a'))
    expect(options?.operationId).toMatch(/^personal-approval:/)
    const data = options!.operationId!.split(':')[1]!
    expect(executed).toEqual([])
    if (mode === 'removed') remove[2]!()
    base.ctx.emit('im/button', { id: 'allow:' + data, data, user: { id: 'user-a' }, chat: service.chat(key) } as never)
    if (mode === 'removed') {
      await vi.waitFor(() => { expect(JSON.stringify(base.model.requests[1])).toContain('已阻止变更') })
      expect(executed).toEqual([])
      return
    }
    if (mode === 'restart') {
      await vi.waitFor(() => { expect(base.model.requests).toHaveLength(2) })
      expect(executed).toEqual(['create_account'])
      await base.ctx.fiber.dispose()
      const resumed = await mount(undefined, [{ ...routes[0]!, model: 'changed', restrict: { allow }, verification }], base.pool)
      register(resumed.base)
      await deliver(resumed.bot, inbound('resume', { chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-a' } }))
      await vi.waitFor(() => { expect(resumed.base.model.requests).toHaveLength(1) })
      const record = resumed.service.sessions.list({ owner: DISPATCHER_OWNER }).find(item => item.composition.model === 'changed')!
      const agent = await resumed.service.sessions.agent(record.key)
      const blocked = await executeToolFixture(resumed.base.ctx, {
        agent, name: 'create_account', callId: ToolCallId('retry'), arguments: {}, signal: new AbortController().signal,
      })
      expect(JSON.stringify(blocked.content)).toContain('先前变更结果待核实')
      expect(executed).toEqual(['create_account'])
      return
    }
    await vi.waitFor(() => { expect(executed).toEqual(allow.slice(0, 3)) })
    await vi.waitFor(() => { expect(bot.sentPayloads().map(item => bot.payloadText(item)).join('')).toContain('测试账号已复核') })
    expect(JSON.stringify(base.model.requests[3])).toContain('approved')
  })

  it.each(['repair', 'feature'])('reads a temporary module, approves the edit, tests and reviews it (%s)', async (task) => {
    const allow = ['read', 'edit', 'test_module', 'review_diff', 'im_reply']
    const verification = { mutations: ['edit'], acceptance: 'test_module', review: 'review_diff', maxAttempts: 2 }
    const { base, service, bot } = await mount(undefined, [{ ...routes[0]!, restrict: { allow }, verification }])
    const { ctx, root } = base
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
    await ctx.plugin(ToolFs, { read: true, edit: true, write: false, readImage: false, applyPatch: false })
    await ctx.plugin(ApprovalService)
    const file = join(root, 'total.js')
    const feature = task === 'feature'
    const original = feature ? '(price, count) => price * count' : '(price, count) => price + count'
    const fixed = feature ? '(price, count, discount = 0) => price * count - discount' : '(price, count) => price * count'
    const question = feature ? '总价新增可选优惠金额，未传时保持原价。' : '修复商品总价计算，并验证零数量。'
    const summary = feature ? '已支持可选优惠金额并验证原价。' : '已修复并通过两个用例'
    await writeFile(file, original)
    const outcomes: boolean[] = []
    for (const name of ['test_module', 'review_diff']) {
      ctx.tools.register({
        name, description: name, parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: { passed: { type: 'boolean' }, approved: { type: 'boolean' } } },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async () => {
          const source = await readFile(file, 'utf8')
          const approved = source === fixed
          const example = feature ? '(7, 3, 5) === 16' : '(7, 0) === 0'
          const passed = approved && new Script(`(${source})(7, 3) === 21 && (${source})${example}`).runInNewContext() === true
          outcomes.push(name === 'test_module' ? passed : approved)
          return { passed, approved }
        },
      })
    }
    const send = vi.spyOn(service, 'send')
    scriptCalls(base, allow, (name) => {
      if (name === 'read') return { file_path: file }
      if (name === 'edit') return { file_path: file, old_string: original, new_string: fixed }
      if (name === 'im_reply') return { message: '1', text: summary }
      return {}
    })
    await deliver(bot, inbound('fix', {
      chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-a' }, content: h('message', h.text(question)),
    }))
    await vi.waitFor(() => { expect(send).toHaveBeenCalled() }, { timeout: 3000 })
    expect(JSON.stringify(base.model.requests[1])).toContain(original)
    expect(await readFile(file, 'utf8')).toBe(original)
    const [key, , options] = send.mock.calls[0]!
    expect(options?.operationId).toMatch(/^personal-approval:/)
    const data = options!.operationId!.split(':')[1]!
    ctx.emit('im/button', { id: 'allow:' + data, data, user: { id: 'user-a' }, chat: service.chat(key) } as never)
    await vi.waitFor(() => { expect(outcomes).toEqual([true, true]) }, { timeout: 3000 })
    expect(await readFile(file, 'utf8')).toBe(fixed)
    await vi.waitFor(() => { expect(bot.sentPayloads().map(item => bot.payloadText(item)).join('')).toContain(summary) })
  })

  it('binds saved browser addresses to one employee and keeps actions out of a read-only session', async () => {
    const browser = { origins: ['https://oa.example'], executablePath: '/bin/chrome' }
    const restrict = { allow: ['im_reply', 'personal_open', 'personal_page'] }
    const { base, service, bot } = await mount(undefined, routes.map(route => ({ ...route, restrict, browser })))
    const post = async (user: string, id: string, text: string) => {
      await deliver(bot, inbound(id, {
        chat: { id: 'dm-' + user, type: 'direct' }, sender: { id: 'user-' + user }, content: h('message', h.text(text)),
      }))
      await outcomeOf(service, id)
    }
    await post('a', 'password', '登录管理员，密码：demo-only')
    await post('a', 'multiline', 'https://oa.example/\nadmin\nDemo!234567')
    expect(base.model.requests).toHaveLength(0)
    expect(service.sessions.list({ owner: DISPATCHER_OWNER })).toHaveLength(0)
    await post('a', 'remember', '记住地址 OA https://oa.example/login')
    await post('a', 'visit', '打开 OA')
    await post('b', 'other', '打开 OA')
    await vi.waitFor(() => { expect(base.model.requests).toHaveLength(2) })
    for (const req of base.model.requests) expect(req.tools?.map(tool => tool.name).sort()).toEqual(restrict.allow)
    const records = service.sessions.list({ owner: DISPATCHER_OWNER })
    for (const record of records) {
      const agent = await service.sessions.agent(record.key)
      const prompt = renderPrompt(await base.ctx.systemPrompt.assemble({ agent }))
      expect(prompt.includes('（OA）')).toBe(record.bindings[0]?.chat.endsWith('dm-a'))
    }
    await post('a', 'forget', '忘记地址 OA')
    expect(service.sessions.list({ owner: DISPATCHER_OWNER }).every(item => !item.meta?.bookmarks)).toBe(true)
  })

  it('remembers only an explicit style in the owner session and clears it on request', async () => {
    const { base, service, bot } = await mount(undefined, routes)
    const post = async (id: string, text: string) => {
      await deliver(bot, inbound(id, {
        chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-a' }, content: h('message', h.text(text)),
      }))
      await outcomeOf(service, id)
    }
    await post('style', '回复风格：详细')
    expect(base.model.requests).toHaveLength(0)
    await post('question', '查询')
    await vi.waitFor(() => { expect(JSON.stringify(base.model.requests)).toContain('用户偏好详细回复') })
    await post('clear', '回复风格：默认')
    expect(service.sessions.list({ owner: DISPATCHER_OWNER })[0]?.meta).toBeUndefined()
  })

  it('rejects missing role grants and unverified operations', () => {
    const sessions = { ensure: vi.fn(), get: vi.fn(), of: vi.fn(), deliveredTo: vi.fn() }
    const task = { ...routes[0]!, role: 'ops', restrict: { allow: ['im_reply', 'write'] } }
    const create = (ops: string[]) => new PersonalDispatch(Config({
      sources: personalSources, personalRoles: { ops }, personalDispatch: [task],
    }), sessions)
    expect(() => create(['im_reply'])).toThrow('role')
    expect(() => create(task.restrict.allow)).toThrow('verification')
  })

  it('keeps task sessions and their writable chats separate and rejects revoked records', async () => {
    const { base, service, bot } = await mount(undefined, routes)
    for (const id of ['a', 'b']) {
      await deliver(bot, inbound('task-' + id, { chat: { id: 'dm-' + id, type: 'direct' }, sender: { id: 'user-' + id } }))
      expect(await outcomeOf(service, 'task-' + id)).toMatchObject({ kind: 'handled' })
    }
    await vi.waitFor(() => { expect(base.model.requests).toHaveLength(2) })
    for (const request of base.model.requests) expect(request.tools?.map(tool => tool.name)).toEqual(['im_reply'])
    const records = service.sessions.list({ owner: DISPATCHER_OWNER })
    expect(records).toHaveLength(2)
    expect(service.sessions.get(DISPATCHER_KEY)).toBeUndefined()
    const disabled = new PersonalDispatch(Config({}), service.sessions)
    for (const record of records) {
      expect(record.bindings).toHaveLength(1)
      const id = record.bindings[0]!.chat.slice(-1)
      const messages = await insertions(base, record.sessionId)
      expect(JSON.stringify(messages)).toContain('hello task-' + id)
      expect(JSON.stringify(messages)).not.toContain('hello task-' + (id === 'a' ? 'b' : 'a'))
      expect(record.composition.restrict?.allow).toEqual(['im_reply'])
      expect(() => disabled.check(record)).toThrow('no longer authorized')
      const agent = await service.sessions.agent(record.key)
      expect(base.ctx.tools.get('im_reply', agent)).toBeDefined()
      expect(base.ctx.tools.get('im_send', agent)).toBeUndefined()
      expect(renderPrompt(await base.ctx.systemPrompt.assemble({ agent }))).toContain('执行后核对实际结果')
      const remove = agent.ctx.tools.register(base.ctx.tools.get('im_send')!)
      const blocked = await executeToolFixture(base.ctx, {
        agent, name: 'im_send', callId: ToolCallId('blocked'), arguments: {}, signal: new AbortController().signal,
      })
      expect(blocked.isError).toBe(true)
      expect(JSON.stringify(blocked.content)).toContain('个人任务未获准使用此工具')
      await expect(service.sessions.agent(record.key)).rejects.toThrow('tool permissions')
      remove()
      expect(await service.sessions.agent(record.key)).toBe(agent)
    }
    await deliver(bot, inbound('wrong', { chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-b' } }))
    expect(service.store.get(ImMessageKey('fake:bot', 'wrong'))).toBeUndefined()
    await deliver(bot, inbound('bot', { chat: { id: 'dm-a', type: 'direct' }, sender: { id: 'user-a', isBot: true } }))
    expect(await outcomeOf(service, 'bot')).toEqual({ kind: 'ignored' })
  })

  it('refuses ambiguous identities, read-only sources and missing reply permission', () => {
    const sessions = { ensure: vi.fn(), get: vi.fn(), of: vi.fn(), deliveredTo: vi.fn() }
    const config = Config({ sources: personalSources, personalDispatch: routes })
    for (const patch of [{ users: [] }, { users: ['a', 'b'] }, { chats: [] }, { directOnly: false }, { bot: '*' }, { writable: false }]) {
      const sources = [{ ...personalSources[0]!, ...patch }]
      expect(() => new PersonalDispatch({ ...config, sources }, sessions)).toThrow(ImError)
    }
    expect(() => new PersonalDispatch({ ...config, personalDispatch: [routes[0]!, routes[0]!] }, sessions)).toThrow('multiple')
    const restricted = [{ ...routes[0]!, restrict: { allow: [] } }]
    expect(() => new PersonalDispatch({ ...config, personalDispatch: restricted }, sessions)).toThrow(ImError)
    const shared = Config({ sources: personalSources, personalDispatch: routes, defaultDispatch: DISPATCHER })
    expect(() => new PersonalDispatch(shared, sessions)).toThrow(ImError)
  })
})
