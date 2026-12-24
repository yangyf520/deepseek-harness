/** User-authorized Feishu message operations over the connector's CLI. */
import type { Context } from '@deepseek-ai/cordis'
import { CliCommandExecutor } from '@deepseek-ai/dsh-cli-account'
import { LarkCli, PROGRAM, parseJson } from './cli.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z as zod } from 'zod'
import { accountStatusSchema, deviceLogin, NotConfigured } from './account.ts'

const documentUrl = /^https:\/\/[a-z0-9-]+\.(?:feishu\.cn|larksuite\.com)\/(?:wiki|docx)\/[a-zA-Z0-9_-]+$/u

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
  /** Unread media is routed to the owner without its resource keys or a partial caption. */
  attachment?: 'image' | 'file' | 'audio' | 'video' | 'mixed'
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
  | {
    connected: true
    openId: string
    userName?: string
    documents?: boolean
    replies?: boolean
    contacts?: boolean
    /** Required reply scopes absent from the current grant. Present only when `replies` is false. */
    missing?: string[]
  }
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
   * @param opts.maxPages - pages per CLI invocation. Values above one drain continuation tokens under a shared deadline.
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
  authStatus(signal: AbortSignal, feature?: 'documents' | 'replies' | 'identity'): Promise<DmAuthStatus>
  /** Whether draft text carries a channel-specific identifier that must not leave as a reply body. */
  leaksPlatformId(text: string): boolean
}

/** Feishu object ids (open/user/chat/message/client) that must never appear in an outbound reply. */
const FEISHU_ID = /(?:ou|om|oc|cli|\bimg|\bfile)_[0-9a-zA-Z]/u

/** Reads a plain-text body out of a Feishu message content field (a JSON string for `text`/`post`). */
function extractText(content: unknown): string {
  if (typeof content !== 'string') return ''
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch (_notJson) { return content }
  if (parsed === null || typeof parsed !== 'object') return content
  if ('text' in parsed) {
    const text = parsed.text
    if (typeof text === 'string') return text
  }
  const post = postSchema.safeParse(parsed)
  if (!post.success) return ''
  const lines = post.data.content.map(line => line.map(node => node.text ?? node.user_name ?? '').join(''))
  return [post.data.title ?? '', ...lines].filter(line => line.trim()).join('\n')
}

/** OpenAPI rich-text `body.content`: an optional title and paragraphs of tagged nodes. */
const postSchema = zod.object({
  title: zod.string().optional(),
  content: zod.array(zod.array(zod.looseObject({ text: zod.string().optional(), user_name: zod.string().optional() }))),
})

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
const messagePage = zod.looseObject({
  has_more: zod.boolean().optional(),
  page_token: zod.string().nullish(),
  messages: zod.array(searchItemSchema).optional(),
  message_ids: zod.array(zod.string()).optional(),
})

const searchSchema = messagePage.extend({ data: messagePage.optional(), ok: zod.literal(true).optional() })

/** OpenAPI history and mget wrap messages in `data.items`; `body.content` holds the same JSON text as CLI `content`. */
const openApiItemSchema = zod.looseObject({
  message_id: zod.string().optional(),
  chat_id: zod.string().optional(),
  msg_type: zod.string().optional(),
  create_time: zod.union([zod.string(), zod.number()]).optional(),
  message_position: zod.union([zod.string(), zod.number()]).optional(),
  deleted: zod.boolean().optional(),
  sender: zod.looseObject({
    id: zod.string().optional(),
    sender_type: zod.string().optional(),
    sender_name: zod.string().optional(),
  }).optional(),
  body: zod.looseObject({ content: zod.unknown().optional() }).optional(),
  content: zod.unknown().optional(),
})

const openApiPageSchema = zod.looseObject({
  code: zod.number().optional(),
  data: zod.looseObject({
    items: zod.array(openApiItemSchema).optional(),
    messages: zod.array(searchItemSchema).optional(),
    has_more: zod.boolean().optional(),
    page_token: zod.string().nullish(),
  }).optional(),
  items: zod.array(openApiItemSchema).optional(),
  messages: zod.array(searchItemSchema).optional(),
})

/** Envelope of `+messages-send` — the created message id when the send succeeded. */
const sendSchema = zod.looseObject({
  ok: zod.boolean().optional(),
  data: zod.looseObject({ message_id: zod.string().optional() }).optional(),
  message_id: zod.string().optional(),
  // A CLI failure carries `error` as a structured object (type, message, hint); a plain string stays accepted.
  error: zod.union([zod.string(), zod.looseObject({ type: zod.string().optional(), message: zod.string().optional() })]).optional(),
})

function attachmentKind(type: string | undefined, content: unknown): DmMessage['attachment'] {
  switch (type) {
    case 'image':
    case 'file':
    case 'audio':
    case 'video': return type
    case 'media': return 'video'
    case 'folder': return 'file'
    default:
      if (typeof content === 'string' && /\]\(img_|<(?:audio|video|file|folder|media|img)\b|"(?:image|file)_key"\s*:/iu.test(content)) return 'mixed'
      return undefined
  }
}

/**
 * Map one OpenAPI message onto the CLI search-item fields {@link normalize} reads.
 * @param item - history or mget item from `/open-apis/im/v1/messages`.
 * @returns the same message in the search-item fields used by private-message polling.
 */
function fromOpenApi(item: zod.infer<typeof openApiItemSchema>): zod.infer<typeof searchItemSchema> {
  const content = item.content ?? item.body?.content
  return {
    message_id: item.message_id, chat_id: item.chat_id, msg_type: item.msg_type, create_time: item.create_time,
    message_position: item.message_position, deleted: item.deleted, content,
    sender: item.sender && {
      id: item.sender.id, sender_type: item.sender.sender_type, name: item.sender.sender_name,
    },
  }
}

/** Map one validated search item to a normalized inbound message, or `undefined` when it lacks required ids. */
function normalize(item: zod.infer<typeof searchItemSchema>): DmMessage | undefined {
  const messageId = item.message_id
  const chatId = item.chat_id
  const senderId = item.sender?.id
  if (!messageId || !chatId || !senderId) return undefined
  const position = item.message_position
  const sequence = typeof position === 'number' ? position : Number(position ?? 0)
  const senderName = item.sender?.name ?? ''
  const attachment = attachmentKind(item.msg_type, item.content)
  const readable = !attachment && (!item.msg_type || item.msg_type === 'text' || item.msg_type === 'post')
  return {
    messageId,
    chatId,
    senderId,
    senderType: item.sender?.sender_type ?? 'unknown',
    senderName,
    text: readable ? extractText(item.content) : '',
    ...attachment && { attachment },
    createTimeMs: parseCreateTime(item.create_time),
    sequence: Number.isFinite(sequence) ? sequence : 0,
    deleted: item.deleted === true,
  }
}

/** The lark-cli handle one plugin mount owns: the provider seam plus the lifecycle around it. */
export interface LarkHandle {
  readonly provider: DmProvider
  login(offer: (link: string) => void, signal: AbortSignal, feature?: 'documents' | 'replies'): Promise<void | {
    reason: 'account' | 'required' | 'optional'
    missing: string[]
  }>
  logout(signal: AbortSignal): Promise<void>
  /** Resolve only this account's direct chat with the connected app bot. */
  approvalChat(botOpenId: string, signal: AbortSignal): Promise<string | undefined>
  /**
   * Read the signed-in user's staff number and custom department numbers.
   * Missing directory permission leaves the fields absent.
   * @param signal - deadline for the contact and department reads.
   * @returns directory fields the current user grant can read.
   */
  directory(signal: AbortSignal): Promise<{ employeeNo?: string; departmentName?: string; departmentId?: string }>
  contacts(query: string, signal: AbortSignal): Promise<{ openId: string; name: string }[]>
  /** Search one operator-selected Wiki space. Never fall back to the whole account. */
  searchSpace(space: string, query: string, signal: AbortSignal): Promise<{ title: string; summary: string }[]>
  /** Only a named personal profile can search and read its current documents. */
  readonly personalDocs?: {
    search(query: string, signal: AbortSignal): Promise<{ title: string; url: string }[]>
    read(url: string, signal: AbortSignal): Promise<{ title: string; revision_id: number; content: string } | undefined>
  }
  /** Read one configured heading at the current revision without expanding the comments sidecar. */
  readSection(document: string, heading: string, revision: number, signal: AbortSignal): Promise<string | undefined>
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
  opts: {
    binDir: string | undefined
    commandTimeoutMs: number
    queryApproval?: ((self: string, signal: AbortSignal) => Promise<unknown>) | undefined
    web?: (() => {
      canSearch?(): Promise<boolean>
      token(): Promise<string | undefined>
      login(offer: (link: string) => void, signal: AbortSignal): Promise<void>
      logout(): Promise<void>
    } | undefined) | undefined
    tenant?: (() => string | undefined) | undefined
    personal?: { appId: string; owner: string } | undefined
  },
): LarkHandle {
  const cli = new LarkCli(opts.binDir, subprocess, logger)
  const runner = new CliCommandExecutor(subprocess, {
    program: PROGRAM, executable: cli.executable, commandTimeoutMs: opts.commandTimeoutMs,
  })

  const web = () => opts.binDir === undefined ? opts.web?.() : undefined
  const personal = opts.personal
  let usingWeb = false
  const profile = personal ? ['--profile', personal.owner] : []
  // Feishu user-identity message reads require im:message:readonly plus the p2p scope.
  // lark-cli search still validates reaction access even when `--no-reactions` is set.
  // History and mget shortcuts also demand group-message access, so private reads use the OpenAPI instead.
  const replies = ['search:message', 'im:message:readonly', 'im:message.p2p_msg:get_as_user', 'im:message.send_as_user', 'im:message.reactions:read']
  const documents = ['docx:document:readonly', 'search:docs:read']
  const contacts = [
    'contact:user:search', 'im:chat:read', 'contact:user.basic_profile:readonly',
    'contact:contact.base:readonly', 'contact:user.employee_number:read',
    'contact:user.department:readonly', 'contact:department.base:readonly',
  ]

  /** Run one command and parse its JSON stdout; errors omit arguments and private content. */
  async function runJson(args: readonly string[], signal: AbortSignal): Promise<unknown> {
    const userCommand = personal && (args[0] === 'im' || args[0] === 'contact' || args[0] === 'api')
    const token = userCommand ? await web()?.token() : undefined
    if (token) usingWeb = true
    if (userCommand && usingWeb && !token) throw new Error('Feishu Web authorization unavailable')
    const result = token && personal ? await runner.run(args, signal, { env: {
      LARKSUITE_CLI_APP_ID: personal.appId, LARKSUITE_CLI_USER_ACCESS_TOKEN: token,
      LARKSUITE_CLI_STRICT_MODE: 'user', LARKSUITE_CLI_BRAND: 'feishu',
      LARKSUITE_CLI_APP_SECRET: '', LARKSUITE_CLI_TENANT_ACCESS_TOKEN: '', LARKSUITE_CLI_AUTH_PROXY: '',
      LARKSUITE_CLI_PROFILE: '', LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE: '',
    } }) : await runner.run([...args, ...profile], signal)
    if (result.exitCode !== 0) {
      throw new Error(`Feishu ${args[1]} exited ${String(result.exitCode ?? 'a signal')}`)
    }
    return parseJson(args.slice(0, 2), result.stdout)
  }

  /**
   * Load private-message details when search returns only IDs.
   * @param ids - message IDs from an ID-only search page.
   * @param signal - deadline shared with the surrounding search.
   * @returns search items for those IDs.
   */
  async function loadMessages(ids: readonly string[], signal: AbortSignal): Promise<zod.infer<typeof searchItemSchema>[]> {
    if (ids.length === 0) return []
    const parsed = openApiPageSchema.parse(await runJson(
      ['api', 'GET', '/open-apis/im/v1/messages/mget', '--as', 'user', '--params', JSON.stringify({
        message_ids: [...ids], user_id_type: 'open_id',
      }), '--format', 'json'],
      signal,
    ))
    if (parsed.code !== undefined && parsed.code !== 0) throw new Error('Missing Feishu search results')
    const items = parsed.data?.messages ?? parsed.messages
      ?? (parsed.data?.items ?? parsed.items)?.map(fromOpenApi)
    if (!items) throw new Error('Missing Feishu search results')
    return items
  }

  const provider: DmProvider = {
    idHint: 'ou_…',
    formatSearchTime,
    async searchInbound(options, signal) {
      const args = ['im', '+messages-search', '--as', 'user', '--sender-type', 'user', '--start', options.since,
        '--chat-type', 'p2p', '--no-reactions', '--page-size', String(options.pageSize), '--format', 'json']
      if (options.senderIds.length > 0) args.push('--sender', options.senderIds.join(','))
      if (options.chatId !== undefined) args.push('--chat-id', options.chatId)
      const pages = options.maxPages ?? 1
      if (pages > 1) args.push('--page-all', '--page-limit', String(pages))
      const scan = AbortSignal.any([signal, AbortSignal.timeout(opts.commandTimeoutMs)])
      const seen = new Set<string>()
      const messages = new Map<string, DmMessage>()
      let token: string | undefined
      for (;;) {
        scan.throwIfAborted()
        const request = token ? [...args, '--page-token', token] : args
        const parsed = searchSchema.parse(await runJson(request, scan))
        scan.throwIfAborted()
        let items = parsed.data?.messages ?? parsed.messages
        if (!items) {
          const ids = parsed.data?.message_ids ?? parsed.message_ids
          if (!ids) throw new Error('Missing Feishu search results')
          items = await loadMessages(ids, scan)
        }
        for (const item of items) {
          const message = normalize(item)
          if (!message) throw new Error('Invalid Feishu search result')
          if (!messages.has(message.messageId)) messages.set(message.messageId, message)
        }
        const more = parsed.data?.has_more ?? parsed.has_more
        token = parsed.data?.page_token ?? parsed.page_token ?? undefined
        if (pages === 1 || more === false || (more === undefined && !token && items.length < pages * options.pageSize)) {
          return [...messages.values()]
        }
        if (!token?.trim() || seen.has(token)) throw new Error('Incomplete Feishu search window')
        seen.add(token)
      }
    },
    async history(chatId, limit, signal) {
      const parsed = openApiPageSchema.parse(await runJson(
        ['api', 'GET', '/open-apis/im/v1/messages', '--as', 'user', '--params', JSON.stringify({
          container_id_type: 'chat', container_id: chatId, page_size: limit,
          sort_type: 'ByCreateTimeDesc', user_id_type: 'open_id',
        }), '--format', 'json'],
        signal,
      ))
      if (parsed.code !== undefined && parsed.code !== 0) throw new Error('Missing Feishu chat history')
      const items = parsed.data?.messages ?? parsed.messages
        ?? (parsed.data?.items ?? parsed.items)?.map(fromOpenApi)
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
        return { ok: false, error: 'send failed' }
      }
      return messageId ? { ok: true, messageId } : { ok: false, error: 'unknown_delivery' }
    },
    async authStatus(signal, feature = 'replies') {
      const grant = feature === 'documents' ? undefined : web()
      const access = await grant?.token().catch(() => null)
      if (access === null || (feature !== 'documents' && usingWeb && !access)) return { connected: false, reason: 'unverified' }
      if (personal && access) {
        usingWeb = true
        const contactsGranted = feature === 'identity' && grant?.canSearch ? await grant.canSearch() : undefined
        const docs = feature === 'identity' && await provider.authStatus(signal, 'documents')
        return { connected: true, openId: personal.owner, replies: true, documents: !!docs && docs.connected,
          ...contactsGranted !== undefined && { contacts: contactsGranted } }
      }
      const raw = await runJson(['auth', 'status', '--verify', '--json'], signal).catch(() => undefined)
      const status = accountStatusSchema.safeParse(raw)
      if (!status.success) return { connected: false, reason: 'unavailable' }
      const user = status.data.identities.user
      if (personal && (status.data.appId !== personal.appId || user.openId !== personal.owner)) {
        return { connected: false, reason: 'unverified' }
      }
      if (!user.available || !user.verified || !user.openId) return { connected: false, reason: 'unverified' }
      const scopes = new Set(user.scope?.split(/[\s,]+/u))
      const hasDocs = documents.every(scope => scopes.has(scope))
      const hasReplies = replies.every(scope => scopes.has(scope))
      if ((feature === 'documents' && !hasDocs) || (feature === 'replies' && !hasReplies)) {
        return { connected: false, reason: 'unverified' }
      }
      if (personal && opts.tenant) {
        const tenant = opts.tenant()
        if (!tenant) return { connected: false, reason: 'unverified' }
        const info = await runJson(['api', 'GET', '/open-apis/authen/v1/user_info', '--as', 'user'], signal).catch(() => undefined)
        const parsed = zod.object({ data: zod.object({ open_id: zod.literal(personal.owner), tenant_key: zod.literal(tenant) }) })
        if (!parsed.safeParse(info).success || tenant !== opts.tenant()) return { connected: false, reason: 'unverified' }
      }
      return {
        connected: true, openId: user.openId,
        ...personal && { documents: hasDocs, replies: hasReplies },
        ...personal && !hasReplies ? { missing: replies.filter(scope => !scopes.has(scope)) } : {},
        ...user.userName === undefined ? {} : { userName: user.userName },
      }
    },
    leaksPlatformId(text) {
      return FEISHU_ID.test(text)
    },
  }

  /** Provision only a missing named profile. A status failure must never overwrite an existing account. */
  async function prepare(signal: AbortSignal): Promise<void> {
    if (!personal) throw new Error('Missing personal profile')
    const args = ['auth', 'status', '--json', ...profile]
    const status = await runner.run(args, signal)
    if (status.exitCode === 0) {
      const app = zod.object({
        appId: zod.string(),
        identities: zod.object({ user: zod.object({ openId: zod.string().optional() }) }).optional(),
      }).parse(parseJson(['auth', 'status'], status.stdout))
      if (app.appId !== personal.appId) throw new Error('Feishu application mismatch')
      if (app.identities?.user.openId && app.identities.user.openId !== personal.owner) throw new Error('Feishu account mismatch')
      return
    }
    const missing = NotConfigured.safeParse(parseJson(['auth', 'status'], status.stderr || status.stdout))
    const secret = process.env.OAUTH_APP_SECRET
    if (!missing.success || opts.binDir || !secret || process.env.OAUTH_APP_ID !== personal.appId) {
      throw new Error('Feishu profile unavailable')
    }
    const init = await runner.run(['config', 'init', '--name', personal.owner, '--app-id', personal.appId,
      '--app-secret-stdin'], signal, { stdin: secret })
    if (init.exitCode !== 0) throw new Error('Feishu profile setup failed')
  }

  return {
    provider,
    async login(offer, signal, feature = 'replies') {
      if (!personal) throw new Error('Missing personal profile')
      if (feature === 'replies' && !await web()?.token().catch(() => undefined)) usingWeb = false
      await prepare(signal)
      const current = await provider.authStatus(signal, 'identity')
      if (current.connected && current[feature]) return
      const required = feature === 'documents' ? documents : replies
      const optional = feature === 'documents' ? [] : contacts
      const retained = current.connected && current.documents
        ? documents
        : current.connected && current.replies ? [...replies, ...contacts] : []
      const result = await deviceLogin(options => runner.run(
        ['auth', 'login', '--scope', [...required, ...optional, ...retained].join(' '), '--json', ...profile],
        signal, options), (link) => {
        const url = new URL(link)
        if (url.protocol === 'https:' && /(^|\.)(feishu\.cn|larksuite\.com)$/u.test(url.hostname)) offer(url.href)
      })
      if (result.user_open_id !== personal.owner) {
        if (!opts.tenant) await this.logout(signal)
        return { reason: 'account', missing: [] }
      }
      const missing = required.filter(scope => result.missing.includes(scope))
      if (missing.length) {
        if (!current.connected || (!current.documents && !current.replies)) await this.logout(signal)
        return { reason: 'required', missing }
      }
      const skipped = optional.filter(scope => result.missing.includes(scope))
      if (skipped.length) return { reason: 'optional', missing: skipped }
    },
    async logout(signal) {
      const grant = web()
      if (grant && await grant.token()) return grant.logout()
      if (!personal) throw new Error('Missing personal profile')
      if (opts.tenant) {
        const status = accountStatusSchema.parse(await runJson(['auth', 'status', '--json'], signal))
        if (status.appId !== personal.appId || status.identities.user.openId !== personal.owner) throw new Error('Cannot verify the account to disconnect')
      }
      const result = await runner.run(['auth', 'logout', '--json', ...profile], signal)
      if (result.exitCode !== 0) throw new Error('Feishu sign-out failed')
    },
    async approvalChat(botOpenId, signal) {
      if (!personal || !botOpenId || botOpenId === personal.owner) return undefined
      const raw = opts.queryApproval ? await opts.queryApproval(botOpenId, signal)
        : await runJson(['api', 'POST', '/open-apis/im/v1/chat_p2p/batch_query', '--as', 'bot',
          '--params', JSON.stringify({ user_id_type: 'open_id' }), '--data', JSON.stringify({ chatter_ids: [personal.owner] })], signal)
      const result = zod.object({ data: zod.object({ p2p_chats: zod.array(zod.object({
        chat_id: zod.string().regex(/^oc_[a-zA-Z0-9_-]+$/u), chatter_id1: zod.string(), chatter_id2: zod.string(),
      })).length(1) }) }).safeParse(raw)
      const pair = result.data?.data.p2p_chats[0]
      if (!pair) return undefined
      const participants = [pair.chatter_id1, pair.chatter_id2]
      return participants.includes(botOpenId) && participants.includes(personal.owner) ? pair.chat_id : undefined
    },
    async directory(signal) {
      if (!personal) return {}
      const text = (value: unknown) => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
      const envelope = zod.object({
        ok: zod.boolean().optional(), code: zod.number().optional(),
        data: zod.object({
          user: zod.object({
            employee_no: zod.string().optional(), department_ids: zod.array(zod.string()).optional(),
          }).optional(),
          department: zod.object({ name: zod.string().optional(), department_id: zod.string().optional() }).optional(),
        }).optional(),
      })
      try {
        const user = envelope.parse(await runJson(['api', 'GET', `/open-apis/contact/v3/users/${personal.owner}`, '--as', 'user',
          '--params', JSON.stringify({ user_id_type: 'open_id', department_id_type: 'department_id' }), '--format', 'json'], signal))
        if (user.ok === false || (user.code !== undefined && user.code !== 0) || !user.data?.user) return {}
        const directory: { employeeNo?: string; departmentName?: string; departmentId?: string } = {}
        const employeeNo = text(user.data.user.employee_no)
        if (employeeNo) directory.employeeNo = employeeNo
        const names: string[] = []
        const numbers: string[] = []
        for (const id of user.data.user.department_ids ?? []) {
          if (!id) continue
          const dept = envelope.parse(await runJson(['api', 'GET', `/open-apis/contact/v3/departments/${encodeURIComponent(id)}`, '--as', 'user',
            '--params', JSON.stringify({ department_id_type: 'department_id' }), '--format', 'json'], signal))
          if (dept.ok === false || (dept.code !== undefined && dept.code !== 0) || !dept.data?.department) continue
          const name = text(dept.data.department.name)
          const number = text(dept.data.department.department_id)
          if (name) names.push(name)
          if (number) numbers.push(number)
        }
        if (names.length) directory.departmentName = names.join('、')
        if (numbers.length) directory.departmentId = numbers.join('、')
        return directory
      } catch {
        // Directory fields stay absent when the signed-in profile cannot read contact data.
        return {}
      }
    },
    async contacts(query, signal) {
      const raw = await runJson(['contact', '+search-user', '--as', 'user', '--query=' + query, '--format', 'json'], signal)
      const user = zod.object({ open_id: zod.string().regex(/^ou_[a-zA-Z0-9_-]+$/u), localized_name: zod.string() })
      return zod.object({ data: zod.object({ users: zod.array(user) }) }).parse(raw).data.users
        .filter(item => item.open_id !== personal?.owner).map(item => ({ openId: item.open_id, name: item.localized_name }))
    },
    ...personal && { personalDocs: {
      async search(query: string, signal: AbortSignal) {
        if (!/^.{1,30}$/u.test(query.trim())) return []
        const raw = await runJson(['drive', '+search', '--as', 'user', '--query=' + query.trim(), '--format', 'json'], signal)
        const page = zod.object({ results: zod.array(zod.object({
          title: zod.string().optional(), title_highlighted: zod.string().optional(), url: zod.string().optional(),
        })) })
        const result = zod.union([page, zod.object({ data: page })]).parse(raw)
        const rows = 'data' in result ? result.data.results : result.results
        return rows.flatMap((row) => {
          const title = (row.title ?? row.title_highlighted ?? '').replace(/<\/?hb?>/gu, '').trim()
          return title && row.url && documentUrl.test(row.url) ? [{ title, url: row.url }] : []
        })
      },
      async read(url: string, signal: AbortSignal) {
        if (!documentUrl.test(url)) return undefined
        const raw = await runJson(['docs', '+fetch', '--as', 'user', '--doc', url, '--doc-format', 'markdown', '--format', 'json'], signal)
        const result = zod.object({ ok: zod.literal(true).optional(), data: zod.object({ document: zod.object({
          title: zod.string().optional().default(''), revision_id: zod.number().int().nonnegative(), content: zod.string().min(1),
        }) }) }).safeParse(raw)
        return result.success ? result.data.data.document : undefined
      },
    } },
    async searchSpace(space, query, signal) {
      if (!/^[a-zA-Z0-9_]+$/u.test(space) || !query.trim() || !/^.{1,30}$/u.test(query)) return []
      const raw = await runJson(['drive', '+search', '--as', 'user', '--space-ids', space, '--query=' + query, '--format', 'json'], signal)
      const page = zod.object({ results: zod.array(zod.object({
        title: zod.string().optional(), title_highlighted: zod.string().optional(), summary_highlighted: zod.string().optional(),
      })) })
      const parsed = zod.union([page, zod.object({ data: page })]).safeParse(raw)
      if (!parsed.success) throw new Error('Invalid Feishu space search response')
      const results = 'data' in parsed.data ? parsed.data.data.results : parsed.data.results
      const plain = (value: string) => value.replace(/<\/?hb?>/gu, '').trim()
      return results.map(item => ({
        title: plain(item.title ?? item.title_highlighted ?? ''), summary: plain(item.summary_highlighted ?? ''),
      })).filter(item => item.title)
    },
    async readSection(document, heading, revision, signal) {
      if (![document, heading].every(id => /^[a-zA-Z0-9_-]+$/u.test(id) && !id.startsWith('-'))) return undefined
      const raw = await runJson(['docs', '+fetch', '--as', 'user', '--doc', document, '--scope', 'section',
        '--start-block-id', heading, '--doc-format', 'markdown'], signal)
      const parsed = zod.object({
        ok: zod.literal(true).optional(),
        data: zod.object({ document: zod.object({
          document_id: zod.literal(document), revision_id: zod.literal(revision), content: zod.string().trim().min(1),
        }) }),
      }).safeParse(raw)
      return parsed.success ? parsed.data.data.document.content : undefined
    },
    executable: cli.executable,
    installed: () => cli.installed(),
    dispose: () => runner.dispose(),
  }
}
