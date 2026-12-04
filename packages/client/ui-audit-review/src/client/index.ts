/**
 * Client plugin: audit review cards and sidebar panel.
 * @module @deepseek-ai/dsh-client-ui-audit-review/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-audit-review/types'
import type {} from '@deepseek-ai/dsh-audit-review/remote'
import type { AuditDecision } from '@deepseek-ai/dsh-audit-review/types'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-api-workspace-files/remote'
import { AuditTurnTail } from './AuditCard.tsx'
import { ReviewPanel } from './ReviewPanel.tsx'
import { en, zh, type AuditKey } from './locales.ts'

export type { AuditKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Audit review card and panel copy. */
    audit: AuditKey
  }
}

/** Dictionary namespace. */
const NS = 'audit'

/** Sidebar tab ID. */
const AUDIT_REVIEW_ID = '@deepseek-ai/dsh-client-ui-audit-review'

/** Services required. The audit Remote namespace is mounted by api-remotes and injected statically. */
export const inject = ['slots', 'locale', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.auditReview', 'remote.workspaceFiles']

/**
 * Read one workspace file as bytes through the authenticated Remote. The review panel reads both
 * the document preview and the wiki pages a finding cites, so a read always serves current content.
 * @param ctx - client root context carrying the Remote.
 * @param sessionId - session whose workspace holds the file.
 * @param path - workspace-relative or absolute file path.
 * @returns the file bytes.
 */
async function readWorkspaceBytes(ctx: ClientContext, sessionId: SessionId, path: string): Promise<Uint8Array<ArrayBuffer>> {
  const result = await ctx.remote.workspaceFiles.readBytes(sessionId, path, {})
  if (!result.ok) throw new Error(result.error.message)
  return result.value.data
}

/**
 * Register the audit review cards and sidebar panel.
 * @param ctx - client root context with remote.auditReview mounted by api-remotes.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-audit-review: dictionaries')
  const t = ctx.locale.bind(NS)
  const mutation = async (request: Promise<{ ok: boolean; value?: { ok: boolean } }>): Promise<boolean> => {
    try {
      const result = await request
      return result.ok && result.value?.ok === true
    } catch {
      return false
    }
  }

  // Register turn-tail card
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: AUDIT_REVIEW_ID,
    locale: NS,
    inject: (_sessionId: SessionId) => ({
      openSidebar: (address: string) => { ctx.sidebarRight.openResource(address) },
    }),
  }, AuditTurnTail))

  // Register sidebar tab for audit review panel
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: AUDIT_REVIEW_ID,
    kind: 'audit-review',
    priority: 'extension',
    patterns: ['dsh-resource://audit/**'],
    title: () => t('tab.title'),
  }), 'ui-audit-review: sidebar tab type')

  // Register sidebar tab body
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: AUDIT_REVIEW_ID,
    locale: NS,
    inject: (sessionId: SessionId) => ({
      readFileBytes: (sid: SessionId, path: string) => readWorkspaceBytes(ctx, sid, path),
      onDecide: (findingId: string, round: number, decision: AuditDecision) => mutation(
        ctx.remote.auditReview.decide({ sessionId, round, findingId, decision }),
      ),
      onApply: async (findingId: string, round: number): Promise<boolean> => {
        const result = await ctx.remote.auditReview.apply({ sessionId, round, findingId })
        if (!result.ok) {
          console.error('Audit document update transport failed', result.error)
          return false
        }
        if (!result.value.ok) console.error('Audit document update failed', result.value.error)
        return result.value.ok
      },
      onEditReplacement: (findingId: string, round: number, replacement: string | null) => mutation(
        ctx.remote.auditReview.editReplacement({ sessionId, round, findingId, replacement }),
      ),
    }),
  }, ReviewPanel))
}
