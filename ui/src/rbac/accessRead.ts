import { jsonToValue, type Value } from '@omniviewdev/runtime/ui/v2';

import { object, permissionInput } from './read';

// What the backend says of who is bound to what, for the Overview card of a ServiceAccount: the bindings that name it, with the role of each. It is the backend's own read of the cluster's RBAC under the viewer's credentials, told through a `read` binding that the
// host runs again when a Role, a ClusterRole or one of their bindings changes (`./useAccessRead.ts`). The bindings that grant a Role or a ClusterRole are the graph's to say (`./boundTo.ts`). Nothing here reads a list of objects in the browser, and a field of an answer
// that is not what the contract says is a failed read, never a guess.

/** Why a read gave nothing: the viewer may not read it (`denied`), the session ended (`sign-in`), the object is gone (`removed`) or changed under the read (`changed`), the host has no answer for it (`unavailable`), or the read failed (`failed`). */
export type ReadFailure = 'denied' | 'sign-in' | 'removed' | 'changed' | 'unavailable' | 'failed';

export type BackendRead<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  /** `value` is the last answer, kept beside the failure of the read that came after it. */
  | { readonly kind: 'failed'; readonly failure: ReadFailure; readonly value?: T };

/** An RBAC object the answer names. A cluster-scoped one has an empty namespace. */
export type RbacObject = { readonly kind: string; readonly namespace: string; readonly name: string };

/** Why a part of the answer could not be read, as the backend says it (`forbidden`, `not-found`, `limit`, `scope-restricted`, `unavailable`), and which object it was about (a kind alone for a whole list). */
export type CoverageIssue = RbacObject & { readonly reason: string };

/** A binding that reaches a ServiceAccount, the role it grants, and the subject of the binding that reaches the account. */
export type AccountBinding = { readonly id: string; readonly binding: RbacObject; readonly role: RbacObject; readonly via: RbacObject };

export type Access = {
  readonly account: { readonly namespace: string; readonly name: string };
  readonly bindings: readonly AccountBinding[];
  readonly issues: readonly CoverageIssue[];
  /** The review follows every kind of RBAC object it reads. When it does not (a connection that serves only some of them), a kind it reads is not followed and the answer cannot be called current. */
  readonly followsAll: boolean;
};

/** A subject of a binding, as the API names it. A User or a Group has no namespace. */
export type Subject = { readonly kind: string; readonly namespace: string; readonly name: string };

const rbacObject = (value: unknown): value is RbacObject => object(value) && typeof value.kind === 'string' && typeof value.namespace === 'string' && typeof value.name === 'string';
const issue = (value: unknown): value is CoverageIssue => rbacObject(value) && 'reason' in value && typeof value.reason === 'string';

function invalid(): never {
  throw new TypeError('Invalid service account access answer.');
}

/**
 * The input of the read: the backend's service account permissions action (the Permissions tab's) across every namespace the connection reads, with a window of one target, bound to the version of the account. Only its evidence of bindings and roles is used
 * here, and the grid it also answers is not.
 */
export function accessInput(version: string): Value {
  return jsonToValue(permissionInput({ resourceVersion: version, mode: 'declared', domain: 'resources', search: '', filters: [] }, '', [], { scope: 'all-namespaces', pageSize: 1 }));
}

/** The bindings that name the account, as the review answers them. A binding names an account by the account, by the user name it signs in as, or by a group it is in; `via` says which. */
export function decodeAccess(result: unknown): Access {
  if (!object(result) || !object(result.serviceAccount) || typeof result.serviceAccount.name !== 'string' || typeof result.serviceAccount.namespace !== 'string'
    || !Array.isArray(result.sources) || !Array.isArray(result.issues) || !result.issues.every(issue)) {
    return invalid();
  }

  const bindings = result.sources.map((source: unknown): AccountBinding => {
    if (!object(source) || typeof source.id !== 'string' || !rbacObject(source.binding) || !rbacObject(source.role) || !rbacObject(source.via)) {
      return invalid();
    }

    const { id, binding, role, via } = source;
    return { id, binding, role, via };
  });
  return { account: { namespace: result.serviceAccount.namespace, name: result.serviceAccount.name }, bindings, issues: result.issues, followsAll: result.followsAll === true };
}
