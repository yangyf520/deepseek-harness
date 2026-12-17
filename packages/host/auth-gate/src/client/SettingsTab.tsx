/** Shared layout for personal settings. */
import type { ReactNode } from 'react'

/** Secondary text below a heading or control. */
export const note = { color: 'var(--dsw-alias-label-secondary,inherit)', fontSize: 13, lineHeight: '20px' } as const
/**
 * @param props - Related settings rows in display order.
 * @returns A group using the general settings card theme.
 */
export function SettingsCard({ children }: { children: ReactNode }) {
  return <div style={{ minWidth: 0, padding: '0 16px', border: '0.5px solid var(--dsw-alias-settings-card-stroke)',
    borderRadius: 'var(--dsw-radius-xl)', background: 'var(--dsw-alias-settings-card-fill)' }}>{children}</div>
}

/** Spacing within a settings row. */
export const section = { display: 'grid', gap: 8, minWidth: 0, padding: '12px 0' } as const
/** Separate adjacent rows inside one card. */
export const divided = { ...section, borderTop: '0.5px solid var(--dsw-alias-border-l2)' } as const
/** Wrapping horizontal controls. */
export const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 } as const
/** Common sizing for native settings fields. */
export const control = { color: 'inherit', font: 'inherit', fontSize: 13, lineHeight: '18px', padding: '4px 8px', background: 'transparent',
  border: '1px solid var(--dsw-alias-border-l2,#8886)', borderRadius: 8, minWidth: 0, maxWidth: '100%' } as const

/**
 * @param props - Localized heading, optional action and tab content.
 * @returns A settings group disabled while a change is pending.
 */
export function SettingsTab({ title, hint, action, busy = false, children }: {
  title: string
  hint: string
  action?: ReactNode
  busy?: boolean
  children: ReactNode
}) {
  return <fieldset disabled={busy} aria-busy={busy} aria-label={title} style={{ display: 'grid', gap: 16, minWidth: 0, margin: 0, border: 0,
    padding: '8px 0', fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary,#e8eaed)', overflowWrap: 'anywhere' }}>
    <div style={{ ...row, justifyContent: 'space-between', alignItems: 'flex-start' }}>
      <div style={{ flex: '1 1 160px' }}>
        <h2 style={{ fontSize: 18, lineHeight: '28px', fontWeight: 500, margin: '0 0 2px' }}>{title}</h2>
        <div style={note}>{hint}</div>
      </div>
      {action}
    </div>
    {children}
  </fieldset>
}
