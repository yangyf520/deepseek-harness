/** Exercise the real approval policy and audit events with a private chat transport. */
import { Context } from '@deepseek-ai/cordis'
import type { ToolGuard, ToolExecution, PreToolDecision } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { expect, it, onTestFinished, vi } from 'vitest'
import { mountPersonalApproval } from '../src/personal-approval.ts'

async function setup(timeout = 5000, status = 'confirmed') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ turnOpen: true }) }) } as never)
  await ctx.plugin(ApprovalService)
  const guards: ToolGuard[] = []
  ctx.provide('tools', { guard: (guard: ToolGuard) => guards.push(guard) } as never)
  const cards: string[] = []
  const send = vi.fn(async (_chat: string, _body: object, options: { operationId: string }) => {
    cards.push(options.operationId.split(':').at(-1)!)
    return { status }
  })
  const chat = { key: 'home', ref: { type: 'direct' } }
  mountPersonalApproval(ctx, { chat: () => chat, send } as never,
    { sessionId: 'task', bindings: [{ chat: chat.key }] } as never, 'owner', ['write'], timeout)
  const append = vi.fn()
  const controller = new AbortController()
  function invoke(name = 'write', gate: PreToolDecision = { kind: 'allow' }) {
    const exec: ToolExecution = {
      name, signal: controller.signal, agent: { session: { id: 'task', append } },
      callId: 'repeated', arguments: { password: 'secret-value' },
    } as never
    const result = ctx.waterfall('tools/pre-execute', exec, async () => gate)
    return { result, guard: () => guards[0]!(exec) }
  }
  function click(index: number, decision: string, user = 'owner', key = 'home') {
    const data = cards[index]
    ctx.emit('im/button', { id: `${decision}:${data}`, data, user: { id: user }, chat: { ...chat, key } } as never)
  }
  return { cards, append, send, invoke, click, controller, ctx }
}

it('binds the private owner decision to a single execution even with reused call IDs', async () => {
  const { invoke, cards, click, append, send } = await setup()
  const first = invoke()
  await vi.waitFor(() => { expect(cards).toHaveLength(1) })
  click(0, 'allow', 'intruder')
  click(0, 'allow', 'owner', 'other')
  click(0, 'deny')
  click(0, 'allow')
  await expect(first.result).resolves.toMatchObject({ kind: 'deny' })
  expect(first.guard()).toBeDefined()
  const second = invoke()
  await vi.waitFor(() => { expect(cards).toHaveLength(2) })
  click(0, 'deny')
  click(1, 'allow')
  await expect(second.result).resolves.toEqual({ kind: 'allow' })
  expect(second.guard()).toBeUndefined()
  expect(second.guard()).toBeDefined()
  expect(append).toHaveBeenCalledWith('approval/decided', expect.objectContaining({ outcome: 'allowed-once' }))
  expect(JSON.stringify([send.mock.calls, append.mock.calls])).not.toContain('secret-value')
})

it('respects upstream denial and requires a local click even when another answerer grants approval', async () => {
  const { invoke, send, ctx } = await setup()
  ctx.on('approval/request', async () => 'allowed-once', { prepend: true })
  await expect(invoke('read').result).resolves.toEqual({ kind: 'allow' })
  const deny = { kind: 'deny', reason: 'policy' } as const
  await expect(invoke('write', deny).result).resolves.toEqual(deny)
  await expect(invoke().result).resolves.toMatchObject({ kind: 'deny' })
  expect(send).not.toHaveBeenCalled()
})

it('expires an unanswered request', async () => {
  const { invoke } = await setup(10)
  await expect(invoke().result).resolves.toEqual({ kind: 'cancel' })
})

it('rejects unconfirmed delivery', async () => {
  const { invoke } = await setup(5000, 'unknown')
  await expect(invoke().result).resolves.toMatchObject({ kind: 'deny' })
})

it('ignores a late click after the caller aborts', async () => {
  const { invoke, controller, click, cards } = await setup()
  const run = invoke()
  await vi.waitFor(() => { expect(cards).toHaveLength(1) })
  controller.abort()
  click(0, 'allow')
  await expect(run.result).resolves.toEqual({ kind: 'cancel' })
  expect(run.guard()).toBeDefined()
})
