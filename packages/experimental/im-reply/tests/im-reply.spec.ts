/**
 * Key safety cases for private-message proxy answering: owner confirmation, one send per source, stale refusal,
 * incremental delivery, and owner-only commands.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { CliCommandExecutor } from '@deepseek-ai/dsh-cli-account'
import { createLarkHandle, type DmMessage, type DmProvider } from '@deepseek-ai/dsh-feishu'
import { AuthIdentity } from '@deepseek-ai/dsh-host-auth-gate'
import { apply as mountReply } from '../src/index.ts'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { manage } from '../src/settings.ts'
import { WriteQueue } from '@deepseek-ai/dsh-im'
import { Context } from '@deepseek-ai/cordis'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { ImMessageEvent, ImOutcome } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  Config, type Preferences, type ImReplyConfig, type ImReplyDomain, type ImReplyRuntime,
  type PauseEntry, type PendingEntry, type RateEntry, type SentEntry, type WhitelistEntry, type CursorEntry,
  allowsPeer, denied, draftDigest, proxyTools, publishedFor, handleImReplyMessage, recoverInterrupted,
  runImReplyCommand, runSendGate, runTick,
} from '../src/runtime.ts'
import { Config as KnowledgeConfig, knowledgeTools } from '../src/knowledge.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { startApprovalBridge } from '../src/approval.ts'
import { createPublishTool, privateKnowledgeTools, createImReplyTool, createResolveTool } from '../src/tools.ts'

const signal = new AbortController().signal

class MemoryTable<V> {
  private readonly rows = new Map<string, V>()
  get(key: string): V | undefined { return this.rows.get(key) }
  entries(): IterableIterator<[string, V]> { return this.rows.entries() }
  keys(): IterableIterator<string> { return this.rows.keys() }
  get size(): number { return this.rows.size }
  async put(key: string, value: V): Promise<void> { this.rows.set(key, value) }
  async update(key: string, transform: (value: V) => V): Promise<V> {
    const next = transform(this.rows.get(key)!)
    this.rows.set(key, next)
    return next
  }
  async delete(key: string): Promise<boolean> { return this.rows.delete(key) }
  async deleteMany(keys: readonly string[]): Promise<number> {
    let removed = 0
    for (const key of keys) if (this.rows.delete(key)) removed += 1
    return removed
  }
}

function dm(partial: Partial<DmMessage> & Pick<DmMessage, 'messageId' | 'senderId'>): DmMessage {
  return {
    chatId: 'oc_peer', senderType: 'user', senderName: '同事', text: '你好',
    createTimeMs: 1_700_000_000_000, sequence: 1, deleted: false, ...partial,
  }
}

const onlineBot = { id: 'lark:cli_x', platform: 'feishu', sid: 'feishu:ou_bot', status: 1 }

function harness(overrides: Partial<ImReplyConfig> = {}) {
  const tables = {
    settings: new MemoryTable<Preferences>(),
    whitelist: new MemoryTable<WhitelistEntry>(),
    paused: new MemoryTable<PauseEntry>(),
    rate: new MemoryTable<RateEntry>(),
    sent: new MemoryTable<SentEntry>(),
    cursor: new MemoryTable<CursorEntry>(),
    published: new MemoryTable<{ owner: string; ref: string; title: string; digest: string; revision: number }>(),
    evidence: new MemoryTable<string[]>(),
    pending: new MemoryTable<PendingEntry>(),
  }
  const inbound: DmMessage[] = []
  const sent: { peerId: string; text: string }[] = []
  const prompts: string[] = []
  const delivered: string[] = []
  const stopped: string[] = []
  const replies: string[] = []
  const sessions = new Map<string, { key: string; sessionId: string }>()
  const provider: DmProvider = {
    idHint: 'ou_…',
    formatSearchTime: ms => new Date(ms).toISOString(),
    async searchInbound(opts) {
      return inbound.filter(item =>
        (opts.senderIds.length === 0 || opts.senderIds.includes(item.senderId))
        && (opts.chatId === undefined || item.chatId === opts.chatId))
    },
    async history(chatId, limit) {
      return inbound.filter(item => item.chatId === chatId).sort((a, b) => b.sequence - a.sequence).slice(0, limit)
    },
    async sendAsUser(opts) {
      sent.push({ peerId: opts.peerId, text: opts.text })
      return { ok: true, messageId: `om_sent_${String(sent.length)}` }
    },
    async authStatus() { return { connected: true, openId: 'ou_owner' } },
    leaksPlatformId: text => /(?:ou|om|oc|cli)_[0-9a-zA-Z]/u.test(text),
  }
  const config = Config({
    enabled: true, ownerChatKey: 'lark:cli_x|oc_owner', cwd: '/tmp/im-reply',
    provider: 'deepseek', model: 'deepseek-chat', ...overrides,
  })
  const domain = { table(name: keyof typeof tables) { return tables[name] } } as unknown as ImReplyDomain
  const ctx = {
    logger: { warn() {}, info() {} },
    im: {
      status: () => ({ bots: [onlineBot], recent: [] }),
      intake: { admitDirect: async (bot: string, _owner: string, id: string) => bot + '|' + id },
      sessions: {
        deliveredTo(key: string, deliveryId: string) {
          const session = sessions.get(key)
          if (session === undefined) return undefined
          return delivered.includes(deliveryId) ? session.sessionId as SessionId : undefined
        },
        async ensure(spec: { key: string }) {
          const existing = sessions.get(spec.key)
          if (existing !== undefined) return existing
          const record = { key: spec.key, sessionId: `sess_${spec.key}` }
          sessions.set(spec.key, record)
          return record
        },
        get(key: string) { return sessions.get(key) },
        async reset(key: string) { sessions.delete(key) },
        async deliver(_sessionId: string, delivery: { id: string; content: { text: string }[] }) {
          delivered.push(delivery.id)
          prompts.push(delivery.content[0]!.text)
        },
        async stop(sessionId: string) { stopped.push(sessionId); return true },
        of(sessionId: string) {
          for (const record of sessions.values()) if (record.sessionId === sessionId) return record
          return undefined
        },
      },
      chat: () => ({ ref: { type: 'direct' } }),
      async send(chat: string) { replies.push(chat); return { status: 'confirmed' } },
    },
  } as unknown as Context
  const rt: ImReplyRuntime = {
    ctx, config, domain, provider, searchSpace: async () => [],
    readSection: async () => undefined, ownerOpenId: 'ou_owner', lastCardFailure: '',
    sends: new WriteQueue(), searchFailureNotified: false,
    cancelPeerApprovals() {},
  }
  return { rt, tables, inbound, sent, prompts, delivered, stopped, replies, sessions }
}

function approval(verdict: 'allowed-once' | 'rejected'): ApprovalService {
  return { async request() { return verdict } } as unknown as ApprovalService
}

function commandEvent(senderId: string, replies: string[], rawInput = 'status'): ImMessageEvent {
  return {
    message: {
      key: 'lark:cli_x|om_cmd', seq: 1,
      chat: { key: 'lark:cli_x|oc_owner', bot: 'lark:cli_x', ref: { id: 'oc_owner', type: 'direct' }, source: 'src' },
      sender: { id: senderId, self: false }, content: {}, text: `/im-reply ${rawInput}`, mentions: [],
      addressed: true, command: { name: 'im-reply', rawInput }, time: 1, via: 'platform',
    },
    source: {}, bot: {},
    async reply(content: unknown) {
      replies.push(typeof content === 'string' ? content : JSON.stringify(content))
      return { status: 'confirmed' }
    },
    async send(chat: string) { replies.push(chat); return { status: 'confirmed' } },
    async deliver() {},
  } as unknown as ImMessageEvent
}

describe('im-reply safety', () => {
  it('does not send when the owner rejects the confirmation card', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    await h.tables.pending.put('om_1', {
      peerOu: 'ou_alice', chatId: 'oc_peer', name: 'Alice', createTimeMs: 1_700_000_000_000, sequence: 1, sourceDigest: draftDigest('你好'),
    })
    h.sessions.set('im-reply:ou_alice', { key: 'im-reply:ou_alice', sessionId: 'sess_a' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    const result = await createImReplyTool(h.rt, approval('rejected')).execute(
      { source_message_id: 'om_1', draft_text: '收到' },
      { agent: { session: { id: 'sess_a' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toEqual({ status: 'pending_or_cancelled', reason: 'rejected' })
    expect(h.sent).toEqual([])
    expect(h.tables.pending.size).toBe(0)
  })

  it('sends the approved text once and returns the same receipt on retry', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    const req = {
      peerOu: 'ou_alice', name: 'Alice', chatId: 'oc_peer', draftText: '收到',
      sourceMessageId: 'om_1', sourceText: '你好',
    }
    await expect(runSendGate(h.rt, req, signal)).resolves.toEqual({ status: 'sent', messageId: 'om_sent_1' })
    await expect(runSendGate(h.rt, req, signal)).resolves.toEqual({ status: 'sent', messageId: 'om_sent_1' })
    expect(h.sent).toHaveLength(1)
  })

  it('refuses a draft after a newer peer message arrived', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(
      dm({ messageId: 'om_1', senderId: 'ou_alice', sequence: 1 }),
      dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2, text: '还在吗' }),
    )
    await expect(runSendGate(h.rt, {
      peerOu: 'ou_alice', name: 'Alice', chatId: 'oc_peer', draftText: '收到',
      sourceMessageId: 'om_1', sourceText: '你好',
    }, signal)).resolves.toEqual({ status: 'refused', reason: 'stale' })
    expect(h.sent).toEqual([])
  })

  it('serializes concurrent sends so the hourly ceiling cannot be exceeded', async () => {
    const h = harness({ rateLimitPerHour: 1 })
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    await h.tables.whitelist.put('ou_bob', { openId: 'ou_bob', name: 'Bob' })
    h.inbound.push(
      dm({ messageId: 'om_a', senderId: 'ou_alice', chatId: 'oc_a' }),
      dm({ messageId: 'om_b', senderId: 'ou_bob', chatId: 'oc_b' }),
    )
    await runTick(h.rt, signal)
    const results = await Promise.all([
      runSendGate(h.rt, {
        peerOu: 'ou_alice', name: 'Alice', chatId: 'oc_a', draftText: '收到',
        sourceMessageId: 'om_a', sourceText: '你好',
      }, signal),
      runSendGate(h.rt, {
        peerOu: 'ou_bob', name: 'Bob', chatId: 'oc_b', draftText: '收到',
        sourceMessageId: 'om_b', sourceText: '你好',
      }, signal),
    ])
    expect(results.filter(item => item.status === 'sent')).toHaveLength(1)
    expect(results.filter(item => item.status === 'refused' && item.reason === 'rate_hour')).toHaveLength(1)
    expect(h.sent).toHaveLength(1)
  })

  it('groups a burst under the latest source and suppresses overlapping discoveries', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(
      dm({ messageId: 'om_1', senderId: 'ou_alice', sequence: 1 }),
      dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2 }),
    )
    await runTick(h.rt, signal)
    await runTick(h.rt, signal)
    expect(h.delivered).toEqual(['om_2'])
    expect(h.tables.pending.size).toBe(1)
  })

  it('starts a clean session after renewed consent even with no outstanding draft', async () => {
    const h = harness()
    h.rt.preferences = { owner: 'ou_owner', chat: 'oc_owner', excluded: [], enabled: true, scope: 'selected', since: 10 }
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice', createTimeMs: 12, text: '旧内容' }))
    await runTick(h.rt, signal)
    await h.tables.pending.delete('om_1')
    const reset = vi.spyOn(h.rt.ctx.im.sessions, 'reset')
    h.rt.preferences.since = 15
    h.inbound.push(dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2, createTimeMs: 18, text: '新问题' }))
    await runTick(h.rt, signal)
    expect(reset).toHaveBeenCalledWith('im-reply:ou_alice', 'reply-context-refresh')
    expect(h.prompts[1]).not.toContain('旧内容')
    expect(h.prompts[1]).toContain('新问题')
  })

  it.each(['image', 'file', 'audio', 'video', 'mixed'] as const)('hands %s to the owner without forwarding content', async (attachment) => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice', attachment, text: '' }))
    await runTick(h.rt, signal)
    expect(h.replies).toEqual([h.rt.config.ownerChatKey])
    expect(h.delivered).toEqual([])
    expect(h.sent).toEqual([])
  })

  it('ends the current exchange when the owner replies', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    await h.tables.pending.put('om_1', {
      peerOu: 'ou_alice', chatId: 'oc_peer', name: 'Alice', createTimeMs: 1_700_000_000_000, sequence: 1, sourceDigest: draftDigest('你好'),
    })
    h.sessions.set('im-reply:ou_alice', { key: 'im-reply:ou_alice', sessionId: 'sess_a' })
    h.inbound.push(dm({ messageId: 'om_owner', senderId: 'ou_owner', sequence: 2, text: '我来回' }))
    await runTick(h.rt, signal)
    expect(h.tables.paused.size).toBe(0)
    expect(h.tables.pending.size).toBe(0)
    expect(h.stopped).toEqual(['sess_a'])
  })

  it('does not pause a peer when the latest deleted message belonged to the owner', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(
      dm({ messageId: 'om_peer', senderId: 'ou_alice', sequence: 1 }),
      dm({ messageId: 'om_owner_deleted', senderId: 'ou_owner', sequence: 2, deleted: true, text: '' }),
    )
    await runTick(h.rt, signal)
    expect(h.tables.paused.size).toBe(0)
    expect(h.delivered).toEqual([])
  })

  it('lets only the owner run /im-reply in the owner direct chat', async () => {
    const h = harness()
    const allowed = await handleImReplyMessage(
      h.rt, commandEvent('ou_owner', h.replies, 'on ou_alice Alice'), async () => ({ kind: 'ignored' }),
    )
    expect(allowed).toEqual({ kind: 'handled', by: 'im-reply' })
    expect(h.tables.whitelist.get('ou_alice')?.name).toBe('Alice')
    const denied = await handleImReplyMessage(
      h.rt, commandEvent('ou_alice', h.replies), async (): Promise<ImOutcome> => ({ kind: 'ignored' }),
    )
    expect(denied).toEqual({ kind: 'handled', by: 'im-reply' })
    expect(h.replies.at(-1)).toContain('只有主人可以')
  })

  it('refuses dm_reply from the owner-chat control session', async () => {
    const h = harness()
    await h.tables.pending.put('om_1', {
      peerOu: 'ou_alice', chatId: 'oc_peer', name: 'Alice', createTimeMs: 1, sequence: 1,
    })
    h.sessions.set('im-reply:control', { key: 'im-reply:control', sessionId: 'sess_c' })
    const result = await createImReplyTool(h.rt, approval('allowed-once')).execute(
      { source_message_id: 'om_1', draft_text: '收到' },
      { agent: { session: { id: 'sess_c' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toEqual({ status: 'refused', reason: 'unknown_source_message' })
  })

  it('stops drafting when a peer is removed from the whitelist', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.sessions.set('im-reply:ou_alice', { key: 'im-reply:ou_alice', sessionId: 'sess_a' })
    const result = await runImReplyCommand(h.rt, 'off ou_alice', signal)
    expect(result.kind).toBe('success')
    expect(h.tables.whitelist.get('ou_alice')).toBeUndefined()
    expect(h.stopped).toEqual(['sess_a'])
  })

  it.each([['', 'ignored'], ['请确认时间', 'notified']])('resolves without contacting the peer: %s', async (note, outcome) => {
    const h = harness({ denyKeywords: ['奖金'] })
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(
      dm({ messageId: 'om_1', senderId: 'ou_alice', text: '奖金' }),
      dm({ messageId: 'om_2', senderId: 'ou_alice', text: '时间？', sequence: 2 }),
    )
    await runTick(h.rt, signal)
    expect(h.prompts[0]).not.toContain('奖金')
    const result = await createResolveTool(h.rt).execute(
      { source_message_id: 'om_2', note },
      { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toBe(outcome)
    expect(h.replies).toEqual(note ? [h.rt.config.ownerChatKey] : [])
    expect(h.sent).toEqual([])
    expect(h.tables.pending.size).toBe(0)
    await runTick(h.rt, signal)
    expect(h.delivered).toEqual(['om_2'])
  })

  it('revokes the earlier source when a peer corrects their question', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    h.inbound.push(dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2 }))
    await runTick(h.rt, signal)
    expect([...h.tables.pending.keys()]).toEqual(['om_2'])
    expect(h.stopped).toEqual(['sess_im-reply:ou_alice'])
    h.sessions.set('im-reply:ou_bob', { key: 'im-reply:ou_bob', sessionId: 'sess_b' })
    const result = await createResolveTool(h.rt).execute(
      { source_message_id: 'om_2', note: '不能跨同事处理' },
      { agent: { session: { id: 'sess_b' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toBe('stale')
    expect(h.tables.pending.size).toBe(1)
  })

  it('checks the current identity after approval and refuses a switched account', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    h.rt.provider.authStatus = async () => ({ connected: true, openId: 'ou_other' })
    const result = await createImReplyTool(h.rt, approval('allowed-once')).execute(
      { source_message_id: 'om_1', draft_text: '收到' },
      { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toEqual({ status: 'refused', reason: 'identity_changed' })
    expect(h.sent).toEqual([])
  })

  it('inherits the owner model and sends once after a confirmed card and owner click', async () => {
    const h = harness()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('im', h.rt.ctx.im)
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'system', model: 'flash' }) } as never)
    const rt = { ...h.rt, ctx }
    delete rt.config.provider
    delete rt.config.model
    startApprovalBridge(rt)
    const ensure = vi.spyOn(ctx.im.sessions, 'ensure')
    const send = vi.spyOn(ctx.im, 'send')
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(rt, signal)
    expect(ensure.mock.calls[0]?.[0].composition).toMatchObject({ provider: 'system', model: 'flash' })
    const owner = approval('rejected')
    vi.spyOn(owner, 'request').mockImplementation(req =>
      ctx.waterfall('approval/request', req, async () => 'unavailable' as const))
    const tool = createImReplyTool(rt, owner)
    const exec = { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never
    const args = { source_message_id: 'om_1', draft_text: '先确认报错发生在哪一步。\n方便提供脱敏后的错误码吗？' }
    const result = tool.execute(args, exec)
    await vi.waitFor(() => { expect(send).toHaveBeenCalled() })
    const card = JSON.stringify(send.mock.calls[0]?.[1])
    expect(card).toContain('确认发送')
    expect(card).toContain('拒绝')
    const id = send.mock.calls[0]?.[2]?.operationId?.split(':').at(-1)
    expect(id).toBeTruthy()
    expect(h.sent).toEqual([])
    const click = () => {
      ctx.emit('im/button', {
        user: { id: 'ou_owner' }, chat: { key: rt.config.ownerChatKey, ref: { type: 'direct' } }, data: JSON.stringify({ id, decision: 'allow' }),
      } as never)
    }
    click()
    await expect(result).resolves.toEqual({ status: 'sent', messageId: 'om_sent_1' })
    click()
    await runTick(rt, signal)
    expect(h.tables.pending.size).toBe(0)
    expect(h.tables.sent.size).toBe(1)
    expect(h.sent).toEqual([{ peerId: 'ou_alice', text: args.draft_text }])
    expect(h.replies).toEqual([rt.config.ownerChatKey, rt.config.ownerChatKey])
  })

  it('keeps the original receipt bound to the exact approved draft', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    const tool = createImReplyTool(h.rt, approval('allowed-once'))
    const exec = { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never
    const args = { source_message_id: 'om_1', draft_text: ' 收到 ' }
    expect(await tool.execute(args, exec)).toEqual({ status: 'sent', messageId: 'om_sent_1' })
    expect(await tool.execute({ ...args, draft_text: '收到' }, exec)).toEqual({ status: 'refused', reason: 'already_sent' })
    expect(h.sent).toEqual([{ peerId: 'ou_alice', text: ' 收到 ' }])
  })

  it('does not resend after losing the channel response', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    let calls = 0
    h.rt.provider.sendAsUser = async () => { calls++; throw new Error('lost response') }
    const tool = createImReplyTool(h.rt, approval('allowed-once'))
    const exec = { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never
    const args = { source_message_id: 'om_1', draft_text: '收到' }
    expect(await tool.execute(args, exec)).toMatchObject({ status: 'refused', reason: 'send_failed: unknown_delivery' })
    await runTick(h.rt, signal)
    expect(await tool.execute(args, exec)).toMatchObject({ status: 'refused' })
    expect(calls).toBe(1)
    expect(h.replies).toEqual([h.rt.config.ownerChatKey])
  })

  it('passes file-like text as literal JSON and requires a channel receipt', async () => {
    const { ctx } = harness().rt
    const cli = createLarkHandle(ctx.subprocess, ctx.logger, { binDir: undefined, commandTimeoutMs: 1000 })
    const run = vi.spyOn(CliCommandExecutor.prototype, 'run')
    try {
      run.mockResolvedValue({ exitCode: 0, stdout: '{"ok":true}', stderr: '' })
      const request = { peerId: 'ou_alice', text: '@example.txt', idempotencyKey: 'id' }
      await expect(cli.provider.sendAsUser(request, signal)).resolves.toEqual({ ok: false, error: 'unknown_delivery' })
      expect(run.mock.calls[0]?.[0]).toContain(JSON.stringify({ text: request.text }))
      expect(run.mock.calls[0]?.[0]).not.toContain('--text')
    } finally {
      run.mockRestore()
      await cli.dispose()
    }
  })

  it('appends only new lines, including the owner’s actual reply, to the same session', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice', text: '第一轮' }))
    await runTick(h.rt, signal)
    await createResolveTool(h.rt).execute({ source_message_id: 'om_1' }, {
      agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1',
    } as never)
    h.inbound.push(
      dm({ messageId: 'om_2', senderId: 'ou_owner', sequence: 2, text: '三点有空' }),
      dm({ messageId: 'om_3', senderId: 'ou_alice', sequence: 3, text: '那就三点？' }),
    )
    await runTick(h.rt, signal)
    expect(h.prompts[1]).toBe(JSON.stringify({
      peer: 'Alice', source_message_id: 'om_3', context: 'incremental',
      oldest_first: [{ speaker: 'owner', text: '三点有空' }, { speaker: 'peer', text: '那就三点？' }],
    }))
    h.rt.ctx.im.sessions.deliveredTo = (_key, id) => id === 'om_4' ? undefined : 'older_generation' as SessionId
    await h.tables.pending.delete('om_3')
    h.inbound.push(dm({ messageId: 'om_4', senderId: 'ou_alice', sequence: 4 }))
    await runTick(h.rt, signal)
    expect(h.prompts[2]).toContain('第一轮')
  })

  it('retires interrupted work once and preserves an unadmitted source across restart', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    const deliver = vi.spyOn(h.rt.ctx.im.sessions, 'deliver').mockRejectedValueOnce(new Error('not admitted'))
    await runTick(h.rt, signal)
    await recoverInterrupted(h.rt)
    expect(h.tables.pending.size).toBe(1)
    expect(h.replies).toEqual([])
    await runTick(h.rt, signal)
    expect(deliver).toHaveBeenCalledTimes(2)
    await recoverInterrupted(h.rt)
    await recoverInterrupted(h.rt)
    await runTick(h.rt, signal)
    expect(h.tables.pending.size).toBe(0)
    expect(h.replies).toEqual([h.rt.config.ownerChatKey])
    expect(h.delivered).toEqual(['om_1'])
  })

  it.each(['confirmed', 'failed', 'cancelled'] as const)('handles early owner clicks while publication is %s', async (status) => {
    const h = harness()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('im', h.rt.ctx.im)
    h.sessions.set('im-reply:ou_alice', { key: 'im-reply:ou_alice', sessionId: 'sess_a' })
    const rt = { ...h.rt, ctx }
    startApprovalBridge(rt)
    const controller = new AbortController()
    const receipt = Promise.withResolvers<{ status: 'confirmed' | 'failed' }>()
    const send = vi.spyOn(ctx.im, 'send').mockReturnValue(receipt.promise)
    vi.spyOn(ctx.im, 'chat').mockReturnValueOnce(undefined)
    await expect(ctx.waterfall('approval/request', {
      agent: { session: { id: 'sess_a' } }, toolName: 'dm_reply', callId: 'missing', signal: controller.signal,
    } as never, async () => 'unavailable' as const)).resolves.toBe('unavailable')
    expect(send).not.toHaveBeenCalled()
    const result = ctx.waterfall('approval/request', {
      agent: { session: { id: 'sess_a' } }, toolName: 'dm_reply', callId: 'c1', signal: controller.signal,
    } as never, async () => 'unavailable' as const)
    const id = send.mock.calls[0]?.[2]?.operationId?.split(':').at(-1)
    expect(id).toBeTruthy()
    const click = (user: string, chat: string, decision: string, type = 'direct', isBot = false) => {
      ctx.emit('im/button', { user: { id: user, isBot }, chat: { key: chat, ref: { type } }, data: JSON.stringify({ id, decision }) } as never)
    }
    click('ou_owner', rt.config.ownerChatKey, 'deny', 'group')
    click('ou_owner', rt.config.ownerChatKey, 'deny', 'direct', true)
    click('ou_alice', rt.config.ownerChatKey, 'deny')
    click('ou_owner', 'other', 'deny')
    click('ou_owner', rt.config.ownerChatKey, 'allow')
    click('ou_owner', rt.config.ownerChatKey, 'deny')
    if (status === 'cancelled') rt.cancelPeerApprovals('ou_alice')
    else receipt.resolve({ status })
    await expect(result).resolves.toBe(status === 'confirmed' ? 'allowed-once' : status === 'failed' ? 'unavailable' : 'cancelled')
  })

  it('refuses edited text even if the latest message ID did not change during approval', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    const message = dm({ messageId: 'om_1', senderId: 'ou_alice', text: '三点？' })
    h.inbound.push(message)
    await runTick(h.rt, signal)
    const owner = approval('allowed-once')
    vi.spyOn(owner, 'request').mockImplementation(async () => {
      message.text = '四点？'
      return 'allowed-once' as const
    })
    const result = await createImReplyTool(h.rt, owner).execute(
      { source_message_id: 'om_1', draft_text: '可以' },
      { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toEqual({ status: 'refused', reason: 'stale' })
    expect(h.sent).toEqual([])
  })

  it('does not interrupt the owner with a decision they already answered', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice' }))
    await runTick(h.rt, signal)
    h.inbound.push(dm({ messageId: 'om_2', senderId: 'ou_owner', sequence: 2 }))
    const result = await createResolveTool(h.rt).execute(
      { source_message_id: 'om_1', note: '请确认时间' },
      { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'c1' } as never,
    )
    expect(result).toBe('stale')
    expect(h.replies).toEqual([])
  })
})

describe('published Feishu sections and private drafts', () => {
  const entry = { ref: 'license', title: '离线激活', document: 'docA', heading: 'blockA', revision: 3, peer: 'ou_alice', owner: 'ou_owner' }
  const exec = { agent: { session: { id: 'sess_im-reply:ou_alice' } }, signal, callId: 'test' } as never
  const args = { source_message_id: 'om_1', draft_text: '先选择离线激活。' }

  it('requires explicit document, heading, revision and audience configuration', () => {
    expect(() => KnowledgeConfig({ ownerOpenId: 'owner', sections: [{}] })).toThrow()
    expect(() => Config({ knowledge: [{ ...entry, peer: '' }] })).toThrow()
    expect(KnowledgeConfig({ ownerOpenId: 'owner', sections: [entry] }).sections).toHaveLength(1)
  })

  it('marks truncated Web excerpts and refuses ambiguous references', async () => {
    const sections = [entry]
    const [, read] = knowledgeTools(() => sections, async () => '资料原文', 2)
    expect(await read.execute({ ref: entry.ref }, exec)).toBe(
      '{"source":"已发布资料","ref":"license","title":"离线激活","revision":3,"content":"资料","truncated":true,"nextOffset":2}')
    expect(await read.execute({ ref: entry.ref, offset: 4 }, exec)).toContain('没有可用资料')
    sections.push({ ...entry, document: 'other' })
    expect(await read.execute({ ref: entry.ref }, exec)).toContain('没有可用资料')
  })

  async function question() {
    const h = harness({ knowledge: [entry, { ...entry, peer: 'ou_bob', ref: 'secret', title: '仅限乙' }] })
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice', text: '如何激活？' }))
    await runTick(h.rt, signal)
    return h
  }

  it.each([
    ['请联系[待填写]。', 'unfinished'], ['你好，{{姓名}}', 'unfinished'],
    ['<think>内部推理</think>收到', 'owner_review'], ['核对\u202e金额', 'owner_review'],
    ['我保证明天交付。', 'owner_review'], ['我已批准申请。', 'owner_review'],
    ['We have refunded your order.', 'owner_review'],
  ])('holds unsafe or unfinished drafts before approval: %s', async (draft_text, reason) => {
    const h = await question()
    const owner = approval('allowed-once')
    const request = vi.spyOn(owner, 'request')
    expect(await createImReplyTool(h.rt, owner).execute({ ...args, draft_text }, exec)).toMatchObject({ reason })
    expect(request).not.toHaveBeenCalled()
    expect(h.sent).toEqual([])
  })

  it.each(['目前无法保证周五上线，需要负责人确认。', '请先确认版本号。👩‍💻', '方便提供脱敏后的错误码吗？'])(
    'preserves approved clarifications verbatim: %s', async (draft_text) => {
      const h = await question()
      const tool = createImReplyTool(h.rt, approval('allowed-once'))
      expect(await tool.execute({ ...args, draft_text }, exec)).toMatchObject({ status: 'sent' })
      expect(h.sent).toMatchObject([{ peerId: 'ou_alice', text: draft_text }])
    })

  it('refuses an approval if its evidence list was cleared while waiting', async () => {
    const h = await question()
    vi.spyOn(h.rt, 'readSection').mockResolvedValue('先选择离线激活。')
    const [, read] = privateKnowledgeTools(h.rt)
    expect(await read.execute({ ref: 'license' }, exec)).toContain('先选择离线激活')
    const owner = approval('allowed-once')
    vi.spyOn(owner, 'request').mockImplementationOnce(async () => {
      await h.tables.evidence.delete('ou_alice')
      return 'allowed-once' as const
    })
    expect(await createImReplyTool(h.rt, owner).execute(args, exec)).toMatchObject({ reason: 'knowledge_unavailable' })
    expect(h.sent).toEqual([])
  })

  it('retains the first search window through history failures and recovers on retry', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    h.inbound.push(dm({ messageId: 'om_1', senderId: 'ou_alice', text: '如何激活？' }))
    const search = vi.spyOn(h.rt.provider, 'searchInbound')
    vi.spyOn(h.rt.provider, 'history').mockRejectedValueOnce(new Error('offline'))
    await runTick(h.rt, signal)
    expect(h.rt.syncFailed).toBe(true)
    expect(h.tables.cursor.get('poll')).toBeDefined()
    await runTick(h.rt, signal)
    expect(search.mock.calls[1]![0].since).toBe(search.mock.calls[0]![0].since)
    expect(h.rt.syncFailed).toBe(false)
    expect(h.tables.pending.size).toBe(1)
  })

  it('retains both references on parallel reads and verifies whole figures before sending', async () => {
    const h = await question()
    h.rt.config.knowledge.push({ ...entry, ref: 'price', title: '费用', heading: 'price' })
    vi.spyOn(h.rt, 'readSection').mockImplementation(async (_, heading) => heading === 'price' ? '1,000 元' : '税率 15%')
    const [, read] = privateKnowledgeTools(h.rt)
    await Promise.all(['license', 'price'].map(ref => read.execute({ ref }, exec)))
    expect(h.tables.evidence.get('ou_alice')).toHaveLength(2)
    const tool = createImReplyTool(h.rt, approval('allowed-once'))
    expect(await tool.execute({ ...args, draft_text: '费用 1000元，税率１５％。' }, exec)).toMatchObject({ status: 'sent' })
  })

  it.each(['税率为 5%。', '费用为100元。', '预计 3 个工作日。'])('holds unsupported figures: %s', async (draft_text) => {
    const h = await question()
    vi.spyOn(h.rt, 'readSection').mockResolvedValue('税率 15%，费用 1100 元。')
    const [, read] = privateKnowledgeTools(h.rt)
    await read.execute({ ref: 'license' }, exec)
    const tool = createImReplyTool(h.rt, approval('allowed-once'))
    expect(await tool.execute({ ...args, draft_text }, exec)).toMatchObject({ reason: 'unsupported_figure' })
    expect(h.sent).toEqual([])
  })

  it('shares only explicit publications across Web and whitelisted peers of this owner', async () => {
    const h = await question()
    h.rt.config.knowledge.push({ ...entry, ref: 'public', peer: '*' }, { ...entry, owner: 'ou_other', peer: '*' })
    expect(publishedFor(h.rt).map(item => item.ref)).toEqual(['public'])
    expect(publishedFor(h.rt, 'ou_bob').map(item => item.ref)).toEqual(['secret', 'public'])
    const [search, read] = privateKnowledgeTools(h.rt)
    expect(await search.execute({ query: 'public' }, exec)).toContain('离线激活')
    vi.spyOn(h.rt, 'readSection').mockResolvedValue('共享正文')
    expect(await read.execute({ ref: 'public' }, exec)).toContain('共享正文')
    await h.tables.whitelist.delete('ou_alice')
    expect(await read.execute({ ref: 'public' }, exec)).toContain('没有可用资料')
  })

  it('publishes only approved Wiki text, checks its digest and blocks a draft after revocation', async () => {
    const h = await question()
    h.rt.config.sharedWikiDir = '/tmp/shared'
    h.rt.wikiContext = h.rt.ctx
    const files = new Map<string, string>()
    Object.assign(h.rt.ctx, {
      workingDirectory: { ensure: async () => '/tmp' }, sandboxPolicy: { resolve: () => ({}) },
      fs: {
        resolve: async (path: string) => path,
        contains: (root: string, path: string) => path.startsWith(root + '/'),
        writeText: async (path: string, content: string) => { files.set(path, content) },
        readText: async (path: string) => files.get(path),
      },
    })
    const input = { source_message_id: 'om_1', title: '激活排查', solution: '先检查机器时间。' }
    expect(await createPublishTool(h.rt, approval('rejected')).execute(input, exec)).toBe('未发布')
    const owner = approval('allowed-once')
    const request = vi.spyOn(owner, 'request')
    const publish = createPublishTool(h.rt, owner)
    expect(await publish.execute({ ...input, solution: '密码：示例' }, exec)).toBe('禁止发布')
    expect(request).not.toHaveBeenCalled()
    expect(files.size).toBe(0)
    expect(await publish.execute(input, exec)).toBe('已发布')
    expect(request.mock.calls[0]?.[0].toolName).toBe('knowledge_publish')
    expect(await publish.execute(input, exec)).toBe('已有同名经验')
    expect(files.size).toBe(1)
    const ref = publishedFor(h.rt)[0]!.ref
    const [, read] = privateKnowledgeTools(h.rt)
    expect(await read.execute({ ref }, exec)).toContain(input.solution)
    const row = h.tables.pending.get('om_1')!
    files.set('/tmp/shared/' + ref + '.md', '未审核正文')
    expect(await read.execute({ ref }, exec)).toContain('没有可用资料')
    expect(await createImReplyTool(h.rt, owner).execute(args, exec)).toMatchObject({ reason: 'knowledge_unavailable' })
    await h.tables.pending.put('om_1', row)
    await runImReplyCommand(h.rt, 'unpublish 激活排查', signal)
    expect(publishedFor(h.rt)).toEqual([])
    expect(await createImReplyTool(h.rt, owner).execute(args, exec)).toMatchObject({ reason: 'knowledge_unavailable' })
    expect(h.sent).toEqual([])
  })

  it('uses only the approved space on a local miss and filters sensitive queries and results', async () => {
    const h = await question()
    h.rt.config.sharedSpace = { owner: 'ou_owner', id: 'space_1' }
    const search = vi.spyOn(h.rt, 'searchSpace').mockResolvedValue([
      { title: '操作', summary: '先核对时间' }, { title: '内部', summary: '密码：示例' },
    ])
    const [tool] = privateKnowledgeTools(h.rt)
    await tool.execute({ query: '激活' }, exec)
    await tool.execute({ query: '密码：示例' }, exec)
    expect(search).not.toHaveBeenCalled()
    const hints = await tool.execute({ query: '时间' }, exec)
    expect(search).toHaveBeenCalledWith('space_1', '时间', signal)
    expect(hints).toContain('先核对时间')
    expect(hints).not.toContain('内部')
  })

  it('filters search and direct reads by recipient, then rechecks the revision after approval', async () => {
    const h = await question()
    const fetch = vi.spyOn(h.rt, 'readSection').mockResolvedValueOnce('先选择离线激活。')
    const [search, read] = privateKnowledgeTools(h.rt)
    expect(await search.execute({ query: '激活' }, exec)).toBe('[{"ref":"license","title":"离线激活"}]')
    expect(await search.execute({ query: '乙' }, exec)).not.toContain('仅限乙')
    expect(await read.execute({ ref: 'secret' }, exec)).toContain('没有可用资料')
    expect(fetch).not.toHaveBeenCalled()
    expect(await read.execute({ ref: 'license' }, exec)).toContain('先选择离线激活')
    const owner = approval('allowed-once')
    const request = vi.spyOn(owner, 'request')
    expect(await createImReplyTool(h.rt, owner).execute(args, exec)).toMatchObject({ reason: 'knowledge_unavailable' })
    expect(request.mock.calls[0]?.[0].reason).toMatchInlineSnapshot(`
      "来自 Alice 的最新私信
      │ 如何激活？

      核对资料（仅你可见）
      离线激活 v3

      将发送给 Alice 的正文
      先选择离线激活。"
    `)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(h.sent).toEqual([])
  })

  it('keeps references out of sent text and starts fresh after reading a section', async () => {
    const h = await question()
    vi.spyOn(h.rt, 'readSection').mockResolvedValue('先选择离线激活。')
    const reset = vi.spyOn(h.rt.ctx.im.sessions, 'reset')
    await privateKnowledgeTools(h.rt)[1].execute({ ref: 'license' }, exec)
    await createImReplyTool(h.rt, approval('allowed-once')).execute(args, exec)
    expect(h.sent).toEqual([{ peerId: 'ou_alice', text: args.draft_text }])
    h.inbound.push(dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2 }))
    await runTick(h.rt, signal)
    expect(reset).toHaveBeenCalledOnce()
    expect(h.tables.evidence.size).toBe(0)
  })

  it('refuses a switched account before reading a document', async () => {
    const h = await question()
    vi.spyOn(h.rt.provider, 'authStatus').mockResolvedValue({ connected: true, openId: 'ou_bob' })
    const fetch = vi.spyOn(h.rt, 'readSection')
    expect(await privateKnowledgeTools(h.rt)[1].execute({ ref: 'license' }, exec)).toContain('没有可用资料')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects edits before displaying the approval card', async () => {
    const h = await question()
    h.inbound[0]!.text = '已修改的问题'
    const owner = approval('allowed-once')
    const request = vi.spyOn(owner, 'request')
    expect(await createImReplyTool(h.rt, owner).execute(args, exec)).toMatchObject({ reason: 'stale' })
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['密码：示例口令', 'sk-1234\u200b5678', 'Bearer demo-token', '/Users/example/private', 'ou_alice'])(
    'keeps sensitive fields out of the prompt, approval and owner note (%s)', async (secret) => {
      const h = await question()
      const owner = approval('allowed-once')
      const request = vi.spyOn(owner, 'request')
      const send = vi.spyOn(h.rt.ctx.im, 'send')
      expect(await createImReplyTool(h.rt, owner).execute({ ...args, draft_text: secret }, exec)).toMatchObject({ reason: 'egress' })
      expect(request).not.toHaveBeenCalled()
      await createResolveTool(h.rt).execute({ source_message_id: 'om_1', note: secret }, exec)
      expect(JSON.stringify(send.mock.calls[0]?.[1])).toContain('请直接查看原聊天')
      h.inbound.push(dm({ messageId: 'om_2', senderId: 'ou_alice', sequence: 2, text: secret }))
      await runTick(h.rt, signal)
      expect(h.prompts).toHaveLength(1)
    })

  it('bounds concurrent history reads for independent peers', async () => {
    const h = harness({ historyConcurrency: 2 })
    for (const peer of ['alice', 'bob', 'cathy']) {
      await h.tables.whitelist.put(peer, { openId: peer, name: peer })
      h.inbound.push(dm({ senderId: peer, messageId: peer, chatId: peer }))
    }
    let active = 0
    let peak = 0
    const history = h.rt.provider.history.bind(h.rt.provider)
    vi.spyOn(h.rt.provider, 'history').mockImplementation(async (...input) => {
      peak = Math.max(peak, ++active)
      try { return await history(...input) } finally { active-- }
    })
    await runTick(h.rt, signal)
    expect(peak).toBe(2)
    expect(h.delivered).toHaveLength(3)
  })
})

it('filters exclusions before history and excludes older context after consent changes', async () => {
  const h = harness()
  h.rt.preferences = { enabled: true, owner: 'ou_owner', chat: '', since: 2, scope: 'except', excluded: [{ openId: 'ou_a', name: '甲' }] }
  h.inbound.push(dm({ messageId: 'm0', senderId: 'ou_b', createTimeMs: 1, text: 'before' }),
    dm({ messageId: 'm1', senderId: 'ou_a', chatId: 'oc_other' }),
    dm({ messageId: 'm2', senderId: 'ou_b', sequence: 2 }))
  const history = vi.spyOn(h.rt.provider, 'history')
  await runTick(h.rt, signal)
  expect(history).toHaveBeenCalledTimes(1)
  expect(h.delivered).toEqual(['m2'])
  expect(h.prompts[0]).not.toContain('before')
  h.rt.preferences.scope = 'all'
  await runTick(h.rt, signal)
  expect(h.delivered).toEqual(['m2'])
  h.rt.preferences.excluded = []
  await runTick(h.rt, signal)
  expect(h.delivered).toEqual(['m2', 'm1'])
  expect(h.tables.whitelist.size).toBe(0)
})

it('binds settings to the web identity, requires consent and retires pending replies on disable', async () => {
  vi.stubEnv('DSH_MULTI_TENANT', 'false')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const h = harness({ enabled: false })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('im', h.rt.ctx.im)
  const gate = new AuthIdentity(ctx)
  const rt: ImReplyRuntime = { ...h.rt, ctx }
  const login = Promise.withResolvers<undefined>()
  const lark = {
    provider: rt.provider, installed: () => true, executable: '', dispose: async () => {},
    readSection: rt.readSection, searchSpace: rt.searchSpace,
    approvalChat: async () => undefined, contacts: async () => [{ openId: 'ou_a', name: '甲' }],
    directory: async () => ({}), login: () => login.promise, logout: async () => {},
  }
  await manage(rt, lark, 'cli_x', async () => {})
  expect(gate.replyFor('cli_x', 'ou_other')).toBeUndefined()
  expect(gate.replyFor('cli_wrong', 'ou_owner')).toBeUndefined()
  const handle = gate.replyFor('cli_x', 'ou_owner')
  if (!handle) throw new Error('Missing settings')
  expect(await handle({ action: 'status' })).toMatchObject({ enabled: false, scope: 'selected' })
  await handle({ action: 'scope', scope: 'all', consent: true })
  await expect(handle({ action: 'enable' })).rejects.toThrow('Consent')
  await handle({ action: 'scope', scope: 'selected', consent: true })
  expect(await handle({ action: 'enable' })).toMatchObject({ running: false, bound: false, scope: 'selected' })
  await rt.bindOwner?.('lark:cli_wrong|oc_other')
  expect(rt.config.enabled).toBe(false)
  const event = commandEvent('ou_owner', [])
  delete event.message.command
  const next = vi.fn(async (): Promise<ImOutcome> => ({ kind: 'handled', by: 'other' }))
  await handleImReplyMessage(rt, event, next)
  expect(next).toHaveBeenCalledOnce()
  expect(rt.config.enabled).toBe(true)
  await expect(handle({ action: 'scope', scope: 'all', consent: false })).rejects.toThrow('Consent')
  await handle({ action: 'search', query: '甲' })
  await handle({ action: 'add', scope: 'selected', openId: 'ou_a' })
  expect(h.tables.whitelist.size).toBe(1)
  const blocked = { scope: 'except', openId: 'ou_a' }
  expect(await handle({ action: 'add', ...blocked })).toMatchObject({ excluded: [{ openId: 'ou_a' }] })
  expect(allowsPeer(rt, 'ou_a')).toBe(false)
  await handle({ action: 'scope', scope: 'all', consent: true })
  expect(allowsPeer(rt, 'ou_a')).toBe(false)
  await handle({ action: 'remove', ...blocked })
  expect(allowsPeer(rt, 'ou_a')).toBe(true)
  await handle({ action: 'scope', scope: 'selected', consent: true })
  await h.tables.pending.put('m', { peerOu: 'ou_a', name: '甲', chatId: 'oc_a', createTimeMs: Date.now() })
  const delivered = vi.spyOn(ctx.im.sessions, 'deliveredTo').mockReturnValue('session' as SessionId)
  Object.assign(ctx.im, { activity: { current: () => ({ status: 'error' }) } })
  expect(await handle({ action: 'poll' })).toMatchObject({ draftFailed: true })
  delivered.mockRestore()
  expect(await handle({ action: 'disable' })).toMatchObject({ enabled: false, running: false, draftFailed: false })
  expect(h.tables.pending.size).toBe(0)
  expect(await handle({ action: 'login' })).toMatchObject({ pending: true })
  await handle({ action: 'disable' })
  login.resolve(undefined)
  expect(await handle({ action: 'status' })).toMatchObject({ enabled: false, pending: false })
  expect(h.tables.settings.get('owner')?.enabled).toBe(false)
  const approval = Promise.withResolvers<undefined>()
  lark.login = () => approval.promise
  expect(await handle({ action: 'authorize' })).toMatchObject({ pending: true, enabled: false })
  await expect(handle({ action: 'scope', scope: 'all', consent: true })).rejects.toThrow('Authorization in progress')
  expect(await handle({ action: 'poll' })).toMatchObject({ pending: true, scope: 'selected' })
  await expect(handle({ action: 'search', query: '甲' })).rejects.toThrow('Sign in')
  approval.resolve(undefined)
  await vi.waitFor(async () => {
    expect(await handle({ action: 'status' })).toMatchObject({ pending: false, enabled: false, running: false })
  })
  expect(await handle({ action: 'search', query: '甲' })).toMatchObject({ results: [{ name: '甲' }] })
  vi.spyOn(rt.provider, 'authStatus').mockResolvedValue({ connected: true, openId: 'ou_owner', contacts: false })
  await expect(handle({ action: 'add', scope: 'selected', openId: 'ou_a' })).rejects.toThrow('Search again')
  await expect(handle({ action: 'search', query: '甲' })).rejects.toThrow('Sign in')
})

it('keeps replies off until required Feishu scopes verify, then resumes the enable request', async () => {
  vi.stubEnv('DSH_MULTI_TENANT', 'false')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const h = harness({ enabled: false })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('im', h.rt.ctx.im)
  const gate = new AuthIdentity(ctx)
  const rt: ImReplyRuntime = { ...h.rt, ctx }
  let granted = false
  vi.spyOn(rt.provider, 'authStatus').mockImplementation(async (_signal, feature) => {
    if (granted) return { connected: true, openId: 'ou_owner', replies: true, userName: 'Alex' }
    if (feature === 'identity') {
      return { connected: true, openId: 'ou_owner', replies: false, missing: ['im:message.reactions:read'] }
    }
    return { connected: false, reason: 'unverified' }
  })
  await manage(rt, {
    provider: rt.provider, installed: () => true, executable: '', dispose: async () => {},
    readSection: rt.readSection, searchSpace: rt.searchSpace, approvalChat: async () => undefined, contacts: async () => [],
    directory: async () => ({}), login: async () => { throw new Error('login ended') }, logout: async () => {},
  }, 'cli_x', async () => {})
  const handle = gate.replyFor('cli_x', 'ou_owner')
  if (!handle) throw new Error('Missing settings')
  expect(await handle({ action: 'enable' })).toMatchObject({ pending: true, enabled: true })
  await vi.waitFor(async () => {
    expect(await handle({ action: 'status' })).toMatchObject({
      pending: false, enabled: false, failed: true, account: '',
      issue: { reason: 'required', missing: ['im:message.reactions:read'] },
    })
  })
  granted = true
  expect(await handle({ action: 'poll' })).toMatchObject({
    pending: false, enabled: true, failed: false, account: 'Alex',
  })
  await handle({ action: 'disable' })
  granted = false
  vi.spyOn(rt.provider, 'authStatus').mockImplementation(async (_signal, feature) => {
    if (feature === 'identity') return { connected: true, openId: 'ou_other', replies: false }
    return { connected: false, reason: 'unverified' }
  })
  expect(await handle({ action: 'status' })).toMatchObject({ account: '', issue: { reason: 'account', missing: [] } })
  vi.spyOn(rt.provider, 'authStatus').mockImplementation(async (_signal, feature) => {
    if (feature === 'identity') return { connected: true, openId: 'ou_owner', replies: false }
    return { connected: false, reason: 'unverified' }
  })
  expect(await handle({ action: 'status' })).toMatchObject({
    account: '', issue: { reason: 'required', missing: [] },
  })
})

it('binds the verified owner without a message and waits for a writable approval route', async () => {
  vi.stubEnv('DSH_MULTI_TENANT', 'false')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const h = harness({ enabled: false })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('im', h.rt.ctx.im)
  const gate = new AuthIdentity(ctx)
  const rt = { ...h.rt, ctx }
  const bots = [{ ...onlineBot, status: 0 }]
  let allowed = false
  Object.assign(ctx.im, {
    status: () => ({ bots, recent: [] }),
    intake: { admitDirect: async (bot: string, owner: string, id: string) => {
      expect([bot, owner, id]).toEqual(['lark:cli_x', 'ou_owner', 'oc_auto'])
      return allowed ? bot + '|' + id : undefined
    } },
  })
  const lookup = vi.fn(async () => 'oc_auto')
  await manage(rt, {
    provider: rt.provider, installed: () => true, executable: '', dispose: async () => {},
    readSection: rt.readSection, searchSpace: rt.searchSpace, approvalChat: lookup, contacts: async () => [],
    directory: async () => ({}), login: async () => {}, logout: async () => {},
  }, 'cli_x', async () => {})
  const handle = gate.replyFor('cli_x', 'ou_owner')!
  await handle({ action: 'scope', scope: 'selected', consent: true })
  expect(await handle({ action: 'enable' })).toMatchObject({ binding: 'offline', running: false })
  expect(lookup).not.toHaveBeenCalled()
  bots[0]!.status = 1
  expect(await handle({ action: 'status' })).toMatchObject({ binding: 'blocked', running: false })
  expect(lookup).toHaveBeenCalledWith('ou_bot', expect.any(AbortSignal))
  allowed = true
  expect(await handle({ action: 'status' })).toMatchObject({ binding: 'ready', bound: true, running: true })
  expect(rt.config.ownerChatKey).toBe('lark:cli_x|oc_auto')
  lookup.mockClear()
  bots[0]!.status = 0
  ctx.emit('login-removed', { bot: onlineBot } as never)
  await vi.waitFor(() => { expect(rt.config.enabled).toBe(false) })
  bots[0]!.status = 1
  ctx.emit('login-updated', { bot: onlineBot } as never)
  await vi.waitFor(() => { expect(rt.config.enabled).toBe(true) })
  expect(lookup).not.toHaveBeenCalled()
  await handle({ action: 'disable' })
})

it('restores each approved account only in its own claimed cloud space and suspends on claim loss', async () => {
  vi.stubEnv('DSH_MULTI_TENANT', 'true')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const gate = new AuthIdentity(ctx, {
    feishu: { preset: 'feishu', enabled: true, appId: 'cli_x', redirectUri: 'https://example.org/auth/callback/feishu' },
  })
  const roots = new Map([['ou_a', '/users/a'], ['ou_b', '/users/b']])
  const entered: string[] = []
  gate.claimedRoot = (_provider, owner, onClaim) => {
    const root = roots.get(owner)
    if (root && onClaim) {
      entered.push(root)
      onClaim(root)
    }
    return root
  }
  ctx.provide('tenantScope', {} as never)
  const started: string[] = []
  const runtimes: ImReplyRuntime[] = []
  for (const [owner, cwd] of roots) {
    const h = harness({ enabled: false })
    if (!runtimes.length) ctx.provide('im', h.rt.ctx.im)
    const rt: ImReplyRuntime = { ...h.rt, ctx, ownerOpenId: owner }
    runtimes.push(rt)
    const message = commandEvent(owner, []).message
    Object.assign(ctx.im, {
      status: () => ({ bots: [onlineBot], recent: [{ key: message.key }] }),
      history: { get: () => message },
    })
    await h.tables.settings.put('owner', {
      owner, scope: 'selected', enabled: true, chat: owner === 'ou_a' ? '' : 'lark:cli_x|oc_' + owner, excluded: [], since: Date.now(),
    })
    vi.spyOn(rt.provider, 'authStatus').mockResolvedValue({ connected: true, openId: owner })
    await manage(rt, {
      provider: rt.provider, installed: () => true, executable: '', dispose: async () => {},
      readSection: rt.readSection, searchSpace: rt.searchSpace, approvalChat: async () => undefined, contacts: async () => [],
      directory: async () => ({}), login: async () => {}, logout: async () => {},
    }, 'cli_x', async (active) => { started.push(active.config.cwd) })
    expect(rt.config.cwd).toBe(cwd)
    expect(rt.config.ownerChatKey).toBe(owner === 'ou_a' ? 'lark:cli_x|oc_owner' : 'lark:cli_x|oc_ou_b')
  }
  expect(started).toEqual(['/users/a', '/users/b'])
  expect(entered).toEqual(started)
  roots.delete('ou_a')
  expect(runtimes.map(rt => rt.ownsSpace?.())).toEqual([false, true])
  await gate.replyFor('cli_x', 'ou_a')?.({ action: 'disable' })
  expect(runtimes.map(rt => rt.config.enabled)).toEqual([false, true])
})

it('blocks disguised secrets and private documents without blocking ordinary support questions', async () => {
  const h = harness({ denyKeywords: ['薪酬'] })
  for (const text of ['验证码是 １ ２ ３ ４ ５ ６', 'a​pp_secret = demo', '薪 酬', '我的密码为abcd', 'https://team.feishu.cn/wiki/example']) {
    expect(denied(h.rt, text)).toBe(true)
  }
  expect(denied(h.rt, '收不到验证码，怎么重置密码？')).toBe(false)
  await h.tables.whitelist.put('ou_a', { openId: 'ou_a', name: '甲' })
  h.inbound.push(dm({ senderId: 'ou_a', messageId: 'm1', text: '口令是 123456' }),
    dm({ senderId: 'ou_a', messageId: 'm2', sequence: 2, text: '还是无法登录' }))
  await runTick(h.rt, signal)
  expect(h.prompts[0]).toContain('还是无法登录')
  expect(h.prompts[0]).not.toContain('123456')
})

it('never drafts from the owner approval chat even with all contacts selected', async () => {
  const h = harness()
  h.rt.preferences = { enabled: true, owner: 'ou_owner', chat: h.rt.config.ownerChatKey, since: 0, scope: 'all', excluded: [] }
  h.inbound.push(dm({ messageId: 'm1', senderId: 'ou_other', chatId: 'oc_owner' }))
  const history = vi.spyOn(h.rt.provider, 'history')
  await runTick(h.rt, signal)
  expect(history).not.toHaveBeenCalled()
})

it('enrolls signed cloud owners once, restores their settings and scopes Web knowledge per call', async () => {
  vi.stubEnv('DSH_MULTI_TENANT', 'true')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const media = new MemoryMediaPool()
  let actor = 'ou_a'
  let wrongAccount = false
  const url = 'https://example.feishu.cn/wiki/Example'
  let revoke = false
  let preset = 'standard'
  const cli = vi.spyOn(CliCommandExecutor.prototype, 'run').mockImplementation(async (args) => {
    const owner = args.at(-1)
    expect(args.slice(-2)).toEqual(['--profile', owner])
    if (args[0] === 'drive') {
      const results = args.includes('--query=License CA') ? [{ title: 'License CA', url }] : []
      return { stdout: JSON.stringify({ data: { results } }), stderr: '', exitCode: 0 }
    }
    if (args.includes('https://example.feishu.cn/docx/Denied')) {
      return { stdout: '', stderr: 'private diagnostic', exitCode: 1 }
    }
    if (args.includes(url)) {
      if (revoke) actor = 'ou_b'
      const document = { title: 'License CA', revision_id: 2, content: 'answer live分类见产品目录' }
      return { stdout: JSON.stringify({ data: { document } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'api') return { stdout: JSON.stringify({ data: { open_id: owner, tenant_key: 'tenant' } }), stderr: '', exitCode: 0 }
    const user = { openId: wrongAccount ? 'ou_other' : owner, status: 'ready', available: true, verified: true,
      scope: 'search:message im:message:readonly im:message.p2p_msg:get_as_user im:message.send_as_user im:message.reactions:read docx:document:readonly search:docs:read' }
    const document = { document_id: 'doc', revision_id: 1, content: 'answer ' + (owner === 'ou_a' ? 'A' : 'B') }
    const data = args[0] === 'docs' ? { data: { document } } : { appId: 'cli_x', identities: { user } }
    return { stdout: JSON.stringify(data), stderr: '', exitCode: 0 }
  })
  onTestFinished(() => { cli.mockRestore() })
  async function boot() {
    const ctx = new Context()
    const gate = new AuthIdentity(ctx, {
      feishu: { preset: 'feishu', enabled: true, appId: 'cli_x', redirectUri: 'https://example.org/callback' },
    })
    gate.claimedRoot = (_, owner) => ['ou_a', 'ou_b'].includes(owner) ? '/users/' + owner : undefined
    gate.claimedTenant = () => 'tenant'
    gate.replyUser = cwd => cwd === '/users/' + actor ? { provider: 'feishu', role: 'member', userId: actor, appId: 'cli_x', tenantKey: 'tenant' } : undefined
    ctx.provide('tenantScope', {} as never)
    ctx.provide('subprocess', {} as never)
    ctx.provide('im', harness().rt.ctx.im)
    const backend = new MemoryStorageBackend(media)
    ctx.provide('storage', { backend: { get: () => backend } } as never)
    ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'memory', routes: {} }))
    const presets: string[] = []
    const tools = new Map<string, ToolDefinition>()
    ctx.provide('tools', { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return ctx.effect(() => () => { tools.delete(tool.name) })
    } } as never)
    ctx.provide('agentPresets', { defaultId: 'standard', presetForSession: () => preset, register: async ({ id }: { id: string }) => {
      presets.push(id)
      return async () => {}
    } } as never)
    const section = { ref: 'faq', title: '入门', owner: '*', peer: '*', document: 'doc', heading: 'intro', revision: 1 }
    await mountReply(ctx, Config({
      enabled: true, webOwners: ['*'], ownerChatKey: 'lark:cli_x|auto', cwd: '/tmp', provider: 'mock', model: 'mock',
      accountConcurrency: 2, knowledgeMaxChars: 11,
      knowledge: [section, { ...section, ref: 'onlyA', owner: 'ou_a' }, { ...section, ref: 'peerOnly', peer: 'ou_c' }],
    }))
    return { ctx, gate, presets, tools }
  }
  const { ctx, gate, presets, tools } = await boot()
  try {
    expect(gate.replyFor('cli_x', 'ou_unknown')).toBeUndefined()
    expect(gate.replyFor('cli_other', actor)).toBeUndefined()
    const first = gate.replyFor('cli_x', actor)
    if (!first) throw new Error('Missing self-service handler')
    await expect(first({ action: 'invalid' })).rejects.toThrow()
    expect(ctx.imReply.accounts.size).toBe(0)
    const statuses = await Promise.all([first({ action: 'status', owner: 'ou_b' }), first({ action: 'status' })])
    expect(statuses[0]).toMatchObject({ enabled: false, account: 'ou_a', scope: 'selected' })
    expect(statuses[0]).toEqual(statuses[1])
    expect(await first({ action: 'documents' })).toMatchObject({ documents: true, enabled: false, pending: false })
    expect(cli.mock.calls.some(([args]) => args[1] === 'login')).toBe(false)
    expect(presets).toHaveLength(2)
    expect(presets).toContain('im-reply-knowledge')
    await first({ action: 'scope', scope: 'all', consent: true })
    expect(await gate.replyFor('cli_x', 'ou_b')?.({ action: 'status' })).toMatchObject({ scope: 'selected' })
    const accounts = [...ctx.imReply.accounts.values()]
    expect(accounts).toHaveLength(2)
    let active = 0
    let peak = 0
    const scans = Array.from({ length: 200 }, (_, index) => accounts[index % 2]!.poll!(async () => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
    }))
    await Promise.all(scans)
    expect(peak).toBe(2)
    const search = tools.get('knowledge_search')!
    const read = tools.get('knowledge_read')!
    const liveSearch = tools.get('feishu_docs_search')!
    const liveRead = tools.get('feishu_docs_read')!
    const exec = (owner: string) => ({ agent: { session: { header: { cwd: '/users/' + owner } } }, signal }) as never
    expect(await search.execute({ query: '入门' }, exec(actor))).toContain('onlyA')
    expect(await search.execute({ query: '入门' }, exec(actor))).not.toContain('peerOnly')
    expect(await read.execute({ ref: 'faq' }, exec(actor))).toContain('answer A')
    expect(await liveSearch.execute({ query: 'license ca怎么使用' }, exec(actor))).toContain('未找到')
    expect(await liveSearch.execute({ query: 'License CA' }, exec(actor))).toContain(url)
    expect(await liveRead.execute({ url }, exec(actor))).toContain('"revision":2,"content":"answer live","nextOffset":11')
    expect(await read.execute({ ref: 'faq' }, exec(actor))).toContain('"revision":1,"content":"answer A"')
    expect(await liveRead.execute({ url: 'https://example.feishu.cn/docx/Denied' }, exec(actor))).toContain('不可用')
    preset = 'im-reply'
    expect(await liveRead.execute({ url }, exec(actor))).toContain('不可用')
    preset = 'standard'
    expect(await liveSearch.execute({ query: 'ca有哪些类型' }, exec(actor))).toContain('未找到')
    expect(await liveRead.execute({ url, offset: 11 }, exec(actor))).toContain('"content":"分类见产品目录","nextOffset":null')
    const child = { agent: { session: { header: { cwd: '/users/' + actor, parentSession: 'parent' } } }, signal }
    expect(await liveRead.execute({ url }, child as never)).toContain('不可用')
    expect(await liveSearch.execute({ query: '陌生系统配额' }, exec(actor))).toContain('未找到')
    expect(await liveRead.execute({ url: 'https://example.org/wiki/Example' }, exec(actor))).toContain('不可用')
    revoke = true
    expect(await liveRead.execute({ url }, exec(actor))).toContain('不可用')
    expect(actor).toBe('ou_b')
    expect(await liveSearch.execute({ query: 'License CA' }, exec('ou_a'))).toContain('不可用')
    expect(await read.execute({ ref: 'faq' }, exec('ou_a'))).toContain('没有可用资料')
    expect(await read.execute({ ref: 'onlyA' }, exec(actor))).toContain('没有可用资料')
    expect(await read.execute({ ref: 'faq' }, exec(actor))).toContain('answer B')
    wrongAccount = true
    expect(await liveRead.execute({ url }, exec(actor))).toContain('不可用')
    expect(await search.execute({ query: '入门' }, exec(actor))).toContain('没有可用资料')
    const runtime = [...ctx.imReply.accounts.values()].find(item => item.ownerOpenId === actor)!
    runtime.config.knowledge = []
    runtime.config.sharedWikiDir = '/tmp/shared'
    const content = '本地经验正文'
    const ref = 'wiki-' + draftDigest(content)
    runtime.wikiContext = Object.assign(new Context(), {
      workingDirectory: { ensure: async () => '/tmp' }, sandboxPolicy: { resolve: () => ({}) },
      fs: { resolve: async (path: string) => path, contains: async () => true, readText: async () => content },
    })
    const wiki = runtime.wikiContext
    onTestFinished(() => wiki.fiber.dispose())
    await runtime.domain.table('published').put(ref, { owner: actor, ref, title: '本地经验', digest: draftDigest(content), revision: 1 })
    cli.mockClear()
    expect(await search.execute({ query: '本地经验' }, exec(actor))).toContain(ref)
    expect(await read.execute({ ref }, exec(actor))).toContain(content)
    expect(cli).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
  }
  expect(tools.size).toBe(0)
  wrongAccount = false
  const restarted = await boot()
  try {
    expect(restarted.ctx.imReply.accounts.size).toBe(2)
    expect(await restarted.gate.replyFor('cli_x', 'ou_a')?.({ action: 'status' })).toMatchObject({ scope: 'all' })
  } finally {
    await restarted.ctx.fiber.dispose()
  }
})

it('limits inherited tools to enabled private reply capabilities', () => {
  const { config } = harness().rt
  expect(proxyTools(config).allow).toEqual(['dm_reply', 'dm_resolve'])
  expect(proxyTools({ ...config, sharedWikiDir: '/wiki', supportSkillDir: '/skills' }).allow)
    .toEqual(['dm_reply', 'dm_resolve', 'support_skill', 'knowledge_publish', 'knowledge_search', 'knowledge_read'])
})
