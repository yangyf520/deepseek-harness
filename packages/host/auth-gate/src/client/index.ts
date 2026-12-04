/**
 * Auth gate client half: registers the identity chip as a sidebar footer
 * action — stacked above the shipped 更多 account launcher, which stays
 * untouched — and the chip's click opens the dedicated 用户管理 modal. The
 * shipped settings panel and its sections keep pure source behavior. Export
 * discipline follows the client plugin contract: `inject` plus `apply`;
 * components receive everything through faces, never Host imports.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { createIdentitySource, en, IdentityLauncher, zh, type IdentityKey } from './Identity.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'settings.identity': IdentityKey }
}

/** Services required by the identity surfaces. */
export const inject = ['slots', 'locale']

/**
 * Register the identity chip once the sidebar declares its footer-action
 * seat; removing this plugin takes the chip away and leaves the shipped
 * footer as it was.
 * @param ctx - client plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('settings.identity', { zh, en }), 'auth-gate: identity dictionaries')
  const identity = createIdentitySource()
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'identity', order: 10, locale: 'settings.identity',
    inject: () => ({ hooks: { identity } }),
  }, IdentityLauncher))
  void identity.load()
}
