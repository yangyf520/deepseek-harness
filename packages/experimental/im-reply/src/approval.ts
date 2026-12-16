/** One-shot owner approvals routed through the bot's private chat. */
import { randomUUID } from 'node:crypto'
import { h, type Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import { setApprovalPolicy, type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { CONTROL_KEY, KEY_PREFIX, type ImReplyRuntime } from './runtime.ts'

/** What one card button carries so its click can be routed back to the waiting request. */
interface CardDecision {
  id: string
  decision: 'allow' | 'deny'
}

/**
 * The owner-side card: the exact text the owner is approving plus the decision
 * buttons. `normalize` rejects a nested `<message>` — `message` is valid only as the root — so this builds the whole
 * fragment the send passes.
 */
function card(reason: string, buttons: Fragment): Fragment {
  return h('message',
    h('title', { subtitle: '点击“允许”后将以本人身份原样发出' }, '私信代答确认'),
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
  if (typeof id !== 'string' || (decision !== 'allow' && decision !== 'deny')) return undefined
  return { id, decision }
}

/** One waiting approval, including the peer it belongs to so a pause can cancel it. */
interface WaitingApproval {
  peerOu: string
  cancel: () => void
  decide: (outcome: ApprovalOutcome) => void
}

/**
 * Mount the bridge's listeners (`agent/created`, `approval/request` and `im/button`) under the plugin scope so they
 * all dispose with it.
 * @param rt - the shared runtime.
 * @returns nothing. Cancellation also releases requests waiting for publication.
 */
export function startApprovalBridge(rt: ImReplyRuntime): void {
  const { ctx, config } = rt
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
    if (record === undefined || !record.key.startsWith(KEY_PREFIX) || record.key === CONTROL_KEY) return
    if (ctx.approval.overrideOf(agent.session) === 'ask') return
    setApprovalPolicy(agent.session, 'ask')
  })

  // Only proxy sends use this answerer. Other approvals delegate to the host.
  ctx.on('approval/request', async (req, next) => {
    const record = sessions.of(req.agent.session.id)
    if (req.toolName !== 'dm_reply' || record === undefined || !record.key.startsWith(KEY_PREFIX) || record.key === CONTROL_KEY) return next()
    if (req.signal?.aborted) return 'cancelled'
    const peerOu = record.key.slice(KEY_PREFIX.length)
    const id = randomUUID()
    const buttons = h('button-group', { width: 'fill' },
      h('button', { type: 'action', id: `${KEY_PREFIX}allow:${id}`, data: JSON.stringify({ id, decision: 'allow' }), theme: 'success' }, '允许'),
      h('button', { type: 'action', id: `${KEY_PREFIX}deny:${id}`, data: JSON.stringify({ id, decision: 'deny' }), theme: 'danger' }, '拒绝'),
    )
    const reason = req.reason ?? '确认以本人身份发出这条私信？'
    // A click can beat the send receipt. Both the click and a confirmed publication are required.
    const decision = Promise.withResolvers<ApprovalOutcome>()
    const cancellation = Promise.withResolvers<ApprovalOutcome>()
    const cancel = () => { cancellation.resolve('cancelled') }
    pending.set(id, { peerOu, cancel, decide: decision.resolve })
    req.signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, config.approvalTtlSeconds * 1000)
    try {
      const publication = ctx.im.send(brandString<ImChatKey>(config.ownerChatKey), card(reason, buttons), {
        operationId: `${KEY_PREFIX}approval:${id}`,
      }).then(result => result.status, () => 'failed' as const)
      const status = await Promise.race([publication, cancellation.promise])
      if (status === 'cancelled') return 'cancelled'
      if (status !== 'confirmed') {
        rt.lastCardFailure = `send ${status}`
        ctx.logger.warn('im-reply: card delivery not confirmed: %s', status)
        return 'unavailable'
      }
      rt.lastCardFailure = ''
      return await Promise.race([cancellation.promise, decision.promise])
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', cancel)
      pending.delete(id)
    }
  }, { prepend: true })

  ctx.on('im/button', (event) => {
    // Only the owner may decide, and only while the matching request is still waiting.
    if (event.user.id !== rt.ownerOpenId || event.chat.key !== config.ownerChatKey) return
    const decision = decisionOf(event.data)
    if (decision === undefined) return
    pending.get(decision.id)?.decide(decision.decision === 'allow' ? 'allowed-once' : 'rejected')
  })

  // Any in-flight card that never gets answered must not outlive the plugin.
  ctx.effect(() => () => {
    for (const waiting of pending.values()) waiting.cancel()
    pending.clear()
  }, 'im-reply.bridge()')
}
