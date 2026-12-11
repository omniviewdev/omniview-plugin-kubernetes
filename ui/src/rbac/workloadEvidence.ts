import type { ChipTone, MatrixMark } from '@omniviewdev/kit';

import type { WindowView } from './usePermissionWindow';
import type { CoverageIssue, GrantSource, RoleSources, WorkloadRow, WorkloadScope } from './workloadRead';

const tones: readonly ChipTone[] = ['info', 'success', 'warning', 'error', 'muted', 'neutral'];
const unknown: MatrixMark = { text: '?', tone: 'muted', label: 'Grant unknown: RBAC data is incomplete' };

interface RoleFace {
  readonly id: string;
  readonly label: string;
  readonly code: string;
  readonly tone: ChipTone;
}
interface RoleBindingEvidence {
  readonly role: RoleFace;
  readonly bindings: readonly GrantSource['binding'][];
}
type BoundRoles = ReadonlyMap<string, RoleBindingEvidence>;
export interface LegendRange {
  readonly snapshotKey: object;
  readonly start: number;
  readonly end: number;
}

export function qualifiedName({ namespace, name }: { readonly namespace: string; readonly name: string }) {
  return namespace ? `${namespace}/${name}` : name;
}

export function roleDirectory(sources: readonly GrantSource[], roleSources: RoleSources): { readonly grants: BoundRoles; readonly roles: readonly RoleFace[] } {
  const byID = new Map<string, RoleFace>();
  const bindings = new Map<string, GrantSource['binding']>();
  // The backend's full, ordered directory does not change with filters or windowing.
  for (const { id, roleID, role, binding } of sources) {
    if (!byID.has(roleID)) {
      const index = byID.size;
      byID.set(roleID, { id: roleID, label: `${role.kind} ${qualifiedName(role)}`, code: String(index + 1), tone: tones[index % tones.length] });
    }
    bindings.set(id, binding);
  }
  const grants = new Map<string, RoleBindingEvidence>();
  for (const [roleID, ids] of Object.entries(roleSources)) {
    grants.set(roleID, { role: byID.get(roleID)!, bindings: ids.map(id => bindings.get(id)!) });
  }
  return { grants, roles: [...byID.values()] };
}

type LegendWindow = Pick<WindowView<WorkloadRow>, 'snapshotKey' | 'rows' | 'byID'>;
export function addVisibleRoleIDs(into: Set<string>, view: LegendWindow | undefined, range: LegendRange | undefined, collapsed?: ReadonlySet<string>): void {
  if (!view || !range || range.snapshotKey !== view.snapshotKey) return;
  for (let i = range.start, end = Math.min(range.end, view.rows.length); i < end; i++) {
    const { group, id } = view.rows[i];
    if (group && collapsed?.has(group.id)) continue;
    for (const claims of Object.values(view.byID.get(id)!.evidence)) {
      for (const role of Object.keys(claims)) into.add(role);
    }
  }
}

const noScope = { text: '', label: '' };
function markScope(local: Set<string> | undefined, wide: boolean) {
  if (wide) return local?.size
    ? { text: ' · All + local', label: '; evidence from cluster-wide and namespace bindings' }
    : { text: ' · All ns', label: '; evidence from cluster-wide bindings' };
  if (!local?.size) return noScope;
  return { text: ` · ${local.size} ns`, label: local.size === 1
    ? `; evidence in namespace ${local.values().next().value}`
    : `; evidence in ${local.size} namespaces` };
}

function nameEvidence(names: readonly string[], parentNames: boolean): string {
  const prefix = parentNames ? 'Subresource create only; parent resource names' : 'Resource names';
  if (!names.includes('')) return `${prefix}: ${names.join(', ')}`;
  const named = names.filter(Boolean);
  return named.length ? `Requests without a resource name; ${prefix}: ${named.join(', ')}` : 'Requests without a resource name';
}

export function grantMark(row: WorkloadRow, verb: string, grants: BoundRoles, scope: WorkloadScope, incomplete: boolean): MatrixMark | undefined {
  if (!Object.hasOwn(row.evidence, verb)) return incomplete ? unknown : undefined;
  const claims = Object.entries(row.evidence[verb]);
  const first = grants.get(claims[0][0])!.role;
  const others = claims.length - 1;
  const target = row.nonResourceURL || row.resource;
  const notAdvertised = Object.hasOwn(row.operations, verb) && row.operations[verb] === 'not-served';
  const applies = notAdvertised ? '; the API does not advertise this operation' : '';
  const across = scope === 'all-namespaces';
  const parentNames = verb === 'create' && row.resource === '*';
  const values: string[] = [];
  let local: Set<string> | undefined;
  let wide = false;
  // Keep each binding's scope distinct. Role evidence is identical across its applicable bindings.
  for (const [id, token] of claims) {
    const { role, bindings } = grants.get(id)!;
    if (others) values.push(role.label);
    for (const binding of bindings) {
      const where = binding.namespace ? `Namespace ${binding.namespace}` : scope === 'cluster' ? 'Cluster scope'
        : row.scopeUnknown ? 'Cluster-wide binding' : 'All namespaces';
      values.push(`${binding.kind} ${qualifiedName(binding)} · ${where}`);
      if (across && !row.scopeUnknown) {
        if (binding.namespace) (local ??= new Set()).add(binding.namespace);
        else wide = true;
      }
    }
    if (token !== null) values.push(nameEvidence(row.nameSets[token], parentNames));
    else if (!row.nonResourceURL) values.push('All resource names');
  }
  const where = row.scopeUnknown ? { text: across ? ' · Scope ?' : '', label: '; target scope is unknown' } : markScope(local, wide);
  const extra = others ? ` and ${others} more granting ${others === 1 ? 'role' : 'roles'}` : '';
  return { text: first.code + (others ? ` +${others}` : '') + where.text, tone: first.tone, icon: notAdvertised ? 'circle-minus' : undefined,
    label: `${verb} ${target}: granted by ${first.label}${extra}${where.label}${applies}`,
    details: { label: others ? 'Role and binding evidence' : first.label, values } };
}

function issueReason(reason: string) {
  switch (reason) {
    case 'forbidden': return 'Access denied';
    case 'not-found': return 'Not found';
    case 'limit': return 'Read limit reached';
    case 'scope-restricted': return 'Only some namespaces could be read';
    default: return 'Unavailable';
  }
}

export function issueText(issue: CoverageIssue) {
  const subject = issue.name ? qualifiedName(issue) : issue.namespace;
  return `${issue.kind}${subject ? ` ${subject}` : ''}: ${issueReason(issue.reason)}`;
}
