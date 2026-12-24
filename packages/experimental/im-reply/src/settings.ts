/** Authenticated personal consent, device login and polling lifecycle. */
import type {} from '@deepseek-ai/dsh-host-auth-gate'
import type { LarkHandle } from '@deepseek-ai/dsh-feishu'
import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import { WriteQueue } from '@deepseek-ai/dsh-im'
import { z } from 'zod'
import { KEY_PREFIX, recoverInterrupted, startPolling, stopPeerWork, type ImReplyRuntime, type Preferences } from './runtime.ts'

/** Validate settings commands before allocating a personal account. */
export const settingsRequest = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['status', 'poll', 'enable', 'disable', 'login', 'logout', 'authorize', 'documents']), consent: z.boolean().optional() }),
  z.object({ action: z.literal('search'), query: z.string().trim().min(1).max(80) }),
  z.object({ action: z.literal('scope'), scope: z.enum(['selected', 'except', 'all']), consent: z.boolean() }),
  z.object({ action: z.enum(['add', 'remove']), scope: z.enum(['selected', 'except']), openId: z.string() }),
])

/**
 * Restore one user's consent and register the settings handler under the same Feishu app and open ID.
 * @param rt - isolated owner runtime.
 * @param lark - dedicated user profile.
 * @param app - OAuth and IM app ID.
 * @param ensure - create the control session once the owner has addressed the bot.
 * @returns the same validated settings handler used for enrollment.
 */
export async function manage(rt: ImReplyRuntime, lark: LarkHandle, app: string,
  ensure: (runtime: ImReplyRuntime) => Promise<void>): Promise<(input: unknown) => Promise<unknown>> {
  const { ctx, config, domain, ownerOpenId: owner } = rt
  const settings = domain.table('settings')
  const selected = domain.table('whitelist')
  const queue = new WriteQueue()
  const lifetime = new AbortController()
  const signal = lifetime.signal
  let prefs: Preferences = settings.get('owner') ?? {
    enabled: false, scope: 'selected', excluded: [], since: 0, owner, chat: '',
  }
  const botId = 'lark:' + app
  const bot = (status = ctx.im.status()) => status.bots.find(item => item.id === botId && item.status === Status.ONLINE)
  const validChat = (key: string) => key.startsWith(botId + '|oc_')
  let binding: 'offline' | 'blocked' | 'manual' | 'ready' = 'offline'
  let recovering = prefs.enabled && Boolean(prefs.chat)
  if (prefs.owner !== owner || (prefs.chat && !validChat(prefs.chat))) throw new Error('Invalid personal reply binding')
  rt.preferences = prefs
  config.ownerChatKey = prefs.chat
  let flow: AbortController | undefined
  let flowEnables = false
  let resumeEnable = false
  let link = ''
  let issue: Awaited<ReturnType<LarkHandle['login']>> | undefined
  let failed = false
  let choices: Preferences['excluded'] = []
  let account = ''
  let documents = false
  const local = process.env.DSH_MULTI_TENANT === 'false'
  const root = () => local ? config.cwd : ctx.get('authIdentity')?.replyRoot(app, owner)
  rt.ownsSpace = () => root() === config.cwd

  async function verify(): Promise<boolean> {
    const auth = await lark.provider.authStatus(signal, 'replies')
    if (auth.connected && auth.contacts === false) issue = { reason: 'optional', missing: ['contact:user:search'] }
    if (auth.connected && auth.contacts && issue?.reason === 'optional') issue = undefined
    documents = auth.connected && auth.openId === owner && auth.documents === true
    account = auth.connected && auth.openId === owner && auth.replies !== false ? auth.userName || owner : ''
    if (account && (issue?.reason === 'required' || issue?.reason === 'account')) issue = undefined
    if (!account) {
      const identity = await lark.provider.authStatus(signal, 'identity')
      if (identity.connected && identity.openId !== owner) issue = { reason: 'account', missing: [] }
      else if (identity.connected && identity.openId === owner && identity.replies === false) {
        issue = { reason: 'required', missing: identity.missing ?? [] }
      }
    }
    if (!account || issue?.missing.includes('contact:user:search')) choices = []
    return Boolean(account)
  }

  async function stop(): Promise<void> {
    config.enabled = false
    await rt.stopPolling?.()
    delete rt.stopPolling
    await rt.sends.drain()
    const peers = new Set([...domain.table('pending').entries()].map(([, row]) => row.peerOu))
    for (const peer of peers) await stopPeerWork(rt, peer)
  }

  async function save(next: Preferences): Promise<void> {
    await settings.put('owner', next)
    rt.preferences = prefs = next
    config.ownerChatKey = prefs.chat
  }

  async function start(): Promise<void> {
    if (!prefs.enabled || config.enabled || !account || signal.aborted) return
    const cwd = root()
    if (!cwd) return
    const status = ctx.im.status()
    const connected = bot(status)
    if (!connected) { binding = 'offline'; return }
    if (binding === 'blocked') return
    let id = prefs.chat.slice(botId.length + 1)
    if (!id) {
      const chats = new Set<string>()
      for (const { key } of status.recent) {
        const message = ctx.im.history.get(key)
        if (message?.via === 'platform' && !message.sender.self && message.sender.id === owner
          && message.chat.ref.type === 'direct' && validChat(message.chat.key)) chats.add(message.chat.ref.id)
      }
      if (chats.size === 1) id = chats.values().next().value ?? ''
      else if (binding !== 'manual') {
        try {
          if (connected) id = await lark.approvalChat(connected.sid.slice(connected.platform.length + 1), signal) ?? ''
        } catch (error) {
          signal.throwIfAborted()
          ctx.logger.warn('im-reply: approval chat lookup failed: %s', error instanceof Error ? error.name : 'unknown')
        }
      }
      if (!id) { binding = 'manual'; return }
    }
    const chat = await ctx.im.intake.admitDirect(botId, owner, id)
    if (!chat) { binding = 'blocked'; return }
    if (!prefs.chat) await save({ ...prefs, chat })
    config.cwd = cwd
    const resume = async (verifiedRoot: string) => {
      if (verifiedRoot !== cwd) return
      await ensure(rt)
      signal.throwIfAborted()
      if (!bot() || !rt.ownsSpace?.()) return
      if (recovering) {
        recovering = false
        await recoverInterrupted(rt)
      }
      binding = 'ready'
      config.enabled = true
      startPolling(rt)
    }
    if (local) return resume(cwd)
    let started: Promise<void> | undefined
    ctx.get('authIdentity')?.replyRoot(app, owner, (verified) => { started = resume(verified) })
    await started
  }

  function cancel(): void {
    flow?.abort()
    flow = undefined
    resumeEnable = false
    link = ''
    issue = undefined
    failed = false
  }

  async function settleLogin(
    current: AbortController,
    enable: boolean,
    feature: 'documents' | 'replies',
    result: Awaited<ReturnType<LarkHandle['login']>>,
  ): Promise<void> {
    if (flow !== current) return
    if (result) issue = result
    const verified = await verify()
    if (flow !== current) return
    if (result && result.reason !== 'optional' && !verified) { failed = true; return }
    if (feature === 'documents') {
      failed = !documents
      if (verified) await start()
      return
    }
    if (!verified) { failed = true; return }
    failed = false
    resumeEnable = false
    if (enable) {
      await save({ ...prefs, enabled: true, since: Date.now() })
      await start()
    }
  }

  function login(enable: boolean, feature: 'documents' | 'replies' = 'replies'): void {
    const current = new AbortController()
    flow = current
    flowEnables = enable
    resumeEnable = enable
    void lark.login((url) => { if (flow === current) link = url }, current.signal, feature)
      .then(result => queue.run(() => settleLogin(current, enable, feature, result)))
      .catch(() => queue.run(() => settleLogin(current, enable, feature, undefined)))
      .finally(() => {
        if (flow === current) { flow = undefined; link = '' }
      })
  }

  rt.bindOwner = key => queue.run(async () => {
    if (!root() || !validChat(key) || prefs.chat || !prefs.enabled || !await verify()) return
    await save({ ...prefs, chat: key })
    await start()
  })

  const handle = (input: unknown) => queue.run(async () => {
    signal.throwIfAborted()
    const command = settingsRequest.parse(input)
    const action = command.action
    if (action !== 'disable' && action !== 'logout' && !root()) throw new Error('Missing personal space')
    if (flow && (action === 'scope' || action === 'add' || action === 'remove')) throw new Error('Authorization in progress')
    if (action === 'documents') {
      if (flow) throw new Error('Authorization in progress')
      await verify()
      if (!documents) {
        cancel()
        await stop()
        account = ''
        login(false, 'documents')
      }
    } else if (action === 'enable' || action === 'login' || action === 'authorize' || action === 'disable' || action === 'logout') {
      const enabled = action === 'enable' || action === 'login'
      if (enabled && prefs.scope !== 'selected' && !command.consent) throw new Error('Consent required')
      cancel()
      binding = 'offline'
      choices = []
      await stop()
      await save({ ...prefs, enabled: false, since: Date.now() })
      if (action === 'logout') {
        await lark.logout(signal)
        account = ''
        documents = false
      } else if (action === 'authorize') {
        account = ''
        login(false)
      } else if (enabled) {
        if (action === 'login' || !await verify()) { account = ''; login(true) }
        else {
          await save({ ...prefs, enabled: true, since: Date.now() })
          await start()
        }
      }
    } else if (command.action === 'scope') {
      if (command.scope !== 'selected' && !command.consent) throw new Error('Consent required')
      await stop()
      await save({ ...prefs, scope: command.scope, since: Date.now() })
      await start()
    } else if (command.action === 'search') {
      choices = []
      if (flow || !await verify() || issue?.missing.includes('contact:user:search')) throw new Error('Sign in first')
      choices = await lark.contacts(command.query, signal)
    } else if (command.action === 'add' || command.action === 'remove') {
      if (command.scope === 'selected' && prefs.scope !== 'selected') throw new Error('Scope changed')
      if (command.action === 'add' && !await verify()) throw new Error('Sign in first')
      const id = command.openId
      const contact = choices.find(item => item.openId === id)
      if (command.action === 'add' && !contact) throw new Error('Search again')
      await stop()
      const excluded = prefs.excluded.filter(item => item.openId !== id)
      if (command.scope === 'selected') {
        if (command.action === 'add' && contact) await selected.put(id, contact)
        else await selected.delete(id)
      } else if (command.action === 'add' && contact) excluded.push(contact)
      await save({ ...prefs, excluded: command.scope === 'except' ? excluded : prefs.excluded, since: Date.now() })
      await start()
    } else if (!flow) {
      if (action === 'status' && !config.enabled) binding = 'offline'
      const verified = await verify()
      if (verified) {
        failed = false
        if (resumeEnable && !prefs.enabled) {
          await save({ ...prefs, enabled: true, since: Date.now() })
        }
        resumeEnable = false
        await start()
      } else if (config.enabled) await stop()
    }
    const draftFailed = [...domain.table('pending').entries()].some(([id, peer]) => {
      const session = ctx.im.sessions.deliveredTo((rt.prefix ?? KEY_PREFIX) + peer.peerOu, id)
      const activity = session && ctx.im.activity.current(session)
      return activity && activity.status !== 'running'
    })
    return {
      draftFailed, issue, enabled: prefs.enabled || Boolean(flow && flowEnables), running: config.enabled, account,
      pending: Boolean(flow), link, failed, documents,
      binding, bound: Boolean(prefs.chat), scope: prefs.scope === 'except' ? 'all' : prefs.scope, excluded: prefs.excluded,
      degraded: rt.searchFailureNotified || Boolean(rt.syncFailed || rt.lastCardFailure || rt.deliveryFailed),
      contacts: prefs.scope === 'selected' ? [...selected.entries()].map(([, value]) => value) : [],
      results: action === 'search' ? choices : [],
    }
  })
  ctx.effect(() => () => {
    lifetime.abort()
    cancel()
    return queue.drain()
  }, 'im-reply.personal()')
  await ctx.inject(local ? ['authIdentity'] : ['authIdentity', 'tenantScope'], async (scoped) => {
    const identity = scoped.authIdentity
    if (!identity) throw new Error('Identity unavailable')
    scoped.effect(() => () => {
      cancel()
      return queue.run(stop)
    }, 'im-reply.suspend()')
    scoped.effect(() => identity.registerReply(app, owner, handle), 'im-reply.settings()')
    scoped.effect(() => identity.registerDirectory(app, owner, () => lark.directory(
      AbortSignal.any([signal, AbortSignal.timeout(config.commandTimeoutMs)]),
    )), 'im-reply.directory()')
    const sync = () => queue.run(async () => {
      if (!prefs.enabled || signal.aborted) return
      if (!bot() || !root()) {
        binding = 'offline'
        if (config.enabled) await stop()
        return
      }
      if (config.enabled) return
      binding = 'offline'
      if (await verify()) await start()
    })
    const changed = (id: string) => {
      if (id !== botId || !prefs.enabled) return
      void sync().catch((error: unknown) => {
        if (!signal.aborted) ctx.logger.warn('im-reply: bot state update failed: %s', error instanceof Error ? error.name : 'unknown')
      })
    }
    scoped.on('login-updated', (session) => { changed(session.bot.id) })
    scoped.on('login-removed', (session) => { changed(session.bot.id) })
    await sync()
  })
  return handle
}
