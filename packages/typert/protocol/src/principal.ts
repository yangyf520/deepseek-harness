/**
 * Reads the non-owner caller of the current Remote call.
 * @module @deepseek-ai/dsh-typert-protocol/principal
 */

import type { Principal, RemoteInvocation } from './types.ts'

/**
 * The identity a Remote-call producer records on durable output.
 * @param invocation - `ctx.invocation`; `undefined` outside a Remote call.
 * @returns the caller's principal when it is not the owner; `undefined` for the
 *   owner and for trusted in-process code outside a Remote call.
 */
export function principalOf(invocation: RemoteInvocation | undefined): Principal | undefined {
  const principal = invocation?.peer.principal
  return principal?.kind === 'owner' ? undefined : principal
}

/**
 * Whether a Peer of this principal answers forwarded waterfall Remote events.
 *
 * The owner answers every interaction request. A deployment that gives other
 * caller kinds their own Peers — several tenants behind one Host — merges
 * `answers: true` into that principal kind's {@link PrincipalMap} entry, and
 * the Gateway then routes the requests its access policy admits to those
 * Peers instead of only to the owner.
 * @param principal - identity fixed when the Peer was created.
 * @returns true when the Gateway offers this principal's Peers forwarded
 *   waterfall requests.
 */
export function answersWaterfalls(principal: Principal): boolean {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
  return principal.kind === 'owner'
    || ('answers' in principal && Reflect.get(principal, 'answers') === true)
}
