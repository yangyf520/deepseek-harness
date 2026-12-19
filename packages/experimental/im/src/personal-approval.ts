/** Owner approval for one private task invocation, independent of other tool policies. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { ImApi, ImSessionRecord } from './api.ts'

/**
 * Require a confirmed private card and its owner's decision before tool dispatch.
 * @param ctx - Agent scope owning the tool guard.
 * @param im - Chat delivery service.
 * @param record - Hosted personal task.
 * @param user - Owner's platform ID.
 * @param tools - Operations requiring one approval per invocation.
 * @param preview - browser action captured before issuing the card.
 * @param timeoutMs - Deadline including card delivery.
 */
export function mountPersonalApproval(
  ctx: Context, im: ImApi, record: ImSessionRecord, user: string, tools: readonly string[], timeoutMs: number,
  preview?: (token: ToolExecutionToken) => string | undefined,
): void {
  const chat = record.bindings[0]?.chat
  const requests = new WeakSet<ApprovalRequest>()
  const accepted = new WeakSet<ApprovalRequest>()
  const grants = new WeakSet<ToolExecution>()
  const pending = new Map<string, { cancel(): void; decide(answer: ApprovalOutcome): void }>()
  const denial = '未获得本次操作的本人确认。'

  ctx.tools.guard(exec => tools.includes(exec.name) && !grants.delete(exec) ? denial : undefined)
  ctx.on('tools/pre-execute', async (exec, next) => {
    const gate = await next()
    if (!tools.includes(exec.name) || gate.kind === 'deny' || gate.kind === 'cancel') return gate
    const approval = ctx.get('approval')
    if (!approval || !exec.agent || exec.agent.session.id !== record.sessionId || !chat || im.chat(chat)?.ref.type !== 'direct') {
      return { kind: 'deny', reason: denial }
    }
    const details = preview?.(exec.token)
    if (exec.name === 'personal_action' && !details) return { kind: 'deny', reason: denial }
    const digest = createHash('sha256').update(JSON.stringify(exec.arguments)).digest('hex').slice(0, 12)
    const req: ApprovalRequest = {
      agent: exec.agent, signal: exec.signal, toolName: exec.name, callId: exec.callId,
      reason: `工具：${exec.name}${details ? '\n' + details : ''}\n参数指纹：${digest}\n仅允许本次执行。若无法确认操作内容，请拒绝。`,
    }
    requests.add(req)
    const outcome = await approval.request(req)
    if (exec.signal.aborted || outcome === 'cancelled') return { kind: 'cancel' }
    if (outcome !== 'allowed-once' || !accepted.delete(req)) return { kind: 'deny', reason: denial }
    grants.add(exec)
    return gate
  }, { prepend: true })

  ctx.on('approval/request', async (req, next) => {
    if (!chat || !requests.delete(req)) return next()
    if (req.signal?.aborted) return 'cancelled'
    const id = randomUUID()
    const card = h('message', h('title', '个人任务执行确认'), h.text(req.reason ?? req.toolName),
      h('button-group', { width: 'fill' },
        h('button', { type: 'action', id: `allow:${id}`, data: id, theme: 'success' }, '允许本次'),
        h('button', { type: 'action', id: `deny:${id}`, data: id, theme: 'danger' }, '拒绝')))
    const answer = Promise.withResolvers<ApprovalOutcome>()
    const cancellation = Promise.withResolvers<'cancelled'>()
    const cancel = () => { cancellation.resolve('cancelled') }
    pending.set(id, { cancel, decide: answer.resolve })
    req.signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, timeoutMs)
    try {
      const delivery = im.send(chat, card, { operationId: `personal-approval:${id}` })
        .then(result => result.status, () => 'failed' as const)
      const status = await Promise.race([delivery, cancellation.promise])
      if (status === 'cancelled') return 'cancelled'
      if (status !== 'confirmed') return 'unavailable'
      const outcome = await Promise.race([cancellation.promise, answer.promise])
      if (outcome === 'allowed-once') accepted.add(req)
      return outcome
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', cancel)
      pending.delete(id)
    }
  }, { prepend: true })

  ctx.on('im/button', (event) => {
    if (event.user.isBot || event.user.id !== user || event.chat.key !== chat || event.chat.ref.type !== 'direct') return
    const id = event.data
    if (typeof id !== 'string') return
    if (event.id === `allow:${id}`) pending.get(id)?.decide('allowed-once')
    if (event.id === `deny:${id}`) pending.get(id)?.decide('rejected')
  })
  ctx.effect(() => () => {
    for (const entry of pending.values()) entry.cancel()
    pending.clear()
  }, 'personal-approval')
}
