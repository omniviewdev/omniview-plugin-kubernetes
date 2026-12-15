import { callAction, jsonToValue, valueToJSON, type AccessRoute, type ResourceReference } from '@omniviewdev/runtime/ui/v2';

import { callPermissionAction, object } from './read';
import type { BackendReader } from './useBackendRead';

// What the backend says of who is bound to what, for the Overview cards: the bindings that name a ServiceAccount, with the role of each, and the bindings that grant a Role or a ClusterRole, with the subjects of each. Both are the backend's
// own reads of the cluster's RBAC under the viewer's credentials, and both carry the revision of the RBAC watches they cover (`./useBackendRead.ts`). Nothing here reads a list of objects in the browser, and a field of an answer that is not what the
// contract says is a failed read, never a guess.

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
  readonly watchRevision: string;
  /** The RBAC watches do not cover every list the answer read: a change may not be announced. */
  readonly watchIncomplete: boolean;
};

/** A subject of a binding, as the API names it. A User or a Group has no namespace. */
export type Subject = { readonly kind: string; readonly namespace: string; readonly name: string };

export type BoundBinding = RbacObject & { readonly subjects: readonly Subject[]; readonly subjectCount: number };

export type RoleBindings = {
  readonly role: RbacObject;
  readonly bindings: readonly BoundBinding[];
  readonly issues: readonly CoverageIssue[];
  readonly watchRevision: string;
  readonly watchIncomplete: boolean;
};

const rbacObject = (value: unknown): value is RbacObject => object(value) && typeof value.kind === 'string' && typeof value.namespace === 'string' && typeof value.name === 'string';
const issue = (value: unknown): value is CoverageIssue => rbacObject(value) && 'reason' in value && typeof value.reason === 'string';
const subject = (value: unknown): value is Subject => rbacObject(value);
const revision = (value: unknown): value is string => typeof value === 'string' && /^[^:\s]+:(?:0|[1-9]\d*)$/u.test(value);

function invalid(what: string): never {
  throw new TypeError(`Invalid ${what} answer.`);
}

/**
 * The bindings that name a ServiceAccount, read through the backend's service account permissions action (the Permissions tab's) across every namespace the connection reads, with a window of one target: only its evidence of bindings and roles is
 * used here, and the grid it also answers is not. A binding names an account by the account, by the user name it signs in as, or by a group it is in; `via` says which.
 */
export const readAccess: BackendReader<Access> = async (route, reference, version, signal) => {
  const result = await callPermissionAction('kubernetes', route, reference, 'kubernetes.workload-rbac-permissions.v1', { resourceVersion: version, mode: 'declared', domain: 'resources', search: '', filters: [] }, '', [], signal, {
    scope: 'all-namespaces',
    pageSize: 1,
  });
  if (!object(result) || !object(result.serviceAccount) || typeof result.serviceAccount.name !== 'string' || typeof result.serviceAccount.namespace !== 'string' || !revision(result.watchRevision) || typeof result.watchIncomplete !== 'boolean'
    || !Array.isArray(result.sources) || !Array.isArray(result.issues) || !result.issues.every(issue)) {
    return invalid('service account access');
  }

  const bindings = result.sources.map((source: unknown): AccountBinding => {
    if (!object(source) || typeof source.id !== 'string' || !rbacObject(source.binding) || !rbacObject(source.role) || !rbacObject(source.via)) {
      return invalid('service account access');
    }

    const { id, binding, role, via } = source;
    return { id, binding, role, via };
  });
  return { account: { namespace: result.serviceAccount.namespace, name: result.serviceAccount.name }, bindings, issues: result.issues, watchRevision: result.watchRevision, watchIncomplete: result.watchIncomplete };
};

/** The bindings that grant a Role or a ClusterRole, with their subjects, from the backend's `kubernetes.rbac-role-bindings.v1`. */
export const readRoleBindings: BackendReader<RoleBindings> = async (route: AccessRoute, reference: ResourceReference, version: string, signal: AbortSignal) => {
  const result: unknown = valueToJSON(await callAction({ pluginID: 'kubernetes', signal, request: { route, reference, action: 'kubernetes.rbac-role-bindings.v1', input: jsonToValue({ resourceVersion: version }) } }));
  if (!object(result) || !rbacObject(result.role) || !revision(result.watchRevision) || typeof result.watchIncomplete !== 'boolean' || !Array.isArray(result.bindings) || !Array.isArray(result.issues) || !result.issues.every(issue)) {
    return invalid('role bindings');
  }

  const bindings = result.bindings.map((entry: unknown): BoundBinding => {
    if (!rbacObject(entry)) {
      return invalid('role bindings');
    }

    if (!('subjects' in entry) || !Array.isArray(entry.subjects) || !entry.subjects.every(subject) || !('subjectCount' in entry) || typeof entry.subjectCount !== 'number' || !Number.isSafeInteger(entry.subjectCount) || entry.subjectCount < entry.subjects.length) {
      return invalid('role bindings');
    }

    return { kind: entry.kind, namespace: entry.namespace, name: entry.name, subjects: entry.subjects, subjectCount: entry.subjectCount };
  });
  return { role: result.role, bindings, issues: result.issues, watchRevision: result.watchRevision, watchIncomplete: result.watchIncomplete };
};
