/**
 * `@deepseek-ai/dsh-im-reply` — private-message proxy answering for one owner. The plugin mounts at the host scope:
 * it opens the durable `im_reply` domain exactly once, shares that opened runtime through `ctx.provide` so the
 * preset-mounted `./tools` plugin (running inside each per-peer agent scope) reuses the same domain rather than
 * re-opening it, registers the `im-reply` agent preset with peer replies and owner-only decisions, and
 * starts the inbound poller, the approval bridge, the owner-chat command listener, and the `/im-reply` command panel.
 * Every deployment-varying choice is a validated {@link ImReplyConfig} field; nothing here polls or sends unless the
 * operator both mounts the plugin and sets `enabled`.
 * @module @deepseek-ai/dsh-im-reply
 */
import { createLarkHandle } from '@deepseek-ai/dsh-feishu'
import { startApprovalBridge } from './approval.ts'
import { WriteQueue } from '@deepseek-ai/dsh-im'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-subprocess'
import {
  CONTROL_KEY, imReplyDomain, PROXY_TOOL_RESTRICTION, registerCommands, authReport, recoverInterrupted,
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
    key: CONTROL_KEY,
    owner: 'im-reply',
    composition: {
      agentPreset: rt.config.agentPreset,
      cwd: rt.config.cwd,
      provider: rt.config.provider,
      model: rt.config.model,
      restrict: PROXY_TOOL_RESTRICTION,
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
  const domain = await ctx.storageDomain.open(imReplyDomain)
  ctx.effect(() => () => domain.close(), 'im-reply.domain()')
  const lark = createLarkHandle(ctx.subprocess, ctx.logger, {
    binDir: config.larkBinDir, commandTimeoutMs: config.commandTimeoutMs,
  })
  ctx.effect(() => () => lark.dispose(), 'im-reply.lark()')
  if (!lark.installed()) {
    ctx.logger.warn('im-reply: lark-cli missing at %s; load the feishu connector row or set larkBinDir', lark.executable)
  }

  // Resolve the owner whenever the CLI is signed in, including while the plugin is disabled, so `/im-reply`
  // can still maintain the whitelist. An enabled plugin with no verified identity fails loud.
  const auth = await lark.provider.authStatus(new AbortController().signal)
  if (config.enabled && !auth.connected) {
    throw new Error(`im-reply cannot start enabled: ${authReport(auth)}`)
  }
  const ownerOpenId = auth.connected ? auth.openId : ''

  const rt: ImReplyRuntime = {
    ctx, config, domain, provider: lark.provider, ownerOpenId, lastCardFailure: '',
    sends: new WriteQueue(), searchFailureNotified: false,
    cancelPeerApprovals: () => {
      // Replaced by the approval bridge; a pause before the bridge mounts has no card to cancel.
    },
  }
  ctx.provide('imReply', rt)

  const disposePreset = await ctx.agentPresets.register({
    id: config.agentPreset,
    name: '私信代答',
    description: 'Review a private conversation, notify the owner or propose a reply for approval.',
    plugins: [{ name: '@deepseek-ai/dsh-im-reply/tools' }],
  })
  ctx.effect(() => disposePreset, 'im-reply.preset()')

  registerCommands(rt)
  startApprovalBridge(rt)
  startCommandListener(rt)
  if (config.enabled) {
    await ensureControlSession(rt)
    await recoverInterrupted(rt)
    startPolling(rt)
  }
}
