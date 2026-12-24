/**
 * Method-level access control contracts: actions, roles, bindings, policies,
 * decision requests, and the access snapshot stream.
 * @module @deepseek-ai/dsh-api-remote-access/types
 */

import type {
  Principal,
  RemoteAccessResource,
  RemoteAccessResourceKind,
  RemoteAccessResourceOf,
} from '@deepseek-ai/dsh-typert-protocol'

export type {
  RemoteAccessResource,
  RemoteAccessResourceKind,
  RemoteAccessResourceOf,
  TypertResourceKind,
  TypertResourceMap,
} from '@deepseek-ai/dsh-typert-protocol'

/** Canonical `<namespace>/<method>` Remote endpoint; its segments never contain `:`. */
export type RemoteAccessEndpoint = `${string}/${string}`

/** A Remote endpoint, or `event:<name>` for one forwarded event. */
export type RemoteAccessAction = RemoteAccessEndpoint | `event:${string}`

/**
 * Every Remote endpoint, present and future. Forwarded events stay separate:
 * `event:` actions are never covered, so a role that answers or receives them
 * lists each one.
 */
export const ALL_ENDPOINTS = '*' as const

/**
 * Every forwarded event, present and future. A role lists it on a resource to
 * receive each notification that names that resource; it never covers an
 * endpoint, and a binding on {@link ALL_RESOURCES} never answers it.
 */
export const ALL_EVENTS = 'event:*' as const

/** One action a role allows on its resource: a concrete action, {@link ALL_ENDPOINTS}, or {@link ALL_EVENTS}. */
export type RemoteAccessActionPattern = RemoteAccessAction | typeof ALL_ENDPOINTS

/** A named action set over one resource kind; a plain value the business package owns. */
export interface RemoteAccessRole<K extends RemoteAccessResourceKind> {
  /** Name for diagnostics; decisions read only `resource` and `actions`. */
  readonly name: string
  /** The resource kind every binding of this role names. */
  readonly resource: K
  /**
   * Actions the role allows on its binding's resource: {@link ALL_ENDPOINTS}
   * for every endpoint, {@link ALL_EVENTS} for every forwarded event, or
   * concrete actions. A wildcard affects decisions only and reaches the
   * access snapshot as `'*'`.
   */
  readonly actions: readonly RemoteAccessActionPattern[]
}

/** Answer of `decide()` and of a condition. */
export type RemoteAccessDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }

/**
 * Refines one binding for one action on its resource. Called synchronously,
 * only for a binding whose resource matches and whose role lists the action.
 * @param request - the action, the binding's resource, and the named
 *   arguments of a concrete call, validated against their Typert-compiled
 *   types with lookup parameters as wire identities; `args` is absent for
 *   events, snapshots, and list filtering, where the condition answers for
 *   the action alone.
 * @returns allow, or deny with the reason a refused call reports.
 */
export type RemoteAccessCondition<K extends RemoteAccessResourceKind> = (request: {
  readonly action: RemoteAccessAction
  readonly resource: RemoteAccessResourceOf<K>
  readonly args?: Readonly<Record<string, unknown>>
}) => RemoteAccessDecision

/**
 * A binding on every resource of one kind. `decide()` passes each addressed
 * instance to the condition, so a business package names the instances its
 * principal holds without enumerating them. Snapshots list concrete resources
 * only, so they omit these bindings.
 */
export interface RemoteAccessKindBinding<K extends RemoteAccessResourceKind> {
  readonly kind: K
}

/**
 * Every resource of every kind, present and future. Only endpoint actions may
 * bind to it: a forwarded event names the resource it addresses, so `event:`
 * actions never match this binding.
 */
export const ALL_RESOURCES = { kind: '*' } as const

/** One resource, or {@link ALL_RESOURCES}. */
export type RemoteAccessResourcePattern = RemoteAccessResource | typeof ALL_RESOURCES

/**
 * A role for {@link ALL_RESOURCES}. Its actions are endpoint actions: an
 * `event:` entry is ignored there because every forwarded event names its own
 * resource and must match a concrete binding.
 */
export interface RemoteAccessEndpointRole {
  /** Name for diagnostics; decisions read only `actions`. */
  readonly name: string
  /** Endpoint actions, or {@link ALL_ENDPOINTS} for every endpoint. */
  readonly actions: readonly RemoteAccessActionPattern[]
}

/**
 * A binding on every resource, refined per addressed resource for endpoint
 * actions only; a condition here receives the concrete resource of the call.
 */
export type RemoteAccessAnyCondition = (request: {
  readonly action: RemoteAccessAction
  readonly resource: RemoteAccessResource
  readonly args?: Readonly<Record<string, unknown>>
}) => RemoteAccessDecision

/** One role on one resource of the role's kind; the resource type follows from the role. */
export type RemoteAccessBinding =
  | {
    readonly role: RemoteAccessEndpointRole
    readonly resource: typeof ALL_RESOURCES
    readonly condition?: RemoteAccessAnyCondition
  }
  | {
    [K in RemoteAccessResourceKind]: {
      readonly role: RemoteAccessRole<K>
      readonly resource: RemoteAccessResourceOf<K> | RemoteAccessKindBinding<K>
      /** Without a condition, the binding allows every action its role lists. */
      readonly condition?: RemoteAccessCondition<K>
    }
  }[RemoteAccessResourceKind]

/** One access question: may `principal` take `action` on `resources`. */
export interface RemoteAccessRequest<P extends Principal> {
  readonly principal: P
  readonly action: RemoteAccessAction
  /**
   * Every resource the action touches, the global resource alone when it
   * names none; allowed only when the action is allowed on every listed resource.
   */
  readonly resources: readonly RemoteAccessResource[]
  /**
   * Named arguments of a concrete call, validated against their Typert-compiled types
   * with lookup parameters as wire identities; absent for events, snapshots, and list filtering.
   */
  readonly args?: Readonly<Record<string, unknown>>
}

/**
 * Business rules for one non-owner principal kind. Every member answers
 * synchronously from state the business package holds in memory.
 */
export interface RemoteAccessPolicy<P extends Principal> {
  /**
   * List the principal's bindings. Called once per `decide()`, once per
   * `allows()`, and once per snapshot computation; never cached.
   * @param principal - non-owner caller of this policy's kind.
   * @returns every binding the principal holds now.
   */
  bindings(principal: P): readonly RemoteAccessBinding[]
  /**
   * Name the reason for a request no binding allows; called only after the
   * decision is already a deny, so it never changes the decision.
   * @param request - the refused request.
   * @returns the reason a refused call reports, or `undefined` for `no-allow`.
   */
  explain?(request: RemoteAccessRequest<P>): string | undefined
}

/** Details of a refused non-owner call. */
export interface RemoteAccessDeniedDetails {
  /** Canonical `<namespace>/<method>` endpoint of the refused call. */
  readonly action: string
  /**
   * A condition's or `explain()`'s reason, `no-allow`, or `policy-failed`;
   * the Gateway refuses a call whose resources are invalid with
   * `resource-invalid` before `decide()` is asked.
   */
  readonly reason: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'remote-access/denied': RemoteAccessDeniedDetails
  }
}

/** The endpoint actions one principal may call on one resource. */
export interface RemoteAccessGrant {
  readonly resource: RemoteAccessResourcePattern
  /**
   * Endpoint actions allowed on this resource without call arguments, sorted;
   * plain strings because Typert generates no codec for template literal types.
   */
  readonly actions: readonly string[]
}

/**
 * One frame of `remoteAccess/follow`. A generation opens with one baseline;
 * an owner baseline is the only frame of its generation.
 */
export type RemoteAccessFrame =
  | { readonly type: 'baseline'; readonly owner: true }
  | { readonly type: 'baseline'; readonly owner: false; readonly grants: readonly RemoteAccessGrant[] }
  | { readonly type: 'upsert'; readonly grant: RemoteAccessGrant }
  | { readonly type: 'remove'; readonly resource: RemoteAccessResourcePattern }
