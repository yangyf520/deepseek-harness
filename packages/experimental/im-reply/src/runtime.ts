/**
 * Host internals of private-message proxy answering: validated configuration, the durable `im_reply` domain,
 * Feishu user-identity search/send through connector-managed lark-cli, inbound polling, send-time checks, and the
 * owner command and confirmation-card bridge. The plugin entry mounts these once; the `./tools` plugin consumes
 * the shared runtime. Tests import this module rather than the Loader entry.
 * @module @deepseek-ai/dsh-im-reply/src/runtime
 */
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinitionId, CommandResult } from '@deepseek-ai/dsh-commands'
import type { ImChatKey, ImMessageEvent, ImOutcome } from '@deepseek-ai/dsh-im'
import z from '@deepseek-ai/schemastery'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { WriteQueue } from '@deepseek-ai/dsh-im'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { z as zod } from 'zod'
import type { PublishedPage, Section } from './knowledge.ts'
import type { LarkHandle, DmAuthStatus, DmMessage, DmProvider, SendResult } from '@deepseek-ai/dsh-feishu'

/** Read-only catalog for one verified owner. The literal star is an explicit publication decision.
 * @param rt - host publication registry.
 * @param peer - exact recipient, omitted for personal Web.
 * @returns shared items plus that recipient's existing grants.
 */
export function publishedFor(rt: ImReplyRuntime, peer?: string): (Section | PublishedPage)[] {
  const items: (Section | PublishedPage)[] = rt.config.knowledge.filter(item =>
    (item.owner === rt.ownerOpenId || item.owner === '*') && (item.peer === '*' || item.peer === peer))
  if (rt.config.sharedWikiDir && rt.wikiContext) {
    for (const [, page] of rt.domain.table('published').entries()) {
      if (page.owner === rt.ownerOpenId) items.push(page)
    }
  }
  return items
}

/** Catalog fields shared by both presets. */
export const sectionFields = {
  ref: z.string().min(1).required(), title: z.string().min(1).required(), document: z.string().min(1).required(),
  heading: z.string().min(1).required(), revision: z.natural().min(1).required(),
}

/**
 * Scope private settings, presets and chat keys to the app that issued the open ID.
 * @param app - Feishu app ID.
 * @param owner - user open ID.
 * @returns stable identifier for the account.
 */
export function accountKey(app: string, owner: string): string {
  return draftDigest(app + ':' + owner).slice(0, 32)
}

/**
 * Explain the CLI identity check in the owner chat or a startup diagnostic.
 * @param auth - verified identity or failure category.
 * @returns owner-facing status.
 */
export function authReport(auth: DmAuthStatus): string {
  if (auth.connected) return `飞书已登录（${auth.userName ?? '未命名用户'}）。`
  return auth.reason === 'unverified'
    ? '飞书用户身份未通过验证，请重新登录后重试 /im-reply auth。'
    : '无法读取飞书账号，请检查 lark-cli 和连接器配置后重试 /im-reply auth。'
}

/**
 * Operator configuration; every deployment-varying choice lives here (changeable from cordis.yml), never as a code
 * constant: the owner↔bot chat the proxy answers for, the model route the drafting session runs, the poll cadence, the
 * outbound rate ceilings, and the inbound deny keywords.
 */
/** Validated plugin configuration; the schemastery value supplies every default. */
export interface ImReplyConfig {
  /** Allowed Feishu open IDs. A lone star enables cloud self-service. Empty preserves CLI mode. */
  webOwners: string[]
  /** Master switch. Off by default so no user-token search runs until the operator enables it knowingly. */
  enabled: boolean
  /** Global chat key of the owner↔bot private chat (`lark:cli_xxx|oc_xxx`): the reply and receipt channel. */
  ownerChatKey: string
  /** Absolute working directory of every drafting session. */
  cwd: string
  /** Explicit model-provider route for the drafting session. */
  provider?: string
  /** Model id on that provider route. */
  model?: string
  /** Agent preset the drafting session mounts (registers `dm_reply` and the persona). */
  agentPreset: string
  /** Poll cadence, ms. Smaller values reach the channel more often and risk user-token search rate limits. */
  pollIntervalMs: number
  /**
   * How far back the very first scan looks when no cursor is stored yet, ms: after a start following downtime, the
   * peers' recent private messages still deserve a draft. Independent of {@link ImReplyConfig.pollIntervalMs} so a
   * catch-up window does not require slowing the cadence, and a later cursor takes over from the newest read message.
   */
  initialLookbackMs: number
  /** Maximum successful proxy sends in a rolling hour before the send gate refuses. */
  rateLimitPerHour: number
  /** Maximum successful proxy sends in a rolling day before the send gate refuses. */
  rateLimitPerDay: number
  /** Recent inbound messages assembled into the drafting prompt for one peer. */
  contextMessageLimit: number
  /** Maximum simultaneous peer history requests per scan. */
  historyConcurrency: number
  /** Maximum active personal scans across this plugin instance. */
  accountConcurrency: number
  /** Only this owner's explicitly shared Wiki space can supply remote search hints. */
  sharedSpace?: {
    /** Open ID that may search this space. */
    owner: string
    /** Feishu Wiki space identifier. */
    id: string
  } | undefined
  /** Optional absolute directory dedicated to reviewed shared Wiki pages. */
  sharedWikiDir?: string
  /** Dedicated root containing only reviewed support skills. */
  supportSkillDir?: string
  /** A peer of '*' publishes to all whitelisted peers of the same owner. */
  knowledge: (Section & {
    /** Recipient open ID or a literal star for the selected audience. */
    peer: string
    /** Feishu open ID that granted access to this section. */
    owner: string
  })[]
  /** Maximum characters returned from a published heading. */
  knowledgeMaxChars: number
  /** Inbound deny keywords; a private message whose text matches one is skipped without a model turn. */
  denyKeywords: string[]
  /** Seconds a confirmation card stays answerable before the approval bridge settles it `cancelled`. */
  approvalTtlSeconds: number
  /**
   * How far the poll cursor rewinds on every tick, ms. Feishu `create_time` resolves only to the minute, so a later
   * search must overlap the previous window; message-id dedupe keeps the overlap from drafting twice.
   */
  pollOverlapMs: number
  /** Deadline in ms of one provider CLI command, including executable lookup; the CLI-account Service default. */
  commandTimeoutMs: number
  /**
   * Absolute directory holding the `lark-cli` executable. Defaults to the `bin` of the `@larksuite/cli` package the
   * feishu connector manages; set it only where lark-cli lives elsewhere, for example a user-wide installation.
   */
  larkBinDir?: string
}

/** Resolve a pinned route or inherit the active user’s model at admission.
 * @param rt - account running inside its verified user space.
 * @returns provider and model for the IM session.
 */
export function replyModel(rt: ImReplyRuntime): { provider: string; model: string } {
  const { provider, model } = rt.config
  if (provider && model) return { provider, model }
  const route = rt.ctx.get('agentDefaultModel')?.currentSelection()
  if (!route) throw new Error('私信代答缺少默认模型')
  return { provider: route.provider, model: route.model }
}

/** Runtime schema for {@link ImReplyConfig}; every defaulted field is optional in the authored config. */
export const Config: z<Partial<ImReplyConfig>, ImReplyConfig> = z.object({
  webOwners: z.array(z.string().min(1)).default([]),
  enabled: z.boolean().default(false),
  ownerChatKey: z.string().default(''),
  cwd: z.string().min(1).default(process.cwd()),
  provider: z.string().min(1).required(false),
  model: z.string().min(1).required(false),
  agentPreset: z.string().default('im-reply'),
  pollIntervalMs: z.natural().min(1000).default(15000),
  initialLookbackMs: z.natural().min(1000).default(900_000),
  rateLimitPerHour: z.natural().default(6),
  rateLimitPerDay: z.natural().default(50),
  contextMessageLimit: z.natural().min(1).default(20),
  sharedSpace: z.union([z.object({
    owner: z.string().min(1).required(), id: z.string().min(1).required(),
  }), z.const(undefined)]),
  sharedWikiDir: z.string().min(1).required(false),
  supportSkillDir: z.string().min(1).required(false),
  knowledge: z.array(z.object({ ...sectionFields, peer: z.string().min(1).required(), owner: z.string().min(1).required() })).default([]),
  knowledgeMaxChars: z.natural().min(1).default(4000),
  accountConcurrency: z.natural().min(1).default(4),
  historyConcurrency: z.natural().min(1).default(3),
  denyKeywords: z.array(z.string()).default([]),
  approvalTtlSeconds: z.natural().default(600),
  pollOverlapMs: z.natural().min(60_000).default(120_000),
  commandTimeoutMs: z.natural().default(30000),
  larkBinDir: z.string().min(1).required(false),
})

/**
 * Durable non-session state as one storage domain. Only the poller and the send gate read or write these tables; the
 * model never sees them. The conversation ledger is not here — it is the per-peer IM session log.
 */
/** One whitelisted peer: the open_id is both the table key and the record's identity. */
export interface WhitelistEntry {
  openId: string
  /**
   * Name the operator chose for this peer. Empty defers to the display name the channel reports on each inbound
   * message, falling back to the open_id when the channel names no sender.
   */
  name: string
}

/** Pause state of one peer, keyed by its open_id. */
export interface PauseEntry {
  /** Absolute epoch ms after which the pause lifts; `null` means paused until an explicit resume. */
  untilMs: number | null
  reason: 'owner_replied' | 'manual' | 'recalled'
}

/** Whether one stored pause record is in effect at `now`; the poller and the send gate share this rule. */
function pauseActive(entry: PauseEntry | undefined, now: number): boolean {
  return entry !== undefined && (entry.untilMs === null || entry.untilMs > now)
}

/**
 * Prefix of every proxy session key, with the peer open_id following it. The poller writes keys with it, the tool
 * derives the recipient from it, and the approval bridge claims requests by it, so it is one declared invariant.
 */
export const KEY_PREFIX = 'im-reply:'

/** Session key of the owner-chat control session that exists before any peer is drafted. */
export const CONTROL_KEY = 'im-reply:control'

/** One rolling send-count bucket, keyed by `'hour'` or `'day'`. */
export interface RateEntry {
  /** Epoch ms at which the current bucket window began; a stale window resets the count at check time. */
  slotStartMs: number
  count: number
}

/** One recorded outbound proxy send, keyed by the inbound source message id so each DM is answered at most once. */
export interface SentEntry {
  sourceMessageId: string
  /** Peer the reply was sent to; a later call from another session cannot claim this source. */
  peerOu: string
  sentAtMs: number
  outgoingMessageId: string
  /** Digest of the draft that went out; a later call with a different body is refused rather than sent again. */
  digest: string
}

/** Last observed inbound create-time, as a channel search-time token, keyed by `'poll'`. */
export interface CursorEntry {
  iso: string
}

/** Stable facts about one not-yet-answered inbound message, keyed by its platform message id. */
export interface PendingEntry {
  /** Peer id (`ou_…`) this message came from; also the drafting session's key suffix. */
  peerOu: string
  /** Platform peer chat id (`oc_…`) the proxy sends back into. */
  chatId: string
  /** Display name, for the approval card and the owner receipt. */
  name: string
  /** Epoch ms the peer sent this message, the anchor for the stale re-check. */
  createTimeMs: number
  /**
   * In-chat position of the source message. Absent on a record written before ordering moved to the sequence, in
   * which case the stale re-check falls back to {@link PendingEntry.createTimeMs}.
   */
  sequence?: number | undefined
  /** Hash of the exact question admitted to the drafting session. */
  sourceDigest?: string | undefined
}

const preferences = zod.object({
  enabled: zod.boolean(), scope: zod.enum(['selected', 'all', 'except']),
  excluded: zod.array(zod.object({ openId: zod.string(), name: zod.string() })),
  since: zod.number(), owner: zod.string(), chat: zod.string(),
})

/** Personal consent and exclusions are separate from the trusted knowledge audience. */
export type Preferences = zod.infer<typeof preferences>

/** The `im_reply` storage domain: whitelist, pause, rate, sent receipts, poll cursor, and pending inbound. */
export const imReplyDomain = defineDomain({
  name: 'im_reply',
  version: 2,
  tables: {
    settings: domainTable<'owner', Preferences>(preferences),
    whitelist: domainTable<string, WhitelistEntry>(zod.object({ openId: zod.string(), name: zod.string() })),
    paused: domainTable<string, PauseEntry>(
      zod.object({ untilMs: zod.number().nullable(), reason: zod.enum(['owner_replied', 'manual', 'recalled']) }),
    ),
    rate: domainTable<'hour' | 'day', RateEntry>(zod.object({ slotStartMs: zod.number(), count: zod.number() })),
    sent: domainTable<string, SentEntry>(
      zod.object({
        sourceMessageId: zod.string(), peerOu: zod.string(), sentAtMs: zod.number(),
        outgoingMessageId: zod.string(), digest: zod.string(),
      }),
    ),
    cursor: domainTable<'poll', CursorEntry>(zod.object({ iso: zod.string() })),
    published: domainTable(zod.object({
      ref: zod.string(), title: zod.string(), owner: zod.string(), digest: zod.string(), revision: zod.number(),
    })),
    evidence: domainTable<string, string[]>(zod.array(zod.string())),
    pending: domainTable<string, PendingEntry>(
      zod.object({
        peerOu: zod.string(), chatId: zod.string(), name: zod.string(), createTimeMs: zod.number(),
        sequence: zod.number().optional(), sourceDigest: zod.string().optional(),
      }),
    ),
  },
})

/** The opened `im_reply` domain type. */
export type ImReplyDomain = Domain<typeof imReplyDomain>

/**
 * The per-plugin runtime bundle handed to the poller, tool, send gate, and approval bridge: the Cordis context, the
 * resolved configuration, the opened `im_reply` domain, and the selected messaging provider. One instance is built in
 * `apply` and shared by every extension point so none re-resolves services.
 */
/** Shared runtime for every `dsh-im-reply` extension point. */
export interface ImReplyRuntime {
  readonly ctx: Context
  /** Present only while the Wiki filesystem and sandbox services are mounted. */
  wikiContext?: Context
  readonly config: ImReplyConfig
  readonly domain: ImReplyDomain
  readonly provider: DmProvider
  readonly searchSpace: LarkHandle['searchSpace']
  readonly personalDocs?: LarkHandle['personalDocs']
  readonly readSection: LarkHandle['readSection']
  /**
   * The signed-in owner's platform open_id, resolved from {@link DmProvider.authStatus}: the account logged into the
   * CLI is the owner, so no identifier is hand-copied into configuration. Empty until a verified identity is known.
   * The command listener probes again when mount-time auth had not yet produced one.
   */
  ownerOpenId: string
  ownsSpace?: () => boolean
  prefix?: string
  preferences?: Preferences
  poll?: (scan: () => Promise<void>) => Promise<void>
  stopPolling?: () => Promise<void>
  bindOwner?: (key: string) => Promise<void>
  /**
   * Why the most recent owner-side confirmation card did not reach the owner chat; empty when none has failed. Held
   * in memory only, and read by `/im-reply status`, so an operator can tell a draft the owner declined from one whose
   * card never arrived without a log surface.
   */
  deliveryFailed?: boolean
  lastCardFailure: string
  /** Serialize final checks and sends across all peers. */
  sends: WriteQueue
  lastScan?: { queueMs: number; elapsedMs: number }
  syncFailed?: boolean
  /** True after the owner has been told once that inbound search is failing; cleared on the next successful search. */
  searchFailureNotified: boolean
  /**
   * Cancel every in-flight confirmation card for one peer. The approval bridge installs this; the poller calls it
   * when a pause lands so a waiting draft cannot be approved after the owner already replied or the source was recalled.
   */
  cancelPeerApprovals: (peerOu: string) => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The IM bundle resolves the direct chat using its mounted application identity. */
    imApprovalChat: { query(bot: import('@deepseek-ai/cordis-plugin-im-core').Bot, owner: string, signal: AbortSignal): Promise<unknown> }
    /**
     * The host-provided `dsh-im-reply` runtime: the opened domain, the resolved configuration, the messaging
     * provider, and the host context.
     * Provided once in the plugin's `apply`; the preset-mounted tool plugin resolves it up the scope chain, so the
     * domain is opened a single time even though the `dm_reply` tool runs inside a per-peer agent scope.
     */
    imReply: { accounts: ReadonlyMap<string, ImReplyRuntime>; appId?: string }
  }
}

/**
 * @param config - Enabled capabilities of the private reply preset.
 * @returns Only tools inherited from this preset, excluding general agent tools.
 */
export function proxyTools(config: ImReplyConfig): ToolRestriction {
  const allow = ['dm_reply', 'dm_resolve']
  if (config.supportSkillDir) allow.push('support_skill')
  if (config.sharedWikiDir) allow.push('knowledge_publish')
  if (config.knowledge.length || config.sharedWikiDir || config.sharedSpace) allow.push('knowledge_search', 'knowledge_read')
  return { allow }
}

/** Messages one search page carries. */
const PAGE_SIZE = 50

/** Pages aggregated by one CLI call. The connector follows continuation tokens within the scan deadline. */
const MAX_SEARCH_PAGES = 10

/** Check before model admission, card rendering and delivery.
 * @param rt - configured keywords and platform identifiers.
 * @param text - untrusted text.
 * @returns whether to withhold the whole field.
 */
export function denied(rt: ImReplyRuntime, text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  const needle = normalized.toLowerCase()
  const compact = needle.replace(/\s+/gu, '')
  return PRIVATE_DATA.test(compact) || SECRET_FIELD.test(compact) || PRIVATE_LINK.test(compact)
    || EGRESS.test(normalized) || CREDENTIAL.test(normalized) || rt.provider.leaksPlatformId(normalized)
    || rt.config.denyKeywords.some(keyword => keyword.trim() && compact.includes(keyword.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')))
}

/** Name the proxy uses for a peer: the operator's own label, else the display name on the inbound message. */
function peerName(entryName: string, message: DmMessage, peerOu: string): string {
  return (entryName || message.senderName).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' ').trim() || peerOu
}

/**
 * Check personal consent independently of temporary pauses.
 * @param rt - owner runtime.
 * @param peer - inbound sender.
 * @returns whether drafting and sending are in scope.
 */
export function allowsPeer(rt: ImReplyRuntime, peer: string): boolean {
  if (!rt.config.enabled || rt.ownsSpace?.() === false || !peer || peer === rt.ownerOpenId) return false
  const prefs = rt.preferences
  if (prefs && !/^ou_[A-Za-z0-9_-]+$/u.test(peer)) return false
  if (prefs?.excluded.some(item => item.openId === peer)) return false
  if (prefs && prefs.scope !== 'selected') return true
  return rt.domain.table('whitelist').get(peer) !== undefined
}

/** Sync one active conversation using the same history as the send check. */
async function syncPeer(rt: ImReplyRuntime, peerOu: string, chatId: string, signal: AbortSignal): Promise<void> {
  const { config, domain } = rt
  const history = await rt.provider.history(chatId, Math.max(1, rt.config.contextMessageLimit), signal)
  if (signal.aborted) return
  const message = history[0]
  if (!message) throw new Error('Empty Feishu history for an active chat')
  const entry = domain.table('whitelist').get(peerOu)
  if (message.createTimeMs < (rt.preferences?.since ?? 0) || !allowsPeer(rt, peerOu) || pauseActive(domain.table('paused').get(peerOu), Date.now())) return
  const pending = domain.table('pending')
  const id = message.messageId
  const fromPeer = message.senderId === peerOu && message.senderType === 'user'
  if (fromPeer && message.deleted) return pausePeer(rt, peerOu, 'recalled')
  const existing = pending.get(id)
  if (existing && existing.sourceDigest !== draftDigest(message.text)) {
    await stopPeerWork(rt, peerOu)
    await notifyOwner(rt, '待答消息已被编辑，旧草稿已作废，请核对原聊天。')
    return
  }
  const superseded = [...pending.entries()].some(([key, row]) => row.peerOu === peerOu && key !== id)
  if (superseded) await stopPeerWork(rt, peerOu)
  if (!fromPeer) return
  if (!message.attachment && !message.text.trim()) return
  const key = (rt.prefix ?? KEY_PREFIX) + peerOu
  const sessions = rt.ctx.im.sessions
  if (sessions.deliveredTo(key, id) !== undefined || domain.table('sent').get(id)) return
  const label = peerName(entry?.name ?? '', message, peerOu)
  const name = denied(rt, label) ? '同事' : label
  if (message.attachment || denied(rt, message.text)) {
    const notice = message.attachment
      ? `${name} 发来了含附件的私信，请在飞书原聊天中查看并回复。`
      : `已跳过 ${name} 的私信（可能含敏感信息），未进入拟稿。`
    const result = await rt.ctx.im.send(brandString<ImChatKey>(config.ownerChatKey),
      h.text(notice), { operationId: (rt.prefix ?? KEY_PREFIX) + 'skip:' + id })
    if (result.status !== 'confirmed') throw new Error('Unconfirmed owner handoff')
    return
  }
  const evidence = domain.table('evidence')
  const route = replyModel(rt)
  const current = sessions.get(key)
  const previous = current?.composition
  const changedConsent = current && current.meta?.consentSince !== rt.preferences?.since
  if (changedConsent || evidence.get(peerOu) || (previous && (previous.provider !== route.provider
    || previous.model !== route.model || previous.cwd !== config.cwd || previous.agentPreset !== config.agentPreset))) {
    await sessions.reset(key, 'reply-context-refresh')
    await evidence.delete(peerOu)
  }
  const record = await sessions.ensure({
    key, owner: 'im-reply',
    ...rt.preferences && { meta: { consentSince: rt.preferences.since } },
    composition: {
      agentPreset: config.agentPreset, cwd: config.cwd, ...route, restrict: proxyTools(config),
    },
    bindings: [{ chat: brandString<ImChatKey>(config.ownerChatKey), writable: true, home: true }],
  })
  signal.throwIfAborted()
  if (!allowsPeer(rt, peerOu) || pauseActive(domain.table('paused').get(peerOu), Date.now())) return
  // An interrupted exchange may never have reached the model. Replay the filtered window in that case.
  const anchor = superseded ? -1 : history.findIndex(item =>
    item.senderId === peerOu && sessions.deliveredTo(key, item.messageId) === record.sessionId)
  const lines = (anchor < 0 ? history : history.slice(0, anchor)).toReversed()
    .filter(item => item.createTimeMs >= (rt.preferences?.since ?? 0) && !item.deleted && !item.attachment && item.text.trim() && item.senderType === 'user' && !denied(rt, item.text)
      && (item.senderId === peerOu || item.senderId === rt.ownerOpenId))
    .map(item => ({ speaker: item.senderId === peerOu ? 'peer' : 'owner', text: item.text }))
  const prompt = JSON.stringify({
    peer: name, source_message_id: id, context: anchor < 0 ? 'recent' : 'incremental', oldest_first: lines,
  })
  await pending.put(id, {
    peerOu, chatId, name, createTimeMs: message.createTimeMs, sequence: message.sequence, sourceDigest: draftDigest(message.text),
  })
  // An unadmitted IM intent can still be retried by the host after deliver rejects.
  signal.throwIfAborted()
  await sessions.deliver(record.sessionId, { id, mode: 'followup', content: [{ type: 'text', text: prompt }] })
}

/**
 * Retire approvals that cannot survive a restart. Leave unadmitted deliveries for the IM host to retry.
 * @param rt - enabled runtime with a verified owner and restored IM sessions.
 * @returns completion after interrupted exchanges have been reported to the owner.
 */
export async function recoverInterrupted(rt: ImReplyRuntime): Promise<void> {
  const pending = rt.domain.table('pending')
  const interrupted = [...pending.entries()].filter(([id, row]) =>
    rt.ctx.im.sessions.deliveredTo((rt.prefix ?? KEY_PREFIX) + row.peerOu, id) !== undefined)
  if (!interrupted.length) return
  await pending.deleteMany(interrupted.map(([id]) => id))
  await notifyOwner(rt, `代答重启前有 ${interrupted.length} 轮对话未完成，旧确认已失效。请核对飞书私聊。`)
}

/** Publish a short owner-chat notice; a failed notice must not fail the poll tick. */
async function notifyOwner(rt: ImReplyRuntime, text: string): Promise<void> {
  try {
    const result = await rt.ctx.im.send(brandString<ImChatKey>(rt.config.ownerChatKey), h.text(text))
    if (result.status === 'confirmed') return
  } catch (error) {
    rt.ctx.logger.warn('im-reply owner notification failed: %s', error instanceof Error ? error.name : 'unknown')
    return
  }
  rt.ctx.logger.warn('im-reply owner notification unconfirmed')
}

/**
 * Pause one peer, cancel that peer's in-flight confirmation cards, and stop a running draft turn.
 * @param rt - the shared runtime.
 * @param peerOu - the peer to pause.
 * @param reason - why the pause was written.
 */
export async function pausePeer(
  rt: ImReplyRuntime,
  peerOu: string,
  reason: 'owner_replied' | 'manual' | 'recalled',
): Promise<void> {
  await rt.domain.table('paused').put(peerOu, { untilMs: null, reason })
  await stopPeerWork(rt, peerOu)
}

/**
 * Discover active peers in one search and refresh each active chat once.
 * @param rt - host runtime.
 * @param signal - cancellation for this scan.
 * @returns completion after all active peers have been considered.
 */
export async function runTick(rt: ImReplyRuntime, signal: AbortSignal): Promise<void> {
  const { config, domain, provider } = rt
  const now = Date.now()
  if (!config.enabled || rt.ownsSpace?.() === false) return
  signal.throwIfAborted()
  const selected = (rt.preferences?.scope ?? 'selected') === 'selected'
  const whitelist = !selected ? [] : [...domain.table('whitelist').keys()].filter(peer =>
    allowsPeer(rt, peer) && !pauseActive(domain.table('paused').get(peer), now))
  if (selected && whitelist.length === 0) return
  const cursor = domain.table('cursor').get('poll')
  async function retainWindow() {
    if (!cursor && !signal.aborted) {
      const resume = now - config.initialLookbackMs + config.pollOverlapMs
      await domain.table('cursor').put('poll', { iso: provider.formatSearchTime(resume) })
    }
  }
  const owner = await provider.authStatus(signal)
  if (!owner.connected || owner.openId !== rt.ownerOpenId) {
    await retainWindow()
    if (!rt.searchFailureNotified) await notifyOwner(rt, '飞书登录身份无法核实，已停止读取私信。请检查 /im-reply auth。')
    rt.searchFailureNotified = true
    return
  }
  signal.throwIfAborted()
  // A stored cursor resumes from an overlapped window; without one, the catch-up window is its own setting rather
  // than the cadence, so a restart after downtime can still answer a recent DM.
  const sinceMs = cursor === undefined
    ? now - config.initialLookbackMs
    : Math.max(0, Date.parse(cursor.iso) - config.pollOverlapMs)
  const start = Number.isFinite(sinceMs) ? sinceMs : now - config.initialLookbackMs
  const since = provider.formatSearchTime(Math.max(start, rt.preferences?.since ?? 0))
  let batch: DmMessage[]
  try {
    batch = await provider.searchInbound({
      since, senderIds: whitelist, pageSize: PAGE_SIZE, maxPages: MAX_SEARCH_PAGES,
    }, signal)
    rt.searchFailureNotified = false
  } catch (error) {
    await retainWindow()
    rt.ctx.logger.warn('im-reply search failed: %s', error instanceof Error ? error.name : 'unknown')
    if (!rt.searchFailureNotified) {
      rt.searchFailureNotified = true
      await notifyOwner(rt, '私信代答未能读取飞书私信。请发送 /im-reply auth 查看授权状态。')
    }
    return
  }
  let latest = 0
  for (const message of batch) {
    if (message.createTimeMs > latest) latest = message.createTimeMs
  }
  const active = new Map<string, string>()
  for (const [, row] of domain.table('pending').entries()) active.set(row.peerOu, row.chatId)
  for (const message of batch) {
    signal.throwIfAborted()
    if (message.createTimeMs < (rt.preferences?.since ?? 0)) continue
    const peer = message.senderId
    if (rt.preferences && config.ownerChatKey.endsWith('|' + message.chatId)) continue
    if (message.senderType !== 'user' || peer === rt.ownerOpenId || !allowsPeer(rt, peer)) continue
    if (pauseActive(domain.table('paused').get(peer), now)) continue
    if (message.deleted) await pausePeer(rt, peer, 'recalled')
    else active.set(peer, message.chatId)
  }
  const peers = active.entries()
  async function refresh(): Promise<boolean> {
    let complete = true
    for (const [peer, chatId] of peers) {
      if (signal.aborted) return false
      if (!allowsPeer(rt, peer) || pauseActive(domain.table('paused').get(peer), now)) continue
      try {
        await syncPeer(rt, peer, chatId, signal)
      } catch (error) {
        complete = false
        rt.ctx.logger.warn('im-reply chat sync failed: %s', error instanceof Error ? error.name : 'unknown error')
      }
    }
    return complete
  }
  const results = await Promise.all(Array.from({ length: Math.min(active.size, config.historyConcurrency) }, refresh))
  // Hold the cursor when a delivery failed: advancing it would drop that message once the overlap window slides past.
  if (signal.aborted) return
  rt.syncFailed = !results.every(Boolean)
  if (rt.syncFailed) await retainWindow()
  else if (latest > 0) await domain.table('cursor').put('poll', { iso: provider.formatSearchTime(latest) })
}

/**
 * Start the polling loop under a plugin-scoped effect so the timer is cleared on unload.
 * @param rt - the shared runtime.
 * @returns nothing; when disabled the loop never starts.
 */
export function startPolling(rt: ImReplyRuntime): void {
  const { config } = rt
  if (!config.enabled) return
  const abort = new AbortController()
  const start = () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      try {
        const queued = performance.now()
        const scan = async () => {
          abort.signal.throwIfAborted()
          const started = performance.now()
          await runTick(rt, abort.signal)
          if (abort.signal.aborted) return
          const queueMs = Math.round(started - queued)
          const elapsedMs = Math.round(performance.now() - started)
          rt.lastScan = { queueMs, elapsedMs }
          rt.ctx.logger.debug('im-reply poll queueMs=%d elapsedMs=%d pending=%d', queueMs, elapsedMs, rt.domain.table('pending').size)
        }
        if (rt.poll) await rt.poll(scan)
        else await scan()
      } catch (error) {
        if (!abort.signal.aborted) {
          rt.syncFailed = true
          rt.ctx.logger.warn('im-reply poll failed: %s', error instanceof Error ? error.name : 'unknown')
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(() => { active = tick() }, config.pollIntervalMs)
    }
    let active = tick()
    return async () => {
      clearTimeout(timer)
      abort.abort()
      await active
    }
  }
  if (rt.preferences) rt.stopPolling = start()
  else rt.ctx.effect(start, 'im-reply.poll()')
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** Successful receipts are the source for both rolling limits and the status command. */
function sendCounts(rt: ImReplyRuntime): { hour: number; day: number } {
  const now = Date.now()
  let hour = 0
  let day = 0
  for (const [, receipt] of rt.domain.table('sent').entries()) {
    const age = now - receipt.sentAtMs
    if (age < HOUR_MS) hour++
    if (age < DAY_MS) day++
  }
  return { hour, day }
}

/** Channel-neutral egress tripwires: filesystem paths or key-shaped secrets that must never leave as a reply body. */
const EGRESS = /(\/Users\/|\/home\/|[a-z]:\\[^\s]|sk-[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu
const PRIVATE_DATA = /(?:密码|验证码|密钥|口令)(?:是|为|[:=])?\d{4,}|(?:密码|密钥|口令)(?:是|为|[:=])[^，。！？]{3,}/u
const SECRET_FIELD = /(?:(?:refresh|access)[_-]?token|app[_-]?secret|authorization|cookie|session[_-]?id|password|api[_-]?key)["']?[:=]/u
const PRIVATE_LINK = /https?:\/\/[^/]*(?:feishu\.cn|larksuite\.com)\/(?:docx?|wiki|sheets|base)\//u
const CREDENTIAL = /(\bbearer\s+[\w.-]+|(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|密码|验证码|密钥)["']?\s*[:=]\s*\S)/iu

// Compare entire quantities so 5% cannot be justified by 15% or 0.5%.
function businessFigures(text: string): string[] {
  const normalized = text.normalize('NFKC').replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, '')
  return (normalized.match(/[+-]?\d+(?:\.\d+)?\s*(?:亿元|万元|美元|人民币|元|%|个工作日|工作日)/gu) ?? [])
    .map(value => value.replace(/\s+/gu, ''))
}

/** Outcome of one gate run. */
export type GateResult =
  | { status: 'sent'; messageId?: string }
  | { status: 'refused'; reason: string }

/** One send attempt the gate vets. */
export interface SendRequest {
  peerOu: string
  name: string
  chatId: string
  draftText: string
  sourceMessageId: string
  /** Exact incoming message shown beside the approved draft. */
  sourceText: string
  approvedRefs?: readonly string[]
  readSource?: (item: Section | PublishedPage) => Promise<string | undefined>
}

/**
 * Hash the exact approved text, including surrounding whitespace.
 * @param draftText - literal draft.
 * @returns SHA-256 digest.
 */
export function draftDigest(draftText: string): string {
  return createHash('sha256').update(draftText).digest('hex')
}

/** Idempotency digest of a (source message, literal draft) pair; stable so a retry never double-sends. */
function digest(sourceMessageId: string, draftText: string): string {
  return createHash('sha256').update(`${sourceMessageId}|${draftDigest(draftText)}`).digest('hex')
}

/**
 * Vet and (when clean) perform one outbound proxy send.
 * @param rt - the shared runtime.
 * @param req - the draft and the facts of its source message.
 * @param signal - aborts the provider reads and the send.
 * @returns `sent` with the platform id, or `refused` with a machine-readable reason.
 */
export async function runSendGate(rt: ImReplyRuntime, req: SendRequest, signal: AbortSignal): Promise<GateResult> {
  return await rt.sends.run(() => sendExclusive(rt, req, signal))
}

async function sendExclusive(rt: ImReplyRuntime, req: SendRequest, signal: AbortSignal): Promise<GateResult> {
  const { config, domain, provider } = rt

  const prior = domain.table('sent').get(req.sourceMessageId)
  if (prior !== undefined) {
    if (prior.peerOu !== req.peerOu) return { status: 'refused', reason: 'unknown_source_message' }
    if (prior.digest !== draftDigest(req.draftText)) return { status: 'refused', reason: 'already_sent' }
    return { status: 'sent', messageId: prior.outgoingMessageId }
  }

  if (!config.enabled) return { status: 'refused', reason: 'disabled' }
  if (!allowsPeer(rt, req.peerOu)) return { status: 'refused', reason: 'not_whitelisted' }
  if (pauseActive(domain.table('paused').get(req.peerOu), Date.now())) {
    return { status: 'refused', reason: 'paused' }
  }

  const owner = await provider.authStatus(signal)
  if (!owner.connected || owner.openId !== rt.ownerOpenId) return { status: 'refused', reason: 'identity_changed' }
  const approved = req.approvedRefs ?? []
  const unchanged = () => {
    const current = domain.table('evidence').get(req.peerOu) ?? []
    return current.length === approved.length && current.every((ref, index) => ref === approved[index])
  }
  const catalog = () => new Map(publishedFor(rt, req.peerOu).map(item => [draftDigest(JSON.stringify(item)), item]))
  if (!unchanged()) return { status: 'refused', reason: 'knowledge_unavailable' }
  const sources = approved.length ? catalog() : undefined
  const unsupported = new Set(businessFigures(req.draftText))
  for (const fingerprint of approved) {
    const section = sources?.get(fingerprint)
    const text = section && await req.readSource?.(section).catch(() => undefined)
    if (!text || denied(rt, text)) {
      await notifyOwner(rt, '资料版本或权限无法核实，草稿未发送，请检查飞书原文。')
      return { status: 'refused', reason: 'knowledge_unavailable' }
    }
    if (unsupported.size) for (const value of businessFigures(text)) unsupported.delete(value)
  }
  if (unsupported.size) {
    await notifyOwner(rt, '已核对的资料无法支持草稿中的金额、百分比或工作日数，未发送，请在原聊天中核实。')
    return { status: 'refused', reason: 'unsupported_figure' }
  }
  const [latest] = await provider.history(req.chatId, 1, signal)
  if (latest?.senderId === rt.ownerOpenId) return { status: 'refused', reason: 'owner_replied' }
  if (!latest || latest.text !== req.sourceText || !latest.text.trim() || latest.deleted
    || latest.senderId !== req.peerOu || latest.messageId !== req.sourceMessageId
    || latest.senderType !== 'user' || denied(rt, latest.text)) return { status: 'refused', reason: 'stale' }
  if (signal.aborted || !allowsPeer(rt, req.peerOu)
    || pauseActive(domain.table('paused').get(req.peerOu), Date.now())) return { status: 'refused', reason: 'cancelled' }

  if (denied(rt, req.draftText)) return { status: 'refused', reason: 'egress' }

  const { hour, day } = sendCounts(rt)
  if (hour >= config.rateLimitPerHour || day >= config.rateLimitPerDay) {
    await notifyOwner(rt, '已达到代答发送上限，本次没有发送，请在飞书原聊天中回复。')
    return { status: 'refused', reason: hour >= config.rateLimitPerHour ? 'rate_hour' : 'rate_day' }
  }

  // Consume the authorization before calling the channel. An ambiguous outcome must not reopen it.
  const pending = domain.table('pending')
  const row = pending.get(req.sourceMessageId)
  if (row?.peerOu !== req.peerOu || row.chatId !== req.chatId || !await pending.delete(req.sourceMessageId)) return { status: 'refused', reason: 'stale' }
  if (!allowsPeer(rt, req.peerOu)) return { status: 'refused', reason: 'cancelled' }
  const available = approved.length ? catalog() : undefined
  if (!unchanged() || !approved.every(ref => available?.has(ref))) return { status: 'refused', reason: 'knowledge_unavailable' }
  signal.throwIfAborted()
  const key = digest(req.sourceMessageId, req.draftText)
  const result = await provider.sendAsUser({ peerId: req.peerOu, text: req.draftText, idempotencyKey: key }, signal)
    .catch((): SendResult => ({ ok: false, error: 'unknown_delivery' }))
  rt.deliveryFailed = !result.ok
  if (!result.ok && result.error !== 'unknown_delivery') {
    await notifyOwner(rt, `给 ${req.name} 的私信发送失败，请在飞书中手动处理。`)
  }
  if (!result.ok && result.error === 'unknown_delivery') {
    await notifyOwner(rt, `无法确认给 ${req.name} 的私信是否发出，请检查飞书聊天记录。`)
  }
  if (!result.ok) return { status: 'refused', reason: `send_failed: ${result.error ?? 'unknown'}` }

  await domain.table('sent').put(req.sourceMessageId, {
    sourceMessageId: req.sourceMessageId,
    peerOu: req.peerOu,
    sentAtMs: Date.now(),
    outgoingMessageId: result.messageId ?? key,
    digest: draftDigest(req.draftText),
  })

  await notifyOwner(rt, `已代你回复 ${req.name}`)

  return { status: 'sent', ...result.messageId === undefined ? {} : { messageId: result.messageId } }
}

/** Stable definition identity of the plugin's command. */
const DEFINITION_ID = '@deepseek-ai/dsh-im-reply'

/** Outcome name recorded on a handled `/im-reply` message. */
const COMMAND_BY = 'im-reply'

/** Split a command line into its leading verb and the trimmed remainder. */
function split(rawInput: string): { verb: string; arg: string } {
  const trimmed = rawInput.trim()
  const at = trimmed.search(/\s/)
  return at < 0
    ? { verb: trimmed.toLowerCase(), arg: '' }
    : { verb: trimmed.slice(0, at).toLowerCase(), arg: trimmed.slice(at + 1).trim() }
}

/**
 * Execute one `/im-reply` sub-command against the opened domain.
 * @param rt - the shared runtime.
 * @param rawInput - text after the command name.
 * @param signal - cancellation of the command invocation.
 * @returns the owner-facing command result.
 */
export async function runImReplyCommand(
  rt: ImReplyRuntime,
  rawInput: string,
  signal: AbortSignal,
): Promise<CommandResult> {
  const { config, domain, provider } = rt
  const idHint = provider.idHint
  const usage = `用法：/im-reply on <${idHint}> [显示名] · off [<${idHint}>] · status · auth · pause <${idHint}> · resume <${idHint}> · keywords · unpublish <经验标题>`
  const { verb, arg } = split(rawInput)
  if (rt.preferences && (verb === 'on' || verb === 'off')) return { kind: 'error', text: '请在个人设置中修改代答范围和开关。' }
  switch (verb) {
    case 'on': {
      if (arg.length === 0) return { kind: 'error', text: `on 需要一个同事的 id（${idHint}）。\n${usage}` }
      // An explicit display name is stored as given; leaving it out stores an empty name so each inbound message
      // is called by the display name the channel reports for its sender instead of a raw open_id.
      const at = arg.search(/\s/)
      const peerId = at < 0 ? arg : arg.slice(0, at)
      const displayName = at < 0 ? '' : arg.slice(at + 1).trim()
      await domain.table('whitelist').put(peerId, { openId: peerId, name: displayName })
      // Adding a peer clears any pause so a re-authorized colleague is answered again.
      await domain.table('paused').delete(peerId)
      const label = displayName.length === 0 ? '（未指定显示名，拟稿时用飞书昵称）' : `，显示名「${displayName}」`
      return { kind: 'success', text: `已把 ${peerId} 加入白名单${label}，代答对其生效。当前白名单 ${domain.table('whitelist').size} 人。` }
    }
    case 'off': {
      if (arg.length === 0) {
        const peers = [...domain.table('whitelist').keys()]
        const removed = await domain.table('whitelist').deleteMany(peers)
        for (const peerOu of peers) await stopPeerWork(rt, peerOu)
        return { kind: 'success', text: `已清空白名单（移除 ${removed} 人），不再代答任何私信。` }
      }
      const existed = await domain.table('whitelist').delete(arg)
      await stopPeerWork(rt, arg)
      return { kind: 'success', text: existed ? `已把 ${arg} 移出白名单。` : `${arg} 本就不在白名单。` }
    }
    case 'pause': {
      if (arg.length === 0) return { kind: 'error', text: `pause 需要一个同事的 id（${idHint}）。\n${usage}` }
      await pausePeer(rt, arg, 'manual')
      return { kind: 'success', text: `已暂停对 ${arg} 的代答，直到 /im-reply resume ${arg}。` }
    }
    case 'resume': {
      if (arg.length === 0) return { kind: 'error', text: `resume 需要一个同事的 id（${idHint}）。\n${usage}` }
      const existed = await domain.table('paused').delete(arg)
      return { kind: 'success', text: existed ? `已恢复对 ${arg} 的代答。` : `${arg} 本就未暂停。` }
    }
    case 'unpublish': {
      const pages = domain.table('published')
      const ids = [...pages.entries()].filter(([, page]) => page.owner === rt.ownerOpenId && page.title === arg).map(([id]) => id)
      if (!ids.length) return { kind: 'error', text: '找不到已发布的经验，请输入完整标题。' }
      await pages.deleteMany(ids)
      return { kind: 'success', text: '已撤下共享经验，原文件仍保留。' }
    }
    case 'keywords': {
      const list = config.denyKeywords.length === 0 ? '（无）' : config.denyKeywords.join('、')
      return { kind: 'success', text: `禁答词（改配置生效，运行时不可增删）：${list}` }
    }
    case 'auth': {
      return { kind: 'success', text: authReport(await provider.authStatus(signal)) }
    }
    case 'status': {
      const paused = [...domain.table('paused').keys()]
      const { hour, day } = sendCounts(rt)
      return {
        kind: 'success',
        text: [
          `代答总开关：${config.enabled ? '开' : '关'}（pollInterval ${config.pollIntervalMs}ms）`,
          `白名单：${domain.table('whitelist').size} 人`,
          `已暂停：${paused.length === 0 ? '（无）' : paused.join('、')}`,
          ...rt.lastScan ? [`上次轮询等待 ${rt.lastScan.queueMs}ms，处理 ${rt.lastScan.elapsedMs}ms`] : [],
          ...rt.syncFailed || rt.searchFailureNotified ? ['消息同步异常，正在重试。'] : [],
          ...rt.deliveryFailed ? ['最近一次发送未确认，请核对原聊天。'] : [],
          `待处理入站：${domain.table('pending').size} 条`,
          `过去一小时已发 ${hour}/${config.rateLimitPerHour}，过去一天 ${day}/${config.rateLimitPerDay}`,
          rt.lastCardFailure.length === 0
            ? '确认卡片：最近一次投递正常'
            : `确认卡片：最近一次投递未确认（${rt.lastCardFailure}）`,
        ].join('\n'),
      }
    }
    default:
      return { kind: 'error', text: usage }
  }
}

/**
 * Register the `/im-reply` command over one runtime so its handler reads and writes the opened domain.
 * @param rt - the shared runtime; the returned command disposer is owned by the mounting scope.
 * @returns nothing; the registration disposes with the plugin scope.
 */
export function registerCommands(rt: ImReplyRuntime): void {
  rt.ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>(DEFINITION_ID),
    name: 'im-reply',
    description: '管理私信代答：白名单、暂停、授权状态与禁答词',
    input: { hint: 'on|off|status|auth|pause|resume|keywords|unpublish' },
    handler: ({ rawInput, signal }) => runImReplyCommand(rt, rawInput, signal),
  })
}

/**
 * Cancel in-flight confirmation cards and stop a drafting turn without writing a pause record.
 * Used when a peer leaves the whitelist, so a later `/im-reply on` starts clean.
 * @param rt - the shared runtime.
 * @param peerOu - the peer whose draft work must stop.
 */
export async function stopPeerWork(rt: ImReplyRuntime, peerOu: string): Promise<void> {
  const pending = rt.domain.table('pending')
  const ids = [...pending.entries()].filter(([, row]) => row.peerOu === peerOu).map(([id]) => id)
  if (ids.length) await pending.deleteMany(ids)
  rt.cancelPeerApprovals(peerOu)
  const record = rt.ctx.im.sessions.get(`${rt.prefix ?? KEY_PREFIX}${peerOu}`)
  if (record !== undefined) await rt.ctx.im.sessions.stop(record.sessionId)
}

/**
 * Resolve the signed-in owner id, probing again when mount-time auth had not yet produced one.
 * @param rt - the shared runtime.
 * @param signal - cancellation of the auth probe.
 * @returns the owner open_id, or empty when the CLI still has no verified user identity.
 */
async function resolveOwnerOpenId(rt: ImReplyRuntime, signal: AbortSignal): Promise<string> {
  if (rt.ownerOpenId.length > 0) return rt.ownerOpenId
  const auth = await rt.provider.authStatus(signal)
  if (auth.connected) rt.ownerOpenId = auth.openId
  return rt.ownerOpenId
}

/**
 * Handle one `/im-reply` IM message, or pass it through with `next()`.
 * @param rt - the shared runtime.
 * @param event - the inbound IM message event.
 * @param next - waterfall continuation for messages this plugin does not claim.
 * @returns the handled outcome, or the result of `next()`.
 */
export async function handleImReplyMessage(
  rt: ImReplyRuntime,
  event: ImMessageEvent,
  next: () => Promise<ImOutcome>,
): Promise<ImOutcome> {
  const command = event.message.command
  if (rt.preferences && event.message.sender.id !== rt.ownerOpenId) return next()
  if (rt.bindOwner && rt.preferences?.enabled && !rt.preferences.chat && event.message.via === 'platform'
    && !event.message.sender.self && event.message.chat.ref.type === 'direct' && event.message.sender.id === rt.ownerOpenId) {
    await rt.bindOwner(event.message.chat.key)
  }
  if (command === undefined || command.name !== 'im-reply' || !event.message.addressed) return next()
  const ownerChat = event.message.chat.key === rt.config.ownerChatKey
  const direct = event.message.chat.ref.type === 'direct'
  const signal = new AbortController().signal
  const ownerOpenId = ownerChat && direct ? await resolveOwnerOpenId(rt, signal) : ''
  if (ownerChat && direct && ownerOpenId.length === 0) {
    await event.reply(h.text('无法确认主人身份，请检查飞书连接器登录状态。'), { operationId: `${COMMAND_BY}:auth:${event.message.key}` })
    return { kind: 'handled', by: COMMAND_BY }
  }
  const owner = event.message.sender.id === ownerOpenId
  if (!ownerChat || !direct || !owner) {
    await event.reply(h.markdown('只有主人可以在与机器人的私聊里管理私信代答。'), {
      operationId: `${COMMAND_BY}:denied:${event.message.key}`,
    })
    return { kind: 'handled', by: COMMAND_BY }
  }
  const result = await runImReplyCommand(rt, command.rawInput, signal)
  const text = result.kind === 'error' ? result.text : (result.text ?? '已完成。')
  await event.reply(h.markdown(text), { operationId: `${COMMAND_BY}:reply:${event.message.key}` })
  return { kind: 'handled', by: COMMAND_BY }
}

/**
 * Claim `/im-reply` on the owner↔bot direct chat. Other messages fall through with `next()`.
 * @param rt - the shared runtime.
 * @returns nothing; the listener disposes with the plugin scope.
 */
export function startCommandListener(rt: ImReplyRuntime): void {
  rt.ctx.on('im/message', (event: ImMessageEvent, next: () => Promise<ImOutcome>) => handleImReplyMessage(rt, event, next), { prepend: true })
}
