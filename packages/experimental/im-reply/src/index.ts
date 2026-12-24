/**
 * Each approved account has its own storage domain, CLI profile, session prefix and agent preset.
 * Without webOwners the plugin preserves the standalone CLI account and owner command panel.
 * @module @deepseek-ai/dsh-im-reply
 */
import pLimit from 'p-limit'
import { manage, settingsRequest } from './settings.ts'
import { tenantKnowledgeTools } from './knowledge.ts'
import { isAbsolute } from 'node:path'
import { createLarkHandle } from '@deepseek-ai/dsh-feishu'
import { startApprovalBridge } from './approval.ts'
import { type ImChatKey, WriteQueue } from '@deepseek-ai/dsh-im'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-subprocess'
import {
  KEY_PREFIX, replyModel, accountKey, draftDigest, imReplyDomain, proxyTools, registerCommands, authReport, recoverInterrupted,
  startCommandListener, startPolling, type ImReplyConfig, type ImReplyRuntime,
} from './runtime.ts'

export { Config, type ImReplyConfig } from './runtime.ts'

/** Plugin name. */
export const name = 'im-reply'
/** Durable storage, the IM host, the command registry, the agent-preset registry, the subprocess runtime, and approval. */
export const inject = ['storageDomain', 'im', 'commands', 'agentPresets', 'subprocess', 'approval']

/**
 * Open the owner-chat control session so `/stop` and `/status` have a home binding before any peer is drafted.
 * @param rt - the shared runtime.
 * @returns resolution after the control session record exists.
 */
async function ensureControlSession(rt: ImReplyRuntime): Promise<void> {
  await rt.ctx.im.sessions.ensure({
    key: (rt.prefix ?? KEY_PREFIX) + 'control',
    owner: 'im-reply',
    composition: {
      agentPreset: rt.config.agentPreset,
      cwd: rt.config.cwd,
      ...replyModel(rt),
      restrict: proxyTools(rt.config),
    },
    bindings: [{ chat: brandString<ImChatKey>(rt.config.ownerChatKey), writable: true, home: true }],
  })
}

/**
 * Mount private-message proxy answering: open the domain once, build the provider over the connector-managed
 * lark-cli, resolve the owner from the signed-in CLI account, share the runtime, register the drafting preset, and
 * start the poller, approval bridge, and command panel.
 * @param ctx - host context carrying the injected services.
 * @param config - resolved operator configuration.
 * @returns resolution once the domain is open and the preset is registered; every registration disposes with the scope.
 * @throws when enabled but the CLI account carries no verified user identity: without an owner there is nothing to
 *   proxy, and a silent start would answer from an unknown identity.
 */
export async function apply(ctx: Context, config: ImReplyConfig): Promise<void> {
  if (Boolean(config.provider) !== Boolean(config.model)) throw new Error('代答提供商和模型需要同时配置或同时省略')
  if (!config.webOwners.length && !config.ownerChatKey) throw new Error('单租户模式需要配置 ownerChatKey')
  for (const dir of [config.sharedWikiDir, config.supportSkillDir]) {
    if (dir && !isAbsolute(dir)) throw new Error('私信共享 Wiki 和技能目录需要绝对路径')
  }
  const accounts = new Map<string, ImReplyRuntime>()
  if (!config.webOwners.length) {
    ctx.provide('imReply', { accounts })
    await mount(ctx, config, accounts)
    return
  }
  const configuredAppId = /^lark:(cli_[a-zA-Z0-9_-]+)\|auto$/u.exec(config.ownerChatKey)?.[1]
  const detectedAppId = ctx.im.status().bots.find(bot => bot.id.startsWith('lark:cli_'))?.id.match(/^lark:(cli_[a-zA-Z0-9_-]+)\|/u)?.[1]
  // The Web OAuth flow can provide user grants without loading the Feishu bot
  // connector. Reuse the configured OAuth app id in that mode so the tenant
  // account can mount from auth-gate's replyGrant.
  const appId = configuredAppId ?? detectedAppId ?? process.env.OAUTH_APP_ID
  const local = process.env.DSH_MULTI_TENANT === 'false'
  const selfService = config.webOwners.length === 1 && config.webOwners[0] === '*'
  if (!appId || !config.enabled || (local && (selfService || config.webOwners.length > 1))
    || new Set(config.webOwners).size !== config.webOwners.length
    || (!selfService && config.webOwners.some(owner => !ownerId.safeParse(owner).success))) {
    throw new Error('个人代答需要 enabled、唯一的飞书用户和 lark:应用ID|auto。自助开通仅支持多租户。')
  }
  ctx.provide('imReply', { accounts, appId })
  const poll = pLimit(config.accountConcurrency)
  const open = async (owner: string) => {
    const id = accountKey(appId, owner)
    return mount(ctx, { ...config, enabled: false, agentPreset: config.agentPreset + '-' + id }, accounts, { appId, owner, id, poll })
  }
  if (!local) {
    ctx.inject(['tools', 'authIdentity', 'tenantScope'], (scope) => {
      for (const tool of tenantKnowledgeTools(scope, config.knowledgeMaxChars, true)) scope.tools.register(tool)
    })
    const dispose = await ctx.agentPresets.register({
      id: config.agentPreset + '-knowledge', name: '知识问答',
      description: '使用当前账号已授权的共享知识。',
      plugins: [{ name: '@deepseek-ai/dsh-im-reply/knowledge', config: { ownerOpenId: '*', includeShared: true } }],
    })
    ctx.effect(() => dispose, 'im-reply.knowledgePreset()')
  }
  if (!selfService) {
    for (const owner of config.webOwners) await open(owner)
    return
  }
  const registry = await ctx.storageDomain.open(defineDomain({
    name: 'im_reply_users_' + draftDigest(appId).slice(0, 32), version: 1, tables: { owners: domainTable(ownerId) },
  }))
  ctx.effect(() => () => registry.close(), 'im-reply.registry()')
  const owners = registry.table('owners')
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const enrollment = new WriteQueue()
  const restore = async (owner: string) => {
    const handle = await open(owner)
    if (!handle) throw new Error('Missing personal settings')
    handlers.set(owner, handle)
    return handle
  }
  for (const [, owner] of owners.entries()) await restore(owner)
  await ctx.inject(['authIdentity', 'tenantScope'], (scoped) => {
    const identity = scoped.authIdentity
    if (!identity) throw new Error('Missing login identity')
    scoped.effect(() => identity.registerEnrollment(appId, async (owner, input) => {
      ownerId.parse(owner)
      settingsRequest.parse(input)
      const handle = await enrollment.run(async () => {
        if (!identity.replyRoot(appId, owner)) throw new Error('Missing personal space')
        const existing = handlers.get(owner)
        if (existing) return existing
        await owners.put(owner, owner)
        return restore(owner)
      })
      return handle(input)
    }), 'im-reply.enroll()')
  })
  ctx.effect(() => () => enrollment.drain(), 'im-reply.enrollmentQueue()')
}

const ownerId = z.string().regex(/^ou_[a-zA-Z0-9_-]+$/u)

/** Mount one account with its own CLI, durable tables, sessions, approvals and send queue. */
async function mount(ctx: Context, config: ImReplyConfig, accounts: Map<string, ImReplyRuntime>,
  personal?: { appId: string; owner: string; id: string; poll: ReturnType<typeof pLimit> },
): Promise<((input: unknown) => Promise<unknown>) | undefined> {
  const domain = await ctx.storageDomain.open(personal ? { ...imReplyDomain, name: 'im_reply_' + personal.id } : imReplyDomain)
  ctx.effect(() => () => domain.close(), 'im-reply.domain()')
  const lark = createLarkHandle(ctx.subprocess, ctx.logger, {
    queryApproval: personal && ctx.get('imApprovalChat') && (async (self, signal) => {
      const bot = ctx.im.bot(brandString<ImChatKey>('lark:' + personal.appId + '|auto'))
      if (bot.selfId !== self) return undefined
      return ctx.get('imApprovalChat')?.query(bot, personal.owner, AbortSignal.any([signal, AbortSignal.timeout(config.commandTimeoutMs)]))
    }),
    web: personal && process.env.DSH_MULTI_TENANT !== 'false'
      ? () => ctx.get('authIdentity')?.replyGrant(personal.appId, personal.owner) : undefined,
    personal, tenant: personal && process.env.DSH_MULTI_TENANT !== 'false'
      ? () => ctx.get('authIdentity')?.replyTenant(personal.appId, personal.owner) : undefined,
    binDir: config.larkBinDir, commandTimeoutMs: config.commandTimeoutMs,
  })
  ctx.effect(() => () => lark.dispose(), 'im-reply.lark()')
  if (!lark.installed()) {
    ctx.logger.warn('im-reply: lark-cli missing at %s; load the feishu connector row or set larkBinDir', lark.executable)
  }

  // Resolve the owner whenever the CLI is signed in, including while the plugin is disabled, so `/im-reply`
  // can still maintain the whitelist. An enabled plugin with no verified identity fails loud.
  const auth = personal ? undefined : await lark.provider.authStatus(new AbortController().signal)
  if (config.enabled && auth && !auth.connected) {
    throw new Error(`im-reply cannot start enabled: ${authReport(auth)}`)
  }
  const ownerOpenId = personal?.owner ?? (auth?.connected ? auth.openId : '')

  const rt: ImReplyRuntime = {
    ctx, config, domain, provider: lark.provider, readSection: lark.readSection.bind(lark),
    personalDocs: lark.personalDocs,
    searchSpace: lark.searchSpace.bind(lark), ownerOpenId, lastCardFailure: '',
    ...personal && { poll: personal.poll },
    sends: new WriteQueue(), searchFailureNotified: false,
    cancelPeerApprovals: () => {
      // Replaced by the approval bridge; a pause before the bridge mounts has no card to cancel.
    },
  }
  if (config.sharedWikiDir) {
    ctx.inject(['fs', 'workingDirectory', 'sandboxPolicy'], (scoped) => {
      rt.wikiContext = scoped
      scoped.effect(() => () => { delete rt.wikiContext }, 'im-reply.wiki()')
    })
  }
  if (personal) rt.prefix = KEY_PREFIX + personal.id + ':'
  accounts.set(personal?.id ?? '', rt)

  const disposePreset = await ctx.agentPresets.register({
    id: config.agentPreset,
    name: '私信代答',
    description: 'Review a private conversation, notify the owner or propose a reply for approval.',
    plugins: [{ name: '@deepseek-ai/dsh-im-reply/tools', ...personal && { config: { account: personal.id } } }],
  })
  ctx.effect(() => disposePreset, 'im-reply.preset()')

  if (!personal) registerCommands(rt)
  startApprovalBridge(rt)
  startCommandListener(rt)
  if (personal) {
    return manage(rt, lark, personal.appId, ensureControlSession)
  } else if (config.enabled) {
    await ensureControlSession(rt)
    await recoverInterrupted(rt)
    startPolling(rt)
  }
  return undefined
}
