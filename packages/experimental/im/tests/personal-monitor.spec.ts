/** Audit privacy and delivery isolation for personal task notices. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { ImActivity, ImApi } from '../src/api.ts'
import { mountMonitor } from '../src/personal-monitor.ts'
import { operationId } from '../src/send.ts'
import { hostedRecord, inbound } from './support/activity-harness.ts'

function setup(progressMs?: number) {
  const ctx = new Context()
  const session = hostedRecord({ key: 'secret-route' })
  const trigger = inbound('secret-text')
  trigger.chat = { ...trigger.chat, ref: { id: 'chat', type: 'direct' } }
  const activity: ImActivity = {
    session, trigger, turn: 2, startedAt: 5, updatedAt: 10, status: 'error', error: 'secret-error',
    segments: [{ kind: 'tool', name: 'secret-tool', args: 'secret-args', callId: 'c', status: 'error' }],
  }
  const send = vi.fn<ImApi['send']>().mockResolvedValue({ status: 'confirmed' })
  const of = vi.fn<ImApi['sessions']['of']>().mockReturnValue(session)
  const info = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  mountMonitor(ctx, { sessions: { of }, send }, key => key === session.key, progressMs)
  return { ctx, activity, send, of, info, warn, trigger }
}

it('quotes only the triggering DM, draining and sanitizing notice failures', async () => {
  const { ctx, activity, send, info, warn, trigger } = setup()
  send.mockRejectedValueOnce(new Error('secret-transport'))
  ctx.emit('im/activity', activity, 'start')
  ctx.emit('im/activity', activity, 'end')
  await ctx.fiber.dispose()
  expect(send).toHaveBeenCalledWith(trigger.chat.key, expect.stringContaining('中断'), {
    quote: trigger.key, session: activity.session.sessionId, operationId: operationId(activity.session.sessionId, 'personal-notice:' + trigger.key),
  })
  expect(info).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenCalledOnce()
  expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('secret')
})

it('reports missing replies and never retries uncertain notifications', async () => {
  const { ctx, activity, send, warn } = setup()
  send.mockResolvedValueOnce({ status: 'uncertain' })
  ctx.emit('im/activity', { ...activity, status: 'done' }, 'end')
  await ctx.fiber.dispose()
  expect(send).toHaveBeenCalledOnce()
  expect(warn).toHaveBeenCalledOnce()
})

it('skips ordinary sessions, cancellations, attempted replies, groups and revoked access', async () => {
  const { ctx, activity, send, of, info } = setup()
  ctx.emit('im/activity', { ...activity, session: hostedRecord() }, 'end')
  ctx.emit('im/activity', activity, 'delta')
  expect(info).not.toHaveBeenCalled()
  ctx.emit('im/activity', { ...activity, status: 'cancelled' }, 'end')
  ctx.emit('im/activity', { ...activity, trigger: inbound('group') }, 'end')
  for (const status of ['done', 'error', 'running'] as const) {
    ctx.emit('im/activity', { ...activity, segments: [{ kind: 'tool', name: 'im_reply', status, args: '', callId: 'a' }] }, 'end')
  }
  of.mockReturnValueOnce(undefined).mockReturnValueOnce(hostedRecord({ key: activity.session.key, bindings: [] }))
  ctx.emit('im/activity', activity, 'end')
  ctx.emit('im/activity', activity, 'end')
  await ctx.fiber.dispose()
  expect(send).not.toHaveBeenCalled()
})

it('sends one delayed private notice and cancels it on reply, completion, revocation or teardown', async () => {
  vi.useFakeTimers()
  try {
    const { ctx, activity, send, of } = setup(4000)
    const running = { ...activity, status: 'running' as const }
    ctx.emit('im/activity', running, 'start')
    await vi.advanceTimersByTimeAsync(3999)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4001)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![1]).toContain('处理中')
    for (const turn of [3, 4, 5]) ctx.emit('im/activity', { ...running, turn }, 'start')
    const reply = { kind: 'tool', name: 'im_reply', args: '', callId: 'reply', status: 'running' } as const
    ctx.emit('im/activity', { ...running, turn: 3, segments: [reply] }, 'tool')
    ctx.emit('im/activity', { ...running, turn: 4, status: 'cancelled' }, 'end')
    of.mockReturnValueOnce(undefined)
    await vi.advanceTimersByTimeAsync(4000)
    ctx.emit('im/activity', { ...running, turn: 6 }, 'start')
    await ctx.fiber.dispose()
    await vi.advanceTimersByTimeAsync(4000)
    expect(send).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
