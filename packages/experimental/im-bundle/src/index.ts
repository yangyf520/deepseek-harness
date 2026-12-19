/** Platform-specific capabilities of the IM composition. */
import type { Context } from '@deepseek-ai/cordis'
import { LarkBot } from '@deepseek-ai/cordis-plugin-im-adapter-lark'
import type {} from '@deepseek-ai/dsh-im-reply'

/** Plugin name. */
export const name = 'im-approval-chat'

/** Supply the authenticated direct-chat lookup for the mounted bot.
 * @param ctx - bundle scope.
 */
export function apply(ctx: Context): void {
  const service: Context['imApprovalChat'] = {
    async query(bot, owner, signal) {
      if (!(bot instanceof LarkBot)) return undefined
      return bot.api.request('POST', '/im/v1/chat_p2p/batch_query', {
        data: { chatter_ids: [owner] }, params: { user_id_type: 'open_id' }, signal,
      })
    },
  }
  ctx.provide('imApprovalChat', service)
}
