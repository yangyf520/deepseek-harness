/** One-shot owner approvals routed through the bot's private chat. */
import { randomUUID } from 'node:crypto'
import { h, type Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import { setApprovalPolicy, type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { KEY_PREFIX, type ImReplyRuntime } from './runtime.ts'

type Revision = 'rewrite' | { text: string }

/** Only a rejected approval can carry an owner revision back to its local draft tool. */
export interface DraftQuestion extends ApprovalRequest {
  readonly revision?: { draft: string; request?: Revision }
}

/** What one card button carries so its click can be routed back to the waiting request. */
interface CardDecision {
  id: string
  decision: 'allow' | 'deny' | 'rewrite' | 'edit'
}

/**
 * The owner-side card: the exact text the owner is approving plus the decision
 * buttons. `normalize` rejects a nested `<message>` — `message` is valid only as the root — so this builds the whole
 * fragment the send passes.
 */
function card(reason: string, buttons: Fragment, publish: boolean): Fragment {
  return h('message',
    publish ? h('title', { subtitle: '允许后写入共享知识库' }, '知识发布确认') : h('title', { subtitle: '仅发送下方正文，拒绝后可自行回复' }, '私信代答确认'),
    h.text(reason),
    buttons,
  )
}

/** Whether the click payload names a live card decision this bridge minted. */
function decisionOf(data: unknown): CardDecision | undefined {
  if (typeof data !== 'string') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch (_notJson) { return undefined }
  if (parsed === null || typeof parsed !== 'object') return undefined
  if (!('id' in parsed) || !('decision' in parsed)) return undefined
  const id = parsed.id
  const decision = parsed.decision
  if (typeof id !== 'string' || (decision !== 'allow' && decision !== 'deny' && decision !== 'edit' && decision !== 'rewrite')) return undefined
  return { id, decision }
}

/** One waiting approval, including the peer it belongs to so a pause can cancel it. */
interface WaitingApproval {
  peerOu: string
  cancel: () => void
  decide: (outcome: ApprovalOutcome | Revision) => void
}

/**
 * Mount the bridge's listeners (`agent/created`, `approval/request` and `im/button`) under the plugin scope so they
 * all dispose with it.
 * @param rt - the shared runtime.
 * @returns nothing. Cancellation also releases requests waiting for publication.
 */
export function startApprovalBridge(rt: ImReplyRuntime): void {
  const { ctx, config } = rt
  const prefix = rt.prefix ?? KEY_PREFIX
  /** Waiting requests keyed by bridge id; the value settles the approval waterfall. */
  const pending = new Map<string, WaitingApproval>()
  const sessions = ctx.im.sessions

  rt.cancelPeerApprovals = (peerOu: string): void => {
    for (const waiting of pending.values()) {
      if (waiting.peerOu === peerOu) waiting.cancel()
    }
  }

  // The interactive owner chat must be able to answer even if the host preset defaults to never.
  ctx.on('agent/created', ({ agent }) => {
    const record = sessions.of(agent.session.id)
    if (record === undefined || !record.key.startsWith(prefix) || record.key === prefix + 'control') return
    if (ctx.approval.overrideOf(agent.session) === 'ask') return
    setApprovalPolicy(agent.session, 'ask')
  })

  // The owner decides separately on a direct reply and a shared Wiki publication.
  ctx.on('approval/request', async (req: DraftQuestion, next) => {
    const record = sessions.of(req.agent.session.id)
    const publish = req.toolName === 'knowledge_publish'
    if ((!publish && req.toolName !== 'dm_reply') || !record?.key.startsWith(prefix) || record.key === prefix + 'control') return next()
    if (req.signal?.aborted) return 'cancelled'
    const chat = brandString<ImChatKey>(config.ownerChatKey)
    if (!rt.ownerOpenId || ctx.im.chat(chat)?.ref.type !== 'direct') {
      rt.lastCardFailure = '审批私聊不可用，请检查本人身份和机器人私聊绑定。'
      return 'unavailable'
    }
    const peerOu = record.key.slice(prefix.length)
    const id = randomUUID()
    const revision = publish ? undefined : req.revision
    const actions = h('button-group', { width: 'fill' },
      h('button', { type: 'action', id: `${prefix}allow:${id}`, data: JSON.stringify({ id, decision: 'allow' }), theme: 'success' }, publish ? '允许' : '确认发送'),
      ...revision ? [h('button', { type: 'action', id: `${prefix}rewrite:${id}`, data: JSON.stringify({ id, decision: 'rewrite' }) }, '重新拟稿')] : [],
      h('button', { type: 'action', id: `${prefix}deny:${id}`, data: JSON.stringify({ id, decision: 'deny' }), theme: 'danger' }, '拒绝'),
    )
    const buttons = revision ? [actions, h('details', h('summary', '修改正文并重新确认'),
      h('form', { name: 'revision' },
        h('input', { name: 'draft', type: 'multiline', value: revision.draft, required: true,
          label: '修改后请先预览，再到新卡片确认发送。上方按钮仅确认原稿。' }),
        h('button', { type: 'submit', id: `${prefix}edit:${id}`, data: JSON.stringify({ id, decision: 'edit' }) }, '预览修改')))] : actions
    const reason = req.reason ?? '确认以本人身份发出这条私信？'
    // A click can beat the send receipt. Both the click and a confirmed publication are required.
    const decision = Promise.withResolvers<ApprovalOutcome | Revision>()
    const cancellation = Promise.withResolvers<ApprovalOutcome>()
    const cancel = () => { cancellation.resolve('cancelled') }
    pending.set(id, { peerOu, cancel, decide: decision.resolve })
    req.signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, config.approvalTtlSeconds * 1000)
    try {
      const publication = ctx.im.send(chat, card(reason, buttons, publish), {
        operationId: `${prefix}approval:${id}`,
      }).then(result => result.status, () => 'failed' as const)
      const status = await Promise.race([publication, cancellation.promise])
      if (status === 'cancelled') return 'cancelled'
      if (status !== 'confirmed') {
        rt.lastCardFailure = `send ${status}`
        ctx.logger.warn('im-reply: card delivery not confirmed: %s', status)
        return 'unavailable'
      }
      rt.lastCardFailure = ''
      const answer = await Promise.race([cancellation.promise, decision.promise])
      if (answer !== 'rewrite' && typeof answer === 'string') return answer
      if (revision) revision.request = answer
      return 'rejected'
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', cancel)
      pending.delete(id)
    }
  }, { prepend: true })

  ctx.on('im/button', (event) => {
    // Only the owner may decide, and only while the matching request is still waiting.
    if (event.user.isBot || event.chat.ref.type !== 'direct' || event.user.id !== rt.ownerOpenId || event.chat.key !== config.ownerChatKey) return
    const decision = decisionOf(event.data)
    if (decision === undefined) return
    const waiting = pending.get(decision.id)
    if (!waiting) return
    if (decision.decision === 'edit') {
      const text = event.values?.draft
      if (typeof text === 'string') waiting.decide({ text })
    } else if (decision.decision === 'rewrite') waiting.decide('rewrite')
    else waiting.decide(decision.decision === 'allow' ? 'allowed-once' : 'rejected')
  })

  // Any in-flight card that never gets answered must not outlive the plugin.
  ctx.effect(() => () => {
    for (const waiting of pending.values()) waiting.cancel()
    pending.clear()
  }, 'im-reply.bridge()')
}
