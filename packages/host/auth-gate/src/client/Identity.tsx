/**
 * Auth gate client surfaces: the `settings.identity` copy, the shared
 * signed-in identity store, and the identity chip with its 用户管理 panel.
 * Reads the Host's `/auth/me` route (identity cookie) once at boot;
 * consumers re-read by reloading the page (sign-in and sign-out navigate).
 */
import { divided, note, section, SettingsCard, SettingsTab } from './SettingsTab.tsx'
import { replyEn, ReplySettings, replyZh } from './ReplySettings.tsx'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconMailUnreadOutlineRegular, IconCloseOutlineRegular, IconUserOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

/** A true circle; the theme otherwise draws rounded corners as superellipses. */
const circle = { borderRadius: '50%', cornerShape: 'round' }

/** Copy for the auth gate's launcher and 用户管理 settings section. */
export const zh = {
  ...replyZh,
  'nav': '个人设置',
  'loading': '加载中…',
  'unavailable': '无法读取用户信息',
  'employeeNo': '工号',
  'departmentName': '部门名称',
  'departmentId': '部门编号',
  'role': '用户角色',
  'loginType': '登录类型',
  'roleAdmin': '管理员',
  'roleMember': '成员',
  'providerFeishu': '飞书',
  'signOut': '退出登录',
  'close': '关闭',
  'infoTab': '用户信息',
  'infoHint': '查看当前登录账号的个人资料和角色。',
} as const

/** Mirrored English vocabulary. */
export const en: Record<keyof typeof zh, string> = {
  ...replyEn,
  'nav': 'Personal settings',
  'loading': 'Loading…',
  'unavailable': 'User information unavailable',
  'employeeNo': 'Employee ID',
  'departmentName': 'Department',
  'departmentId': 'Department ID',
  'role': 'Role',
  'loginType': 'Login type',
  'roleAdmin': 'Admin',
  'roleMember': 'Member',
  'providerFeishu': 'Feishu',
  'signOut': 'Sign out',
  'close': 'Close',
  'infoTab': 'User information',
  'infoHint': 'View your profile and account role.',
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
  /** Employer staff number used for allowlists, absent when the provider withheld it. */
  employeeId?: string
  /** Feishu `employee_no`, absent when the directory lookup did not return it. */
  employeeNo?: string
  /** Department names, absent when the directory lookup did not return them. */
  departmentName?: string
  /** Custom department numbers, absent when the directory lookup did not return them. */
  departmentId?: string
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

function signOut(): void { globalThis.location.href = '/auth/logout' }

/**
 * System settings panel: the shipped settings window's composition (title
 * seat, icon nav rail, scrollable options area, 800×800 panel on a blurred
 * mask) rendered as its own dialog from the identity chip. Sections are the
 * local `tabs` list — a future tab is one more entry, mirroring how the
 * settings shell maps its section ledger to nav cells.
 * @param props - localized copy, resolved identity, and the close command.
 * @returns the portaled settings-styled 用户管理 dialog.
 */
export function IdentityPanel({ t, user, failed, onClose }: IdentityPanelProps): ReactNode {
  const panel = useRef<HTMLDivElement>(null)
  const narrow = useSyncExternalStore(watchWidth, compact)
  const [activeId, setActiveId] = useState('info')
  const role = (value: IdentityUser | undefined): string | undefined =>
    value?.role === 'admin' ? t('roleAdmin') : value?.role === 'member' ? t('roleMember') : undefined
  const providerLabel = (value: IdentityUser | undefined): string | undefined =>
    value?.provider === undefined ? undefined : value.provider === 'feishu' ? t('providerFeishu') : value.provider
  const fields = [
    [t('employeeNo'), user?.employeeNo ?? user?.employeeId],
    [t('departmentName'), user?.departmentName],
    [t('departmentId'), user?.departmentId],
    [t('role'), role(user)],
    [t('loginType'), providerLabel(user)],
  ].filter(([, value]) => value)
  const signOutButton = <Button variant="outline" size="sm" style={{ color: 'var(--dsw-alias-label-error)', flex: 'none' }}
    onClick={signOut}>{t('signOut')}</Button>
  const infoBody: ReactNode = (
    <SettingsTab title={t('infoTab')} hint={t('infoHint')} action={!user ? signOutButton : undefined}>
      {!user && <div role="status" style={note}>{t(failed ? 'unavailable' : 'loading')}</div>}
      {user && <SettingsCard>
        <div style={{ ...section, display: 'flex', alignItems: 'center', gap: 12 }}>
          {user.avatarUrl
            ? <img src={user.avatarUrl} alt="" style={{ width: 48, height: 48, ...circle, objectFit: 'cover', flex: 'none' }} />
            : <span aria-hidden="true" style={{ width: 48, height: 48, ...circle, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--dsw-alias-bg-layer-3,#22272e)' }}><IconUserOutlineMedium size={24} /></span>}
          <strong style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {user.displayName || user.englishName || user.userId}
          </strong>
          <span style={{ marginInlineStart: 'auto' }}>{signOutButton}</span>
        </div>
      </SettingsCard>}
      {fields.length > 0 && <SettingsCard>
        {fields.map(([label, value], index) => <div key={label} style={{ ...(index ? divided : section),
          gridTemplateColumns: 'auto minmax(0,1fr)', alignItems: 'baseline' }}>
          <span>{label}</span>
          <span style={{ textAlign: 'right', ...note }}>{value}</span>
        </div>)}
      </SettingsCard>}
    </SettingsTab>
  )
  /** Nav rail entries; one entry per future settings tab. */
  const infoTab = { id: 'info', label: t('infoTab'), glyph: <IconUserOutlineMedium size={16} />, body: infoBody }
  const tabs: readonly { id: string; label: string; glyph: ReactNode; body: ReactNode }[] = [
    infoTab, { id: 'reply', label: t('reply'), glyph: <IconMailUnreadOutlineRegular size={16} />, body: <ReplySettings t={t} /> },
  ]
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
          gridTemplateColumns: narrow ? '1fr auto' : '212px minmax(0,1fr)', gridTemplateRows: narrow ? 'auto auto minmax(0,1fr)' : 'auto minmax(0,1fr)',
          gridTemplateAreas: narrow ? "'title header' 'nav nav' 'options options'" : "'title header' 'nav options'",
          width: narrow ? '100%' : 824, height: narrow ? '100%' : 'min(800px, calc(100vh - 48px))', maxWidth: narrow ? '100%' : 'calc(100vw - 48px)',
          borderRadius: narrow ? 0 : 'var(--dsw-radius-panel,16px)', overflow: 'hidden',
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
          <div style={{ display: 'flex', flexDirection: narrow ? 'row' : 'column', gap: 4, minHeight: 0, overflowY: 'auto' }}>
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
        <div style={{ gridArea: 'options', minWidth: 0, minHeight: 0, padding: narrow ? '8px 16px 16px' : '0 24px 24px', overflowY: 'auto' }}>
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
  const [avatarFailed, setAvatarFailed] = useState(false)
  const close = useCallback((): void => { setOpen(false) }, [])
  const label = t('nav')
  const avatar = user?.avatarUrl !== undefined && user.avatarUrl !== '' && !avatarFailed
  useEffect(() => { setAvatarFailed(false) }, [user?.avatarUrl])
  return (
    <>
      <button
        type="button"
        aria-label={t('nav')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => { event.stopPropagation(); setOpen(true) }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, width: '100%',
          padding: wide ? '8px 10px' : 0, justifyContent: wide ? 'flex-start' : 'center',
          border: 'none', borderRadius: 'var(--dsw-radius-md,12px)', background: 'transparent',
          cursor: 'pointer', font: 'inherit', fontSize: 13, lineHeight: '18px',
          color: 'var(--dsw-alias-label-primary,#e8eaed)',
        }}
      >
        {avatar
          ? <img src={user.avatarUrl} alt="" onError={() => { setAvatarFailed(true) }} style={{ width: 20, height: 20, ...circle, objectFit: 'cover', flex: 'none' }} />
          : <span aria-hidden="true" style={{
            flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 20, height: 20, ...circle, background: 'var(--dsw-alias-bg-layer-3,#22272e)',
          }}>
            <IconUserOutlineMedium size={12} />
          </span>}
        {wide && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>}
      </button>
      {open && <IdentityPanel t={t} user={user} failed={failed} onClose={close} />}
    </>
  )
}

const breakpoint = '(max-width: 767px)'
function compact(): boolean { return globalThis.matchMedia(breakpoint).matches }
function watchWidth(update: () => void): () => void {
  const query = globalThis.matchMedia(breakpoint)
  query.addEventListener('change', update)
  return () => { query.removeEventListener('change', update) }
}
