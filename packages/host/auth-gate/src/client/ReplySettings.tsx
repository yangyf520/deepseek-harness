/** Personal Feishu settings. Authorization secrets never enter browser storage. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { control, divided, note, row, section, SettingsCard, SettingsTab } from './SettingsTab.tsx'
import { QRCodeSVG } from 'qrcode.react'

/** Chinese identity dictionary entries. */
export const replyZh = {
  docsGrant: '授权飞书文档', docsReady: '飞书文档已授权', replyRelogin: '登录已过期或飞书应用已变更，请重新登录。',
  signInAgain: '重新登录',
  reply: '私信代答', replyHint: 'AI 为范围内的私信拟稿，你在飞书逐条确认后才发送。', replyAccess: '飞书授权',
  replyOff: '已关闭', replyOn: '运行中', replyAuth: '请用当前飞书账号打开授权页或扫码确认。', replyLink: '打开飞书授权页',
  replyOffline: '机器人未连接，已暂停代答。', replyBlockedChat: '审批私聊未获准接入，请检查机器人配置。',
  replyHow: '私聊飞书机器人，发送 /im-reply status。', replyRetry: '重试',
  replyError: '操作未确认，请重试。', replyMissing: '当前账号未配置代答，请联系部署者。', replyFailed: '授权未完成，请重试。',
  replyAccount: '账号不一致，请用当前账号扫码。',
  replyRequired: '缺少必需权限，代答未开启。',
  replyOptional: '部分权限未授予。',
  replyDraftFailed: '拟稿失败，请手动核对飞书私信。',
  replyDegraded: '读取私信或投递审批失败，请检查飞书授权和机器人。', replyLogin: '重新授权', replyLogout: '解除授权',
  replyConfirm: '确定关闭代答并断开文档和代答共用的飞书账号？', replyCancel: '取消授权', replyScope: '代答范围',
  selected: '指定联系人', all: '全员', except: '不代答名单',
  replySearchHint: '加入代答名单或不代答名单。', replyExcludeHint: '将联系人加入不代答名单。',
  replyTitle: '搜索联系人', replyBlock: '不代答', replyGrant: '授权私信代答', replyConnected: '代答已授权',
  replyBlocked: '暂无排除的联系人', replySearchError: '搜索失败，请检查飞书联系人权限。', replyAllow: '加入代答名单',
  replyConsent: '全员模式会检索所有私信。除不代答名单外，消息将交给 AI 拟稿。确认继续？',
  replyEmpty: '名单为空时不处理私信。',
  replySearch: '输入姓名', replyFind: '搜索', replyRemove: '移除', replyNone: '没有找到联系人',
  replyChange: '修改范围或名单后，待审批草稿将失效。', replyUnavailable: '先授权飞书即可搜索，无需开启代答。',
} as const

/** English identity dictionary entries. */
export const replyEn: Record<keyof typeof replyZh, string> = {
  docsGrant: 'Authorize Feishu documents', docsReady: 'Feishu documents connected', replyRelogin: 'Session expired or Feishu app changed. Sign in again.',
  signInAgain: 'Sign in again',
  reply: 'Private replies', replyHint: 'AI drafts replies in scope. You approve each one in Feishu before sending.', replyAccess: 'Feishu access',
  replyOff: 'Off', replyOn: 'Running', replyAuth: 'Open the authorization page or scan with your current Feishu account.', replyLink: 'Open Feishu authorization',
  replyOffline: 'Replies paused while the bot is offline.', replyBlockedChat: 'Check the bot’s allowed chats and users.',
  replyHow: 'Send /im-reply status to the bot in a direct chat to link approvals.', replyRetry: 'Retry',
  replyError: 'Action unconfirmed. Try again.', replyMissing: 'Private replies are unavailable for this account. Contact your administrator.',
  replyFailed: 'Authorization incomplete. Check your account and permissions and retry.',
  replyAccount: 'Scan again with the Feishu account you signed in with.',
  replyRequired: 'Private replies are off. Check app permissions and authorize again. Missing permissions',
  replyOptional: 'Access retained. Some features are limited. Missing permissions',
  replyDraftFailed: 'Drafting failed. Check your Feishu messages.',
  replyDegraded: 'Could not read messages or deliver approvals. Check access and the bot.', replyLogin: 'Authorize again', replyLogout: 'Disconnect',
  replyConfirm: 'Disable replies and disconnect Feishu for both documents and replies?', replyCancel: 'Cancel authorization', replyScope: 'Reply to',
  selected: 'Selected contacts', all: 'All contacts', except: 'Excluded contacts',
  replySearchHint: 'Search to include or exclude a contact.', replyExcludeHint: 'Search to exclude a contact from replies.',
  replyTitle: 'Find contacts', replyBlock: 'Exclude', replyGrant: 'Authorize private replies', replyConnected: 'Replies connected',
  replyBlocked: 'No excluded contacts', replySearchError: 'Search failed. Check Feishu contact permissions.', replyAllow: 'Include',
  replyConsent: 'All private messages will be searched. Messages in scope go to the model even if no reply is sent. Change scope and discard pending drafts?',
  replyEmpty: 'No contacts selected. No messages will be processed.',
  replySearch: 'Find a Feishu contact', replyFind: 'Search', replyRemove: 'Remove', replyNone: 'No contacts found',
  replyChange: 'Editing contacts or scope cancels all pending drafts.', replyUnavailable: 'Authorize Feishu to search and add contacts.',
}

type Scope = 'selected' | 'all'
interface Contact { openId: string; name: string }
interface Status {
  enabled: boolean
  running: boolean
  account: string
  documents: boolean
  pending: boolean
  link: string
  failed: boolean
  issue?: { reason: 'account' | 'required' | 'optional'; missing: string[] }
  binding: 'ready' | 'manual' | 'offline' | 'blocked'
  bound: boolean
  draftFailed: boolean
  degraded: boolean
  scope: Scope
  excluded: Contact[]
  contacts: Contact[]
  results: Contact[]
}

/**
 * @param props - localized identity panel copy.
 * @returns current consent and account controls.
 */
export function ReplySettings({ t }: { t: (key: keyof typeof replyZh | 'loading') => string }) {
  const [state, setState] = useState<Status>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState<'replyMissing' | 'replyError' | 'replySearchError' | 'replyRelogin'>()
  const [busy, setBusy] = useState(false)
  const [searched, setSearched] = useState(false)
  const active = useRef<AbortController | null>(null)
  const run = useCallback(async (action: string, data: object = {}) => {
    if (active.current) {
      if (action === 'poll') return
      active.current.abort()
    }
    const controller = new AbortController()
    active.current = controller
    if (action !== 'poll') setBusy(true)
    setError(undefined)
    try {
      const response = await fetch('/auth/im-reply', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...data }),
      })
      if ([401, 403, 404].includes(response.status)) {
        setState(undefined)
        setError(response.status === 403 ? 'replyMissing' : 'replyRelogin')
        return
      }
      if (!response.ok) { setError(action === 'search' ? 'replySearchError' : 'replyError'); return }
      const status = await response.json() as Status
      if (controller.signal.aborted) return
      if (action === 'poll') {
        setState(previous => previous?.account && previous.account === status.account && previous.scope === status.scope
          ? { ...status, results: previous.results } : status)
      } else {
        setState(status)
        setSearched(action === 'search')
        if (action === 'add' || action === 'scope' || action === 'logout') setQuery('')
      }
    } catch (_error) {
      if (!controller.signal.aborted) setError('replyError')
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }, [])
  useEffect(() => {
    void run('status')
    return () => { active.current?.abort(); active.current = null }
  }, [run])
  useEffect(() => {
    if (busy || error || !state || state.failed || (!state.pending && !state.account)) return
    const waiting = state.pending || (state.enabled && !state.running && state.binding !== 'blocked')
    const timer = setTimeout(() => { void run('poll') }, waiting ? 2000 : 30000)
    return () => { clearTimeout(timer) }
  }, [state, busy, error, run])
  const status = !state ? 'loading' : state.issue?.reason === 'account' ? 'replyAccount'
    : state.issue?.reason === 'required' ? 'replyRequired' : state.failed ? 'replyFailed'
      : state.pending ? 'replyAuth' : !state.enabled ? state.account ? 'replyConnected' : 'replyOff'
        : !state.account ? 'replyFailed' : state.binding === 'offline' ? 'replyOffline' : state.binding === 'blocked' ? 'replyBlockedChat'
          : !state.bound ? 'replyHow' : state.draftFailed ? 'replyDraftFailed' : state.degraded || !state.running ? 'replyDegraded' : 'replyOn'
  const needsAuthorization = state && (state.failed || state.issue || (state.enabled && !state.account))
  const retry = error === 'replyError' || status === 'replyBlockedChat' || status === 'replyDegraded' || status === 'replyHow'
  const canSearch = Boolean(state?.account && !state.pending && !state.issue?.missing.includes('contact:user:search'))
  const searchHint = canSearch
    ? state?.scope === 'selected' ? 'replySearchHint' : 'replyExcludeHint'
    : state?.issue?.missing.includes('contact:user:search') ? 'replySearchError' : 'replyUnavailable'
  const enable = (action: 'login' | 'enable') => {
    if (state?.scope === 'selected' || globalThis.confirm(t('replyConsent'))) void run(action, { consent: state?.scope === 'all' })
  }
  const button = (label: keyof typeof replyZh, click: () => void) =>
    <Button variant="outline" size="sm" onClick={click}>{t(label)}</Button>
  return <SettingsTab title={t('reply')} hint={t('replyHint')} busy={busy} action={state &&
    <Switch label={t('reply')} disabled={busy || state.pending} checked={state.enabled} onChange={(next) => {
      if (next) enable('enable')
      else void run('disable')
    }} />
  }>
    {error && <div role="alert">{t(error)}</div>}
    {(error === 'replyRelogin' || error === 'replyMissing') && <a href="/auth/logout">{t('signInAgain')}</a>}
    {!state && busy && <div role="status">{t('loading')}</div>}
    {state && <>
      <SettingsCard>
        <section style={section}>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <strong>{t('replyAccess')}</strong>
            {state.pending && button('replyCancel', () => void run('disable'))}
            {retry && button('replyRetry', () => void run('status'))}
          </div>
          <div style={row}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {!state.pending && state.account && <span style={{ fontSize: 12 }}>{state.account}</span>}
              {status === 'replyOn'
                ? <span role="status" aria-label={t(status)} title={t(status)} style={{ display: 'inline-block', marginInlineStart: 8,
                  width: 8, height: 8, borderRadius: '50%', verticalAlign: 'middle', background: 'var(--dsw-alias-state-success-primary,#22c55e)' }} />
                : <div role="status" style={note}>{t(status)}</div>}
            </div>
            {!state.pending && <div style={{ ...row, marginInlineStart: 'auto', justifyContent: 'flex-end' }}>
              {needsAuthorization && button('replyLogin', () => {
                if (state.enabled) enable('login')
                else void run('authorize')
              })}
              {!needsAuthorization && !state.account && button('replyGrant', () => void run('authorize'))}
              {state.documents ? <span>{t('docsReady')}</span> : button('docsGrant', () => void run('documents'))}
              {(state.account || state.documents) && button('replyLogout', () => { if (globalThis.confirm(t('replyConfirm'))) void run('logout') })}
            </div>}
          </div>
          {state.issue && <div style={note}>
            {state.issue.reason === 'optional' && <div>{t('replyOptional')}</div>}
            {state.issue.missing.map(scope => <div key={scope}>{scope}</div>)}
          </div>}
          {state.pending && <>
            <div style={row}>
              {state.link && <a href={state.link} target="_blank" rel="noreferrer" style={control}>{t('replyLink')}</a>}
            </div>
            {state.link && <QRCodeSVG value={state.link} size={160} marginSize={4} style={{ maxWidth: '100%', height: 'auto' }} />}
          </>}
        </section>
        <section style={divided}>
          <label style={row}>
            <span style={{ flex: '1 1 210px' }}>
              <strong>{t('replyScope')}</strong>
              <span style={{ ...note, display: 'block', marginTop: 4 }}>{t('replyChange')}</span>
            </span>
            <select style={control} value={state.scope} onChange={(event) => {
              const scope = event.target.value
              if (scope === 'selected' || !state.enabled || globalThis.confirm(t('replyConsent'))) void run('scope', { scope, consent: true })
            }}>
              {(['all', 'selected'] as const).map(scope => <option key={scope} value={scope}>{t(scope)}</option>)}
            </select>
          </label>
        </section>
      </SettingsCard>
      <SettingsCard>
        <section style={section}>
          <form style={row} onSubmit={(event) => {
            event.preventDefault()
            if (canSearch && query.trim()) void run('search', { query: query.trim() })
          }}>
            <div style={{ flex: '1 1 210px' }}>
              <strong>{t('replyTitle')}</strong>
              <div style={{ ...note, marginTop: 4 }}>{t(searchHint)}</div>
            </div>
            <div style={{ ...row, flex: '1 1 240px', maxWidth: 258, marginInlineStart: 'auto', minWidth: 0, flexWrap: 'nowrap' }}>
              <input type="search" style={{ ...control, flex: '1 1 140px' }} required maxLength={80} value={query}
                placeholder={t('replySearch')} aria-label={t('replySearch')}
                onChange={(event) => { setQuery(event.target.value); setSearched(false) }} />
              <Button type="submit" size="sm" variant="outline"
                disabled={!canSearch || !query.trim()}>{t('replyFind')}</Button>
            </div>
          </form>
          {canSearch && searched && !state.results.length && <div role="status">{t('replyNone')}</div>}
          {canSearch && searched && state.results.map((item) => {
            const excluded = state.excluded.some(peer => peer.openId === item.openId)
            const selected = state.contacts.some(peer => peer.openId === item.openId)
            return <div style={row} key={item.openId}>
              <span style={{ flex: 1 }}>{item.name || item.openId}</span>
              {excluded ? t('except') : <>
                {state.scope === 'selected' && (selected ? t('selected')
                  : button('replyAllow', () => void run('add', { scope: 'selected', openId: item.openId })))}
                {button('replyBlock', () => void run('add', { scope: 'except', openId: item.openId }))}
              </>}
            </div>
          })}
        </section>
        {(['selected', 'except'] as const).map((scope) => {
          if (scope === 'selected' && state.scope === 'all') return null
          const contacts = scope === 'except' ? state.excluded : state.contacts
          return <section style={divided} key={scope}>
            <strong>{t(scope)} ({contacts.length})</strong>
            {!contacts.length && <div style={note}>{t(scope === 'except' ? 'replyBlocked' : 'replyEmpty')}</div>}
            {contacts.map((item, index) => <div key={item.openId} style={{ ...row, justifyContent: 'space-between',
              borderTop: index ? '1px dashed var(--dsw-alias-border-l2,#8886)' : undefined, paddingTop: index ? 8 : 0 }}>
              {item.name || item.openId}
              {button('replyRemove', () => {
                if (scope !== 'except' || !state.enabled || globalThis.confirm(t('replyChange'))) void run('remove', { scope, openId: item.openId })
              })}
            </div>)}
          </section>
        })}
      </SettingsCard>
    </>}
    {!state && !busy && <div style={row}>{button('replyRetry', () => void run('status'))}</div>}
  </SettingsTab>
}
