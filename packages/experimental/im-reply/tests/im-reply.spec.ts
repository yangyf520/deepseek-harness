/**
 * Key safety cases for private-message proxy answering: owner confirmation, one send per source, stale refusal,
 * incremental delivery, and owner-only commands.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { CliCommandExecutor } from '@deepseek-ai/dsh-cli-account'
import { createLarkHandle, type DmMessage, type DmProvider } from '@deepseek-ai/dsh-feishu'
import { WriteQueue } from '@deepseek-ai/dsh-im'
import { Context } from '@deepseek-ai/cordis'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { ImMessageEvent, ImOutcome } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  Config, type ImReplyConfig, type ImReplyDomain, type ImReplyRuntime,
  type PauseEntry, type PendingEntry, type RateEntry, type SentEntry, type WhitelistEntry, type CursorEntry,
  handleImReplyMessage, recoverInterrupted, runImReplyCommand, runSendGate, runTick,
} from '../src/runtime.ts'
import { startApprovalBridge } from '../src/approval.ts'
import { createImReplyTool, createResolveTool } from '../src/tools.ts'

const signal = new AbortController().signal

class MemoryTable<V> {
  private readonly rows = new Map<string, V>()
  get(key: string): V | undefined { return this.rows.get(key) }
  entries(): IterableIterator<[string, V]> { return this.rows.entries() }
  keys(): IterableIterator<string> { return this.rows.keys() }
  get size(): number { return this.rows.size }
  async put(key: string, value: V): Promise<void> { this.rows.set(key, value) }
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

function harness(overrides: Partial<ImReplyConfig> = {}) {
  const tables = {
    whitelist: new MemoryTable<WhitelistEntry>(),
    paused: new MemoryTable<PauseEntry>(),
    rate: new MemoryTable<RateEntry>(),
    sent: new MemoryTable<SentEntry>(),
    cursor: new MemoryTable<CursorEntry>(),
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
      async send(chat: string) { replies.push(chat); return { status: 'confirmed' } },
    },
  } as unknown as Context
  const rt: ImReplyRuntime = {
    ctx, config, domain, provider, ownerOpenId: 'ou_owner', lastCardFailure: '',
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
      peerOu: 'ou_alice', chatId: 'oc_peer', name: 'Alice', createTimeMs: 1_700_000_000_000, sequence: 1,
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

  it('ends the current exchange when the owner replies', async () => {
    const h = harness()
    await h.tables.whitelist.put('ou_alice', { openId: 'ou_alice', name: 'Alice' })
    await h.tables.pending.put('om_1', {
      peerOu: 'ou_alice', chatId: 'oc_peer', name: 'Alice', createTimeMs: 1_700_000_000_000, sequence: 1,
    })
    h.sessions.set('im-reply:ou_alice', { key: 'im-reply:ou_alice', sessionId: 'sess_a' })
    h.inbound.push(dm({ messageId: 'om_owner', senderId: 'ou_owner', sequence: 2, text: '我来回' }))
    await runTick(h.rt, signal)
    expect(h.tables.paused.size).toBe(0)
    expect(h.tables.pending.size).toBe(0)
    expect(h.stopped).toEqual(['sess_a'])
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
    const result = ctx.waterfall('approval/request', {
      agent: { session: { id: 'sess_a' } }, toolName: 'dm_reply', callId: 'c1', signal: controller.signal,
    } as never, async () => 'unavailable' as const)
    const id = send.mock.calls[0]?.[2]?.operationId?.split(':').at(-1)
    expect(id).toBeTruthy()
    const click = (user: string, chat: string, decision: string) => {
      ctx.emit('im/button', { user: { id: user }, chat: { key: chat }, data: JSON.stringify({ id, decision }) } as never)
    }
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
