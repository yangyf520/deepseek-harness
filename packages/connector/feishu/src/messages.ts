/** User-authorized Feishu message operations over the connector's CLI. */
import type { Context } from '@deepseek-ai/cordis'
import { CliCommandExecutor } from '@deepseek-ai/dsh-cli-account'
import { LarkCli, PROGRAM, parseJson } from './cli.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z as zod } from 'zod'
import { accountStatusSchema } from './account.ts'

/** One normalized inbound private message, channel-independent. */
export interface DmMessage {
  messageId: string
  chatId: string
  senderId: string
  senderType: string
  /** Display name of the sender as the channel reports it; empty when the channel names no sender. */
  senderName: string
  /** Extracted plain text; empty when the body carries no readable text. */
  text: string
  /** Epoch ms the channel stamps the message; 0 when it reports no readable time. */
  createTimeMs: number
  /** Position within this chat. */
  sequence: number
  deleted: boolean
}

/** Outcome of one owner-identity send. */
export interface SendResult {
  ok: boolean
  messageId?: string
  error?: string
}

/** Only a verified user with a nonempty open ID can own a direct-message operation. */
export type DmAuthStatus =
  | { connected: true; openId: string; userName?: string }
  | { connected: false; reason: 'unavailable' | 'unverified' }

/** User-authorized Feishu private-message operations. */
export interface DmProvider {
  /** Example peer identifier shown in usage text (for example `ou_…`). */
  readonly idHint: string
  /** Render epoch ms into this channel's search lower-bound token, which round-trips through {@link searchInbound}. */
  formatSearchTime(ms: number): string
  /**
   * Search inbound private messages at or after `since`, optionally restricted to `senderIds`.
   * @param opts.pageSize - messages per channel page.
   * @param opts.maxPages - channel pages to follow, default one; a caller that must drain its whole window passes more.
   */
  searchInbound(
    opts: { since: string; senderIds: readonly string[]; chatId?: string | undefined; pageSize: number; maxPages?: number | undefined },
    signal: AbortSignal,
  ): Promise<DmMessage[]>
  /** Latest messages first, confined to the requested chat. */
  history(chatId: string, limit: number, signal: AbortSignal): Promise<DmMessage[]>
  /** Send one private message to a peer as the owner, guarded by an idempotency key. */
  sendAsUser(
    opts: { peerId: string; text: string; idempotencyKey: string },
    signal: AbortSignal,
  ): Promise<SendResult>
  /** Check the signed-in CLI identity. */
  authStatus(signal: AbortSignal): Promise<DmAuthStatus>
  /** Whether draft text carries a channel-specific identifier that must not leave as a reply body. */
  leaksPlatformId(text: string): boolean
}

/** Feishu object ids (open/user/chat/message/client) that must never appear in an outbound reply. */
const FEISHU_ID = /(?:ou|om|oc|cli)_[0-9a-zA-Z]/

/** Reads a plain-text body out of a Feishu message content field (a JSON string for `text`/`post`). */
function extractText(content: unknown): string {
  if (typeof content !== 'string') return ''
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch (_notJson) { return content }
  if (parsed !== null && typeof parsed === 'object' && 'text' in parsed) {
    const text = parsed.text
    if (typeof text === 'string') return text
  }
  return ''
}

/** Render epoch ms as the ISO-8601-with-offset string lark-cli `--start` expects. */
function formatSearchTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number, w = 2): string => String(Math.abs(n)).padStart(w, '0')
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`
}

/**
 * Read one message timestamp. The search and history commands report `create_time` as a local wall-clock string
 * (`2026-12-15 22:25`, no seconds, no offset) rather than the epoch milliseconds the underlying OpenAPI returns, and
 * `--start` round-trips in the same local zone, so the string is parsed as local time. An all-digit value stays
 * treated as epoch ms, which is what a numeric field carries.
 */
function parseCreateTime(value: string | number | undefined): number {
  if (value === undefined) return 0
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const raw = value.trim()
  if (/^\d+$/u.test(raw)) return Number(raw)
  const iso = raw.replace(' ', 'T')
  const ms = Date.parse(/\d{2}:\d{2}$/u.test(iso) ? `${iso}:00` : iso)
  return Number.isFinite(ms) ? ms : 0
}

/** One search-result or history message as lark-cli emits it; validated, not cast. */
const searchItemSchema = zod.looseObject({
  message_id: zod.string().optional(),
  chat_id: zod.string().optional(),
  msg_type: zod.string().optional(),
  create_time: zod.union([zod.string(), zod.number()]).optional(),
  message_position: zod.union([zod.string(), zod.number()]).optional(),
  deleted: zod.boolean().optional(),
  sender: zod.looseObject({
    id: zod.string().optional(),
    name: zod.string().optional(),
    sender_type: zod.string().optional(),
  }).optional(),
  content: zod.unknown().optional(),
})

/**
 * Envelope of `+messages-search` and `+chat-messages-list`: both wrap their page in `data.messages`, and a bare
 * top-level `messages` list is accepted for a CLI that returns the items unwrapped. With `--page-all` the CLI
 * concatenates the pages it followed into that same list.
 */
const searchSchema = zod.looseObject({
  data: zod.looseObject({ messages: zod.array(searchItemSchema).optional() }).optional(),
  messages: zod.array(searchItemSchema).optional(),
})

/** Envelope of `+chat-messages-list`, on the same container key the search command uses. */
const historySchema = searchSchema

/** Envelope of `+messages-send` — the created message id when the send succeeded. */
const sendSchema = zod.looseObject({
  ok: zod.boolean().optional(),
  data: zod.looseObject({ message_id: zod.string().optional() }).optional(),
  message_id: zod.string().optional(),
  // A CLI failure carries `error` as a structured object (type, message, hint); a plain string stays accepted.
  error: zod.union([zod.string(), zod.looseObject({ type: zod.string().optional(), message: zod.string().optional() })]).optional(),
})

/** Map one validated search item to a normalized inbound message, or `undefined` when it lacks required ids. */
function normalize(item: zod.infer<typeof searchItemSchema>): DmMessage | undefined {
  const messageId = item.message_id
  const chatId = item.chat_id
  const senderId = item.sender?.id
  if (messageId === undefined || chatId === undefined || senderId === undefined) return undefined
  const position = item.message_position
  const sequence = typeof position === 'number' ? position : Number(position ?? 0)
  const senderName = item.sender?.name ?? ''
  return {
    messageId,
    chatId,
    senderId,
    senderType: item.sender?.sender_type ?? 'unknown',
    senderName,
    text: item.msg_type && item.msg_type !== 'text' ? '' : extractText(item.content),
    createTimeMs: parseCreateTime(item.create_time),
    sequence: Number.isFinite(sequence) ? sequence : 0,
    deleted: item.deleted === true,
  }
}

/** The lark-cli handle one plugin mount owns: the provider seam plus the lifecycle around it. */
export interface LarkHandle {
  readonly provider: DmProvider
  /** The absolute lark-cli executable, as the connector's managed `@larksuite/cli` package or `binDir` resolves it. */
  readonly executable: string
  /** Whether the executable is in place; the feishu connector row downloads a missing one on load. */
  installed(): boolean
  /** Aborts running commands and refuses later ones; settles once every owned command has settled. */
  dispose(): Promise<void>
}

/**
 * Build the Feishu provider over the connector-managed lark-cli.
 * @param subprocess - the subprocess runtime the executor and the connector's install script run through.
 * @param logger - receives the warning of a failed missing-CLI download.
 * @param opts - the executable directory override and the per-command deadline, both from validated configuration.
 * @returns the provider and its lifecycle handle.
 * @throws when `binDir` holds no executable `lark-cli`.
 */
export function createLarkHandle(
  subprocess: SubprocessRuntime,
  logger: Context['logger'],
  opts: { binDir: string | undefined; commandTimeoutMs: number },
): LarkHandle {
  const cli = new LarkCli(opts.binDir, subprocess, logger)
  const runner = new CliCommandExecutor(subprocess, {
    program: PROGRAM, executable: cli.executable, commandTimeoutMs: opts.commandTimeoutMs,
  })

  /** Run one command and parse its JSON stdout; errors omit arguments and private content. */
  async function runJson(args: readonly string[], signal: AbortSignal): Promise<unknown> {
    const result = await runner.run(args, signal)
    if (result.exitCode !== 0) {
      throw new Error(`Feishu ${args[1]} exited ${String(result.exitCode ?? 'a signal')}`)
    }
    return parseJson(args.slice(0, 2), result.stdout)
  }

  const provider: DmProvider = {
    idHint: 'ou_…',
    formatSearchTime,
    async searchInbound(options, signal) {
      const args = ['im', '+messages-search', '--as', 'user', '--sender-type', 'user', '--start', options.since,
        '--chat-type', 'p2p', '--no-reactions', '--page-size', String(options.pageSize), '--format', 'json']
      if (options.senderIds.length > 0) args.push('--sender', options.senderIds.join(','))
      if (options.chatId !== undefined) args.push('--chat-id', options.chatId)
      // Results come newest first, so a single page silently drops the older end of the window. The poll cursor then
      // advances past those messages and they are never answered, so a caller that must drain its window asks for
      // auto-pagination and the CLI follows `page_token` itself up to that page ceiling.
      const pages = options.maxPages ?? 1
      if (pages > 1) args.push('--page-all', '--page-limit', String(pages))
      const parsed = searchSchema.parse(await runJson(args, signal))
      const items = parsed.data?.messages ?? parsed.messages
      if (!items) throw new Error('Missing Feishu search results')
      const out: DmMessage[] = []
      for (const item of items) {
        const message = normalize(item)
        if (message !== undefined) out.push(message)
      }
      return out
    },
    async history(chatId, limit, signal) {
      const parsed = historySchema.parse(await runJson(
        ['im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId,
          '--order', 'desc', '--page-size', String(limit), '--format', 'json'],
        signal,
      ))
      const items = parsed.data?.messages ?? parsed.messages
      if (!items) throw new Error('Missing Feishu chat history')
      return items.slice(0, limit).map((item) => {
        const message = normalize({ ...item, chat_id: item.chat_id ?? chatId })
        if (!message || message.chatId !== chatId) throw new Error('Invalid Feishu chat history')
        return message
      })
    },
    async sendAsUser(options, signal) {
      const parsed = sendSchema.parse(await runJson(
        ['im', '+messages-send', '--as', 'user', '--user-id', options.peerId,
          '--msg-type', 'text', '--content', JSON.stringify({ text: options.text }),
          '--idempotency-key', options.idempotencyKey.slice(0, 50), '--format', 'json'],
        signal,
      ))
      const messageId = parsed.data?.message_id ?? parsed.message_id
      if (parsed.ok === false || parsed.error !== undefined) {
        const error = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.error?.type
        return { ok: false, error: error ?? 'send failed' }
      }
      return messageId ? { ok: true, messageId } : { ok: false, error: 'unknown_delivery' }
    },
    async authStatus(signal) {
      const raw = await runJson(['auth', 'status', '--verify', '--json'], signal).catch(() => undefined)
      const status = accountStatusSchema.safeParse(raw)
      if (!status.success) return { connected: false, reason: 'unavailable' }
      const user = status.data.identities.user
      if (!user.available || !user.verified || !user.openId) return { connected: false, reason: 'unverified' }
      return {
        connected: true, openId: user.openId,
        ...user.userName === undefined ? {} : { userName: user.userName },
      }
    },
    leaksPlatformId(text) {
      return FEISHU_ID.test(text)
    },
  }

  return {
    provider,
    executable: cli.executable,
    installed: () => cli.installed(),
    dispose: () => runner.dispose(),
  }
}
