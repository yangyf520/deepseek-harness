/**
 * Auth gate client surfaces: the `settings.identity` copy, the shared
 * signed-in identity store, and the identity chip with its 用户管理 panel.
 * Reads the Host's `/auth/me` route (identity cookie) once at boot;
 * consumers re-read by reloading the page (sign-in and sign-out navigate).
 */
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular, IconUserOutlineMedium, useModalLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** Copy for the auth gate's launcher and 用户管理 settings section. */
export const zh = {
  'nav': '系统设置',
  'loading': '加载中…',
  'unavailable': '无法读取用户信息',
  'displayName': '中文姓名',
  'englishName': '英文姓名',
  'account': '用户账号',
  'role': '用户角色',
  'loginType': '登录类型',
  'roleAdmin': '管理员',
  'roleMember': '成员',
  'providerFeishu': '飞书',
  'signOut': '退出登录',
  'close': '关闭',
  'infoTab': '用户信息',
} as const

/** Mirrored English vocabulary. */
export const en: Record<keyof typeof zh, string> = {
  'nav': 'System settings',
  'loading': 'Loading…',
  'unavailable': 'User information unavailable',
  'displayName': 'Chinese name',
  'englishName': 'English name',
  'account': 'Account',
  'role': 'Role',
  'loginType': 'Login type',
  'roleAdmin': 'Admin',
  'roleMember': 'Member',
  'providerFeishu': 'Feishu',
  'signOut': 'Sign out',
  'close': 'Close',
  'infoTab': 'User information',
}

/** Dictionary keys of the `settings.identity` namespace. */
export type IdentityKey = keyof typeof zh

/** One public identity claim served by `/auth/me` (the AuthUser shape of the Host half). */
export interface IdentityUser {
  /** OAuth provider key that authenticated this session. */
  provider: string
  /** Provider-scoped stable user id. */
  userId: string
  /** Localized display name from the provider, absent when the provider withheld it. */
  displayName?: string
  /** Latin-script name from the provider, absent when it carries none. */
  englishName?: string
  /** Provider avatar image URL, absent when the profile carries none. */
  avatarUrl?: string
  /** Tenant scope of this identity, absent in single-tenant deployments. */
  tenantId?: string
  /** Effective role resolved by the Host. */
  role?: 'admin' | 'member'
}

/** Observable identity state. `failed` reports a `/auth/me` read that never resolved to a user. */
export interface IdentitySnapshot {
  /** Signed-in identity; undefined while loading and after a failed read. */
  user: IdentityUser | undefined
  /** The identity read failed (unauthenticated or transport error). */
  failed: boolean
}

/** The auth gate client half's view of the store: a snapshot source plus the boot load. */
export interface IdentitySource {
  /** @returns the current identity snapshot. */
  getSnapshot: () => IdentitySnapshot
  /** @param listener - called after each publish. @returns subscriber disposer. */
  subscribe: (listener: () => void) => () => void
  /** @returns after the single `/auth/me` read settles. */
  load: () => Promise<void>
}

/**
 * Create the shared identity store.
 * @returns one observable snapshot source with a single boot load.
 */
export function createIdentitySource(): IdentitySource {
  let snapshot: IdentitySnapshot = { user: undefined, failed: false }
  const listeners = new Set<() => void>()
  const publish = (value: IdentitySnapshot): void => {
    snapshot = value
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load: async () => {
      try {
        const response = await fetch('/auth/me', { credentials: 'same-origin' })
        if (!response.ok) publish({ user: undefined, failed: true })
        else publish({ user: (await response.json()) as IdentityUser, failed: false })
      } catch {
        publish({ user: undefined, failed: true })
      }
    },
  }
}

/** The `globalThis.__DSH_IDENTITY__` row the Host half injects via `webserver/index-inject`. */
export interface IdentityGlobals {
  /** Login landing for the re-authenticate action (`/auth` or the sole channel's direct link). */
  loginHref: string
  /** Provider-naming label for the re-authenticate button. */
  loginLabel: string
}

/** Read the Host-injected identity globals; `/auth` grounds an absent row. */
export function identityGlobals(): IdentityGlobals {
  const page = globalThis as Partial<Record<'__DSH_IDENTITY__', unknown>>
  const raw = page.__DSH_IDENTITY__ as Partial<IdentityGlobals> | undefined
  return { loginHref: raw?.loginHref ?? '/auth', loginLabel: raw?.loginLabel ?? '登录 Login' }
}

const stroke = '0.5px solid var(--dsw-alias-border-l2,#2a2f36)'

/** 16px person glyph for the 用户信息 nav cell.
 * @param props - glyph edge.
 * @returns the icon element.
 */
function PersonGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="8" cy="5" r="3" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 14c.7-2.6 2.8-4 5.5-4s4.8 1.4 5.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

/**
 * One label/value line; empty and absent values render nothing.
 * @param label - localized row name.
 * @param value - identity claim to display verbatim.
 * @returns the row element, or null when the claim is absent.
 */
function Row({ label, value }: { label: string; value: string | undefined }) {
  if (value === undefined || value === '') return null
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, padding: '10px 0', borderBottom: stroke }}>
      <span style={{ color: 'var(--dsw-alias-label-tertiary,#8b95a1)', flex: 'none', fontSize: 13 }}>{label}</span>
      <span style={{ wordBreak: 'break-all', textAlign: 'right', fontSize: 13 }}>{value}</span>
    </div>
  )
}

/** Compact action button under the options area.
 * @param props - label, click command, and the destructive tint.
 * @returns the action button.
 */
function Action({ label, onClick, danger = false }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{ padding: '6px 14px', borderRadius: 'var(--dsw-radius-md,12px)', border: danger ? '0.5px solid #5a2f34' : stroke, background: 'transparent', color: danger ? '#e57a82' : 'inherit', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}
    >{label}</button>
  )
}

/** Panel props; copy arrives through the plugin's bound dictionary. */
export interface IdentityPanelProps {
  /** `settings.identity` dictionary binder. */
  t: (key: IdentityKey) => string
  /** Signed-in identity; undefined while loading or after a failed read. */
  user: IdentityUser | undefined
  /** The `/auth/me` read failed. */
  failed: boolean
  /** Close command: header X, mask click, Escape, or 取消. */
  onClose: () => void
}

/**
 * System settings panel: the shipped settings window's composition (title
 * seat, icon nav rail, scrollable options area, 800×800 panel on a blurred
 * mask) rendered as its own dialog from the identity chip. Sections are the
 * local `tabs` list — a future tab is one more entry, mirroring how the
 * settings shell maps its section ledger to nav cells.
 * @param props - localized copy, resolved identity, and the close command.
 * @returns the portaled settings-styled 用户管理 dialog.
 */
export function IdentityPanel({ t, user, failed, onClose }: IdentityPanelProps) {
  const panel = useRef<HTMLDivElement>(null)
  useModalLayer(panel, true, onClose)
  const [activeId, setActiveId] = useState('info')
  const role = (value: IdentityUser | undefined): string | undefined =>
    value?.role === 'admin' ? t('roleAdmin') : value?.role === 'member' ? t('roleMember') : undefined
  const providerLabel = (value: IdentityUser | undefined): string | undefined =>
    value?.provider === undefined ? undefined : value.provider === 'feishu' ? t('providerFeishu') : value.provider
  const infoBody: ReactNode = (
    <div style={{ fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary,#e8eaed)' }}>
      {failed && user === undefined && (
        <div role="status" style={{ padding: '10px 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary,#8b95a1)' }}>{t('unavailable')}</div>
      )}
      <Row label={t('account')} value={user?.userId} />
      <Row label={t('englishName')} value={user?.englishName} />
      <Row label={t('displayName')} value={user?.displayName} />
      <Row label={t('role')} value={role(user)} />
      <Row label={t('loginType')} value={providerLabel(user)} />
      <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginTop: 16 }}>
        <Action label={t('signOut')} onClick={() => { globalThis.location.href = '/auth/logout' }} danger />
      </div>
    </div>
  )
  /** Nav rail entries; one entry per future settings tab. */
  const infoTab = { id: 'info', label: t('infoTab'), glyph: <PersonGlyph size={16} />, body: infoBody }
  const tabs: readonly { id: string; label: string; glyph: ReactNode; body: ReactNode }[] = [infoTab]
  const active = tabs.find(tab => tab.id === activeId) ?? infoTab
  return createPortal(
    <div style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }} role="presentation">
      <div style={{ position: 'absolute', inset: 0, background: 'var(--dsw-alias-bg-mask-1,#0000003d)', backdropFilter: 'var(--dsw-mask-blur,2px)' }} aria-hidden="true" onClick={onClose} />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('nav')}
        style={{
          position: 'relative', zIndex: 1, display: 'grid', boxSizing: 'border-box',
          gridTemplateColumns: '188px minmax(0,1fr)', gridTemplateRows: 'auto minmax(0,1fr)',
          gridTemplateAreas: "'title header' 'nav options'",
          width: 800, height: 'min(800px, calc(100vh - 48px))', maxWidth: 'calc(100vw - 48px)',
          borderRadius: 'var(--dsw-radius-panel,16px)', overflow: 'hidden',
          background: 'var(--dsw-alias-bg-layer-2,#22272e)', boxShadow: 'var(--dsw-elevation-prominent)',
        }}
      >
        <div style={{ gridArea: 'title', padding: '22px 12px 8px 24px', fontSize: 16, lineHeight: '24px', fontWeight: 500, color: 'var(--dsw-alias-label-primary,#e8eaed)' }}>{t('nav')}</div>
        <div style={{ gridArea: 'header', display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end', height: 54, boxSizing: 'border-box', padding: '20px 14px 8px 10px' }}>
          <button
            type="button"
            aria-label={t('close')}
            onClick={onClose}
            style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, padding: 0, border: 'none', borderRadius: 'var(--dsw-radius-sm,8px)', background: 'transparent', cursor: 'pointer', color: 'var(--dsw-alias-label-primary,#e8eaed)' }}
          ><IconCloseOutlineRegular size={14} /></button>
        </div>
        <nav style={{ gridArea: 'nav', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', boxSizing: 'border-box', padding: '10px 12px 0' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minHeight: 0, overflowY: 'auto' }}>
            {tabs.map(tab => (
              <button
                key={tab.id}
                type="button"
                aria-current={tab.id === active.id ? 'true' : undefined}
                onClick={() => { setActiveId(tab.id) }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8, height: 40, boxSizing: 'border-box',
                  padding: '9px 16px 9px 12px', border: 'none', borderRadius: 'var(--dsw-radius-md,12px)',
                  background: tab.id === active.id ? 'var(--dsw-specific-sidebar-nav-item-active,#2e343c)' : 'transparent',
                  cursor: 'pointer', font: 'inherit', fontSize: 14, lineHeight: '22px', textAlign: 'left',
                  color: 'var(--dsw-alias-label-primary,#e8eaed)',
                }}
              >
                <span aria-hidden="true" style={{ display: 'flex', flex: 'none' }}>{tab.glyph}</span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{tab.label}</span>
              </button>
            ))}
          </div>
        </nav>
        <div style={{ gridArea: 'options', minWidth: 0, minHeight: 0, padding: '0 24px 24px', overflowY: 'auto' }}>
          {active.body}
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Injected face: the shared `/auth/me` store. */
export interface IdentityLauncherInjected {
  /** Observable signed-in identity. */
  hooks: { identity: IdentitySource }
}

/** Action composed by the sidebar foot. */
export type IdentityLauncherProps =
  PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'settings.identity'>
  & InjectFace<IdentityLauncherInjected>

/**
 * Sidebar identity chip: a footer action stacked above the shipped 更多
 * account launcher. A click opens the dedicated 用户管理 panel — the shipped
 * settings window's own composition, as its own dialog.
 * @param props - sidebar column geometry, identity hook, and copy.
 * @returns the avatar+name chip and its 用户管理 panel.
 */
export function IdentityLauncher({ wide, t, useIdentity }: IdentityLauncherProps) {
  const { user, failed } = useIdentity((value: IdentitySnapshot) => value)
  const [open, setOpen] = useState(false)
  const label = user?.displayName || user?.englishName || user?.userId || t('loading')
  return (
    <>
      <button
        type="button"
        aria-label={t('nav')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => { setOpen(true) }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, width: '100%',
          padding: wide ? '8px 10px' : 0, justifyContent: wide ? 'flex-start' : 'center',
          border: 'none', borderRadius: 'var(--dsw-radius-md,12px)', background: 'transparent',
          cursor: 'pointer', font: 'inherit', fontSize: 13, lineHeight: '18px',
          color: 'var(--dsw-alias-label-primary,#e8eaed)',
        }}
      >
        {user?.avatarUrl !== undefined && user.avatarUrl !== ''
          ? <img src={user.avatarUrl} alt="" style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
          : <span aria-hidden="true" style={{
            flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 20, height: 20, borderRadius: '50%', background: 'var(--dsw-alias-bg-layer-3,#22272e)',
          }}>
            <IconUserOutlineMedium size={12} />
          </span>}
        {wide && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>}
      </button>
      {open && <IdentityPanel t={t} user={user} failed={failed} onClose={() => { setOpen(false) }} />}
    </>
  )
}
