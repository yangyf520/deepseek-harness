/** Exercise message identity and history parsing through the same CLI executor as account operations. */
import { Context } from '@deepseek-ai/cordis'
import { beforeEach, expect, it, onTestFinished } from 'vitest'
import { createLarkHandle, type DmProvider } from '../src/messages.ts'
import { ScriptedSubprocess } from './harness.ts'

const signal = new AbortController().signal
let provider: DmProvider
let subprocess: ScriptedSubprocess

beforeEach(async () => {
  const ctx = new Context()
  await ctx.plugin(ScriptedSubprocess)
  subprocess = ctx.subprocess as ScriptedSubprocess
  const handle = createLarkHandle(subprocess, ctx.logger, { binDir: undefined, commandTimeoutMs: 5000 })
  provider = handle.provider
  onTestFinished(async () => {
    await handle.dispose()
    await ctx.fiber.dispose()
  })
})

it('requires a verified user with an open ID for private messages', async () => {
  const user = { available: true, status: 'ready', verified: false, openId: 'ou_owner' }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ appId: 'cli_app', identities: { user } }) }) }
  expect(await provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
  user.verified = true
  expect(await provider.authStatus(signal)).toEqual({ connected: true, openId: 'ou_owner' })
  user.openId = ''
  expect(await provider.authStatus(signal)).toEqual({ connected: false, reason: 'unverified' })
})

it('reads only the requested chat and keeps user text in the correct conversation', async () => {
  const message = {
    message_id: 'om_1', chat_id: 'oc_a', sender: { id: 'ou_a', sender_type: 'user' },
    msg_type: 'text', content: JSON.stringify({ text: '确认时间' }),
  }
  subprocess.respond = (process) => { process.reply({ stdout: JSON.stringify({ data: { messages: [message] } }) }) }
  expect(await provider.history('oc_a', 1, signal)).toMatchObject([{ text: '确认时间', senderId: 'ou_a' }])
  await expect(provider.history('oc_b', 1, signal)).rejects.toThrow('Invalid Feishu chat history')
})
