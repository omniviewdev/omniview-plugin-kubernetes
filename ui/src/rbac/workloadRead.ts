import type { AccessRoute, ResourceReference } from '@omniviewdev/runtime/ui/v2';

import { callPermissionAction, decodePermissionGrid, object, permissionInput, permissionTarget, strings, type PermissionContext, type PermissionGrid, type PermissionQuery, type PermissionRow } from './read';

export const WORKLOAD_RBAC_ACTION = 'kubernetes.workload-rbac-permissions.v1';

export type WorkloadSelection =
  | { readonly scope: 'namespace'; readonly namespace: string }
  | { readonly scope: 'namespaces'; readonly namespaces: readonly string[] }
  | { readonly scope: 'all-namespaces' | 'cluster' };

export type WorkloadQuery = PermissionQuery & WorkloadSelection & {
  readonly sources: readonly string[];
};

interface ResourceName {
  readonly namespace: string;
  readonly name: string;
}
interface RBACObject extends ResourceName {
  readonly kind: string;
}
export interface GrantSource {
  readonly id: string;
  readonly roleID: string;
  readonly role: RBACObject;
  readonly binding: RBACObject;
}
export interface CoverageIssue extends RBACObject {
  readonly reason: string;
}
export type RoleSources = Readonly<Record<string, readonly string[]>>;
export interface WorkloadContext extends PermissionContext {
  readonly serviceAccount: ResourceName;
  readonly sources: readonly GrantSource[];
  readonly roleSources: RoleSources;
  readonly issues: readonly CoverageIssue[];
  /** Null permits namespace discovery. Otherwise the connection admits only these namespaces. */
  readonly namespaceBounds: readonly string[] | null;
}

type GrantTokens = Readonly<Record<string, number | null>>;
type NameSets = readonly (readonly string[])[];
export interface WorkloadRow extends PermissionRow {
  readonly scopeUnknown: boolean;
  /** Sparse flags: bit 1 for missing namespaces, bit 2 for effective name restrictions. */
  readonly coverage: Readonly<Partial<Record<string, 1 | 2 | 3>>>;
  readonly evidence: Readonly<Record<string, GrantTokens>>;
  /** Tokens in a row index this row's window, not the merged view. */
  readonly nameSets: NameSets;
}

const resourceName = (value: unknown): value is ResourceName => object(value) && typeof value.name === 'string' && typeof value.namespace === 'string';
const rbacObject = (value: unknown): value is RBACObject => object(value) && resourceName(value) && typeof value.kind === 'string';
const source = (value: unknown): value is GrantSource => object(value) && typeof value.id === 'string' && typeof value.roleID === 'string' && rbacObject(value.role) && rbacObject(value.binding);
const issue = (value: unknown): value is CoverageIssue => object(value) && rbacObject(value) && typeof value.reason === 'string';
const nameSet = (value: unknown): value is readonly string[] => strings(value) && value.length > 0;

function roleBindings(value: unknown, sources: readonly GrantSource[]): value is RoleSources {
  if (!object(value)) return false;
  const owners = new Map(sources.map(({ id, roleID }) => [id, roleID]));
  return Object.entries(value).every(([role, ids]) => strings(ids) && ids.length > 0 && ids.every(id => owners.get(id) === role));
}

function validToken(value: unknown, count: number): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < count);
}

function rowEvidence(value: unknown, cells: PermissionRow['cells'], count: number, roles: RoleSources): value is WorkloadRow['evidence'] {
  if (!object(value)) return false;
  for (const verb of Object.keys(cells)) if (!Object.hasOwn(value, verb)) return false;
  for (const [verb, grants] of Object.entries(value)) {
    if (!Object.hasOwn(cells, verb) || !object(grants)) return false;
    const matches = Object.entries(grants);
    if (!matches.length || !matches.every(([id, token]) => Object.hasOwn(roles, id) && validToken(token, count))) return false;
  }
  return true;
}

function rowCoverage(value: unknown, cells: PermissionRow['cells']): value is WorkloadRow['coverage'] {
  if (!object(value)) return false;
  for (const verb in value) {
    if (!Object.hasOwn(value, verb)) continue;
    const flags = value[verb];
    if (!Object.hasOwn(cells, verb) || (flags !== 1 && flags !== 2 && flags !== 3)) return false;
  }
  return true;
}

function workloadRows(values: readonly unknown[], nameSets: NameSets, roles: RoleSources): WorkloadRow[] | undefined {
  const rows: WorkloadRow[] = [];
  for (const value of values) {
    if (!permissionTarget(value) || typeof value.scopeUnknown !== 'boolean' || !object(value.cells)) return undefined;
    const cells = Object.create(null) as Record<string, readonly string[] | null>;
    for (const [verb, token] of Object.entries(value.cells)) {
      if (!validToken(token, nameSets.length)) return undefined;
      cells[verb] = token === null ? null : nameSets[token];
    }
    if (!rowEvidence(value.evidence, cells, nameSets.length, roles) || !rowCoverage(value.coverage, cells)) return undefined;
    const { id, group, resource, operations, nonResourceURL, scopeUnknown, evidence, coverage } = value;
    rows.push({ id, group, resource, operations, nonResourceURL, scopeUnknown, evidence, coverage, nameSets, cells,
      ...(scopeUnknown && { label: `${resource} · Scope unknown` }) });
  }
  return rows;
}

function matchesNamespaces(value: unknown, query: WorkloadSelection): boolean {
  if (!strings(value)) return false;
  switch (query.scope) {
    case 'namespace': return value.length === 1 && value[0] === query.namespace;
    case 'namespaces': return value.length === query.namespaces.length && query.namespaces.every((name, index) => value[index] === name);
    default: return value.length === 0;
  }
}

/** What a workload review adds to the window of a query: the scope it is read in, and the bound roles it is narrowed to. */
function workloadExtra(query: WorkloadQuery) {
  const { scope, sources: roleIDs } = query;
  const namespace = scope === 'namespace' ? query.namespace : '';
  return { scope, ...(namespace && { namespace }), ...(scope === 'namespaces' && { namespaces: query.namespaces }), ...(roleIDs.length > 0 && { sources: roleIDs }) };
}

/**
 * The input of the review that only says which rules the grants are read from: the first window of one target for the account of the object in a scope, with none of the filters of the Permissions tab. The rules do not depend on
 * what the tab shows, so the host's one run of it is the word for every window of every query in the scope.
 */
export function workloadRevisionInput(version: string, selection: WorkloadSelection): Readonly<Record<string, unknown>> {
  const query: WorkloadQuery = { resourceVersion: version, mode: 'declared', domain: 'resources', search: '', filters: [], sources: [], ...selection };
  return permissionInput(query, '', [], { ...workloadExtra(query), pageSize: 1 });
}

export async function readWorkloadPermissions(pluginID: string, route: AccessRoute, reference: ResourceReference, query: WorkloadQuery, cursor: string, collapsedGroups: readonly string[], signal: AbortSignal): Promise<PermissionGrid<WorkloadRow, WorkloadContext>> {
  const { scope } = query;
  const namespace = scope === 'namespace' ? query.namespace : '';
  const result = await callPermissionAction(pluginID, route, reference, WORKLOAD_RBAC_ACTION, query, cursor, collapsedGroups, signal, workloadExtra(query));
  if (!object(result) || result.scope !== scope || result.namespace !== namespace || !matchesNamespaces(result.namespaces, query) || typeof result.rulesRevision !== 'string' || !result.rulesRevision ||
    !resourceName(result.serviceAccount) || (result.namespaceBounds !== null && !strings(result.namespaceBounds)) ||
    !Array.isArray(result.sources) || !result.sources.every(source) || !Array.isArray(result.issues) || !result.issues.every(issue) ||
    !Array.isArray(result.nameSets) || !result.nameSets.every(nameSet) || !roleBindings(result.roleSources, result.sources)) {
    throw new TypeError('Invalid workload permission scope or evidence.');
  }
  const { nameSets, roleSources, rulesRevision, serviceAccount, sources, issues, namespaceBounds } = result;
  const grid = decodePermissionGrid(result, query, values => workloadRows(values, nameSets, roleSources));
  return { ...grid, context: { rulesRevision, serviceAccount, sources, roleSources, issues, namespaceBounds } };
}
