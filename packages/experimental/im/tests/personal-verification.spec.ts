/** Personal task publication through the native tool pipeline. */
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterAll, expect, it, onTestFinished } from 'vitest'
import { mountVerification, validateVerification, verificationDomain, Verification, VERIFICATION_FAILURE } from '../src/personal-verification.ts'
import { boot, cleanRoots } from './support/sessions-harness.ts'

afterAll(cleanRoots)

const config = Verification({ mutations: ['edit'], acceptance: 'test', review: 'audit' })
const names = ['edit', 'test', 'audit', 'im_reply', 'im_send', 'im_send_file']

async function setup(pool?: Awaited<ReturnType<typeof boot>>['pool'], key = 'owner') {
  const harness = await boot(pool ? { pool } : {})
  const journal = await harness.ctx.storageDomain.open(verificationDomain)
  const table = journal.table('pending')
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await journal.close()
    await harness.close()
  }
  onTestFinished(close)
  const executed: string[] = []
  const { ctx } = harness
  const verdict = { passed: true, approved: true, status: 'confirmed' }
  const gate = Promise.withResolvers<undefined>()
  const entered = Promise.withResolvers<undefined>()
  let hold = false
  for (const name of names) {
    ctx.tools.register({
      name, description: name,
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      output: {
        schema: { type: 'object', properties: { passed: { type: 'boolean' }, approved: { type: 'boolean' }, status: { type: 'string' } } },
        render: () => [{ type: 'text', text: 'success' }],
      },
      execute: async () => {
        executed.push(name)
        if (hold) {
          entered.resolve(undefined)
          await gate.promise
        }
        return { ...verdict }
      },
    })
  }
  mountVerification(ctx, config, table, key)
  let id = 0
  const run = async (name: string, text = '已完成') => {
    const result = await executeToolFixture(ctx, {
      name, arguments: { text }, callId: ToolCallId(String(++id)), signal: new AbortController().signal,
    })
    return !result.isError
  }
  return {
    run, verdict, executed, close, pool: harness.pool, table,
    hold: () => { hold = true }, entered: entered.promise, release: () => { gate.resolve(undefined) },
  }
}

it('requires allowed distinct check tools and bounded retries', () => {
  expect(config.maxAttempts).toBe(3)
  validateVerification(config, names)
  expect(() => { validateVerification(config, ['edit']) }).toThrow()
  expect(() => { validateVerification({ ...config, review: 'test' }, names) }).toThrow()
  expect(() => { validateVerification({ ...config, acceptance: 'bash' }, [...names, 'bash']) }).toThrow()
  for (const review of ['stagehand_act', 'browser_click', 'mcp__playwright-mcp__browser_click', 'mcp__chrome-devtools-mcp__click']) {
    expect(() => { validateVerification({ ...config, review }, [...names, review]) }).toThrow()
  }
  expect(() => Verification({ ...config, maxAttempts: 0 })).toThrow()
})

it('requires ordered checks for the latest change and only permits an explicit failure before then', async () => {
  const { run } = await setup()
  expect(await run('im_reply')).toBe(true)
  expect(await run('edit')).toBe(true)
  for (const tool of ['audit', 'im_send', 'im_send_file', 'im_reply']) expect(await run(tool)).toBe(false)
  expect(await run('im_reply', VERIFICATION_FAILURE)).toBe(true)
  expect(await run('test')).toBe(true)
  expect(await run('edit')).toBe(true)
  expect(await run('audit')).toBe(false)
  expect(await run('test')).toBe(true)
  expect(await run('audit')).toBe(true)
  expect(await run('im_reply')).toBe(true)
})

it('counts failed verdicts even when the tool renders success', async () => {
  const { run, verdict } = await setup()
  await run('edit')
  verdict.approved = false
  expect(await run('test')).toBe(true)
  expect(await run('audit')).toBe(true)
  expect(await run('audit')).toBe(false)
  verdict.passed = false
  expect(await run('test')).toBe(true)
  expect(await run('test')).toBe(true)
  for (const tool of ['edit', 'test', 'audit', 'im_reply']) expect(await run(tool)).toBe(false)
  expect(await run('im_reply', VERIFICATION_FAILURE)).toBe(true)
})

it('keeps a mutation reserved when overlapping calls settle as denials', async () => {
  const { run, hold, entered, release } = await setup()
  hold()
  const pending = run('edit')
  await entered
  try {
    expect(await run('test')).toBe(false)
    expect(await run('im_reply')).toBe(false)
  } finally {
    release()
  }
  expect(await pending).toBe(true)
  expect(await run('test')).toBe(true)
})

it('reopens a pending change without replaying it or trusting a partial check', async () => {
  const first = await setup()
  expect(await first.run('edit')).toBe(true)
  expect(await first.run('test')).toBe(true)
  await first.close()
  const other = await setup(first.pool, 'other')
  expect(await other.run('im_reply')).toBe(true)
  await other.close()
  const resumed = await setup(first.pool)
  for (const tool of ['edit', 'im_reply', 'audit']) expect(await resumed.run(tool)).toBe(false)
  expect(resumed.executed).toEqual([])
  expect(await resumed.run('im_reply', VERIFICATION_FAILURE)).toBe(true)
  await resumed.close()
  const retry = await setup(first.pool)
  expect(await retry.run('edit')).toBe(false)
  expect(await retry.run('test')).toBe(true)
  expect(await retry.run('audit')).toBe(true)
  expect(await retry.run('edit')).toBe(false)
  expect(await retry.run('im_reply')).toBe(true)
  await retry.close()
  const finished = await setup(first.pool)
  expect(await finished.run('im_reply')).toBe(true)
  expect(await finished.run('edit')).toBe(true)
})

it('stops before dispatch if the write-ahead record cannot be saved', async () => {
  const task = await setup()
  task.pool.failNextWrites = 1
  expect(await task.run('edit')).toBe(false)
  expect(task.executed).toEqual([])
  expect(await task.run('im_reply')).toBe(false)
})

it.each(['failed', 'uncertain', 'partial'])('retains the verified marker for a %s reply across restart', async (status) => {
  const task = await setup()
  for (const tool of ['edit', 'test', 'audit']) expect(await task.run(tool)).toBe(true)
  task.verdict.status = status
  expect(await task.run('im_reply')).toBe(true)
  expect(await task.run('edit')).toBe(false)
  await task.close()
  const resumed = await setup(task.pool)
  expect(await resumed.run('edit')).toBe(false)
  expect(await resumed.run('im_reply')).toBe(false)
})

it('preserves the marker if storage fails after confirmed publication', async () => {
  const task = await setup()
  await task.run('edit')
  await task.run('test')
  await task.run('audit')
  task.pool.failNextWrites = 1
  expect(await task.run('im_reply')).toBe(false)
  expect(task.executed).toEqual(['edit', 'test', 'audit', 'im_reply'])
  expect(await task.run('edit')).toBe(false)
  expect(task.table.get('owner')).toBe(true)
})
