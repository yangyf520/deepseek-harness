/** Personal task audit and private feedback for turns that never attempted a reply. */
import type { Context } from '@deepseek-ai/cordis'
import type { ImActivity, ImApi, ImSessions } from './api.ts'
import { operationId } from './send.ts'

/**
 * Record timing and tool counts without storing prompts, tool payloads or exception details.
 * @param ctx - IM host scope owning the subscription and pending notifications.
 * @param im - Session lookup and receipt-backed publication.
 * @param progressMs - Optional delay before a single progress update.
 * @param isPersonal - Whether the session key belongs to an active personal route.
 */
export function mountMonitor(
  ctx: Context,
  im: Pick<ImApi, 'send'> & { sessions: Pick<ImSessions, 'of'> },
  isPersonal: (key: string) => boolean,
  progressMs?: number,
): void {
  const pending = new Set<Promise<void>>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  ctx.effect(() => async () => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    await Promise.all(pending)
  })

  function notify(activity: ImActivity, progress: boolean): void {
    const { session, turn, status, trigger } = activity
    if (!trigger || trigger.chat.ref.type !== 'direct' || trigger.sender.self || trigger.via !== 'platform'
      || !isPersonal(session.key)) return
    const id = session.sessionId
    const live = im.sessions.of(id)
    if (!live || live.key !== session.key || live.bindings !== undefined && live.bindings.length !== 1) return
    const [binding] = live.bindings ?? [{ home: true, writable: true, chat: live.chat }]
    if (!binding?.home || !binding.writable || binding.chat !== trigger.chat.key) return

    const message = progress ? '任务仍在处理中，请勿重复提交。'
      : status === 'error' ? '任务执行中断，请先核对实际执行情况，避免重复操作。'
        : '任务结束，但未能返回结果。请先核对实际执行情况，避免重复操作。'
    const prefix = progress ? 'personal-progress:' : 'personal-notice:'
    const notice = im.send(binding.chat, message, {
      session: id, quote: trigger.key, operationId: operationId(id, prefix + trigger.key),
    }).then((result) => {
      if (result.status !== 'confirmed') ctx.logger.warn('Personal task %s turn %d notice=%s', id, turn, result.status)
    }, () => {
      ctx.logger.warn('Personal task %s turn %d notice failed', id, turn)
    })
    pending.add(notice)
    void notice.finally(() => pending.delete(notice))
  }

  ctx.on('im/activity', (activity, change) => {
    const { session, turn, status } = activity
    if (change === 'delta' || !isPersonal(session.key)) return
    const id = session.sessionId
    const key = `${id}:${turn}`
    const tools = activity.segments.filter(segment => segment.kind === 'tool')
    const attempted = tools.some(tool => ['im_reply', 'im_send', 'im_send_file'].includes(tool.name))
    if (change === 'end' || attempted) {
      clearTimeout(timers.get(key))
      timers.delete(key)
    }
    if (change === 'start') {
      ctx.logger.info('Personal task %s turn %d started', id, turn)
      if (progressMs && !attempted && !timers.has(key)) {
        timers.set(key, setTimeout(() => {
          timers.delete(key)
          notify(activity, true)
        }, progressMs))
      }
    }
    if (change !== 'end') return
    const failed = tools.filter(tool => tool.status === 'error').length
    ctx.logger.info('Personal task %s turn %d status=%s ms=%d tools=%d errors=%d publicationAttempted=%s',
      id, turn, status, activity.updatedAt - activity.startedAt, tools.length, failed, attempted)
    if (!attempted && status !== 'cancelled') notify(activity, false)
  })
}
