/** Exercise the IM form, one-shot approval waterfall and send gate together. */
import { Context } from '@deepseek-ai/cordis'
import { type Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import { createCardMode } from '@deepseek-ai/cordis-plugin-im-adapter-lark/src/modes/card.ts'
import { mountFakeAdapter, renderContent } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { WriteQueue } from '@deepseek-ai/dsh-im'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { startApprovalBridge } from '../src/approval.ts'
import { Config, draftDigest, imReplyDomain, type ImReplyRuntime } from '../src/runtime.ts'
import { createImReplyTool } from '../src/tools.ts'

async function review() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const backend = new MemoryStorageBackend(new MemoryMediaPool())
  ctx.provide('storage', { backend: { get: () => backend } } as never)
  const domain = await new DomainFacility(ctx, { backend: 'memory', routes: {} }).open(imReplyDomain)
  onTestFinished(() => domain.close())
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ turnOpen: true }) }) } as never)
  await ctx.plugin(ApprovalService)
  const mode = createCardMode()
  const fake = await mountFakeAdapter({ modes: { card: mode } })
  onTestFinished(() => fake.ctx.fiber.dispose())
  const chat = 'lark:cli_x|oc_owner'
  const cards: { id: string; body: string }[] = []
  ctx.provide('im', {
    chat: () => ({ ref: { type: 'direct' } }),
    sessions: { of: () => ({ key: 'im-reply:ou_a' }) },
    async send(_chat: string, body: Fragment, options?: { operationId: string }) {
      if (options) {
        const target = { chat: { id: 'oc_owner', type: 'direct' as const } }
        const rendered = await renderContent(fake.bot, body, { target, mode })
        cards.push({ id: options.operationId.split(':').at(-1)!, body: JSON.stringify(rendered.payloads) })
      }
      return { status: 'confirmed' }
    },
  } as never)
  const source = { messageId: 'om_1', senderId: 'ou_a', senderType: 'user', text: '请问怎么激活？' }
  await domain.table('whitelist').put('ou_a', { name: '甲', openId: 'ou_a' })
  await domain.table('pending').put(source.messageId, {
    peerOu: source.senderId, chatId: 'oc_a', name: '甲', sourceDigest: draftDigest(source.text), createTimeMs: Date.now(),
  })
  const sendAsUser = vi.fn(async () => ({ ok: true, messageId: 'om_sent' }))
  const rt: ImReplyRuntime = {
    ctx, domain, config: Config({ enabled: true, ownerChatKey: chat, cwd: '/tmp' }),
    ownerOpenId: 'ou_owner', lastCardFailure: '', searchFailureNotified: false, sends: new WriteQueue(),
    readSection: vi.fn(), searchSpace: vi.fn(), cancelPeerApprovals: vi.fn(),
    provider: { history: async () => [source], authStatus: async () => ({ connected: true, openId: 'ou_owner' }),
      leaksPlatformId: () => false, sendAsUser } as never,
  }
  startApprovalBridge(rt)
  const tool = createImReplyTool(rt, ctx.approval)
  const append = vi.fn<(event: string, data: { outcome?: string }) => void>()
  function click(index: number, decision: string, draft?: string, user = 'ou_owner') {
    ctx.emit('im/button', {
      user: { id: user }, chat: { key: chat, ref: { type: 'direct' } }, data: JSON.stringify({ id: cards[index]!.id, decision }), values: { draft },
    } as never)
  }
  const signal = new AbortController().signal
  const result = tool.execute({ source_message_id: source.messageId, draft_text: '请确认系统版本。' },
    { agent: { session: { id: 'a', append } }, callId: 'draft', signal } as never)
  await vi.waitFor(() => { expect(cards.length).toBe(1) })
  return { cards, sendAsUser, result, click, domain, append }
}

it('requires a new owner approval for the exact edited text and expires the old card', async () => {
  const { cards, click, result, sendAsUser, append } = await review()
  expect(cards[0]!.body).toContain('multiline_text')
  expect(cards[0]!.body).toContain('"form_action_type":"submit"')
  expect(cards[0]!.body).toContain('预览修改')
  expect(cards[0]!.body).toContain('重新拟稿')
  const draft = '请先打开设置。\n可以确认一下版本号吗？'
  click(0, 'edit', '伪造内容', 'ou_other')
  click(0, 'edit', draft)
  await vi.waitFor(() => { expect(cards.length).toBe(2) })
  expect(cards[1]!.body).toContain('请先打开设置。')
  click(0, 'allow')
  expect(sendAsUser).not.toHaveBeenCalled()
  click(1, 'allow')
  await expect(result).resolves.toMatchObject({ status: 'sent' })
  expect(append.mock.calls.map(([event, data]) => [event, data.outcome])).toEqual([
    ['approval/asked', undefined], ['approval/decided', 'rejected'],
    ['approval/asked', undefined], ['approval/decided', 'allowed-once'],
  ])
  expect(sendAsUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ peerId: 'ou_a', text: draft }), expect.anything())
})

it.each(['[待填写]', '验证码是123456', '我保证明天交付。'])('blocks unsafe edits before asking again: %s', async (text) => {
  const { cards, click, result, sendAsUser } = await review()
  click(0, 'edit', text)
  await expect(result).resolves.toEqual({ status: 'refused', reason: 'owner_review' })
  expect(sendAsUser).not.toHaveBeenCalled()
  expect(cards).toHaveLength(1)
})

it('reports a rewrite request without spending the pending source or sending the prior text', async () => {
  const { click, result, sendAsUser, domain } = await review()
  click(0, 'rewrite')
  await expect(result).resolves.toEqual({ status: 'refused', reason: 'rewrite_requested' })
  expect(sendAsUser).not.toHaveBeenCalled()
  expect(domain.table('pending').get('om_1')).toBeDefined()
})
