import type { MatrixMark } from '@omniviewdev/kit';

import { GrantEvidence } from './GrantEvidence';
import type { CoverageIssue, GrantSource, RoleSources, WorkloadRow, WorkloadScope } from './workloadRead';

const unknown: MatrixMark = { text: '?', tone: 'muted', label: 'Grant unknown: RBAC data is incomplete' };

interface RoleFace {
  readonly id: string;
  readonly label: string;
}
interface RoleEvidence {
  readonly role: RoleFace;
  readonly sources: readonly GrantSource[];
  readonly clusterWide: boolean;
}
type BoundRoles = ReadonlyMap<string, RoleEvidence>;

export function qualifiedName({ namespace, name }: { readonly namespace: string; readonly name: string }) {
  return namespace ? `${namespace}/${name}` : name;
}

export function roleDirectory(sources: readonly GrantSource[], roleSources: RoleSources): { readonly grants: BoundRoles; readonly roles: readonly RoleFace[] } {
  const byRole = new Map<string, RoleFace>();
  const bySource = new Map<string, GrantSource>();
  for (const source of sources) {
    const { id, roleID, role } = source;
    if (!byRole.has(roleID)) byRole.set(roleID, { id: roleID, label: `${role.kind} ${qualifiedName(role)}` });
    bySource.set(id, source);
  }
  const grants = new Map<string, RoleEvidence>();
  for (const [roleID, ids] of Object.entries(roleSources)) {
    const bindings = ids.map(id => bySource.get(id)!);
    grants.set(roleID, { role: byRole.get(roleID)!, sources: bindings, clusterWide: bindings.some(({ binding }) => binding.namespace === '') });
  }
  return { grants, roles: [...byRole.values()] };
}

type Claims = WorkloadRow['evidence'][string];

function namespaceCoverage(claims: Claims, grants: BoundRoles): 'some' | 'all-named' | 'all' {
  let coverage: 'some' | 'all-named' = 'some';
  for (const id in claims) {
    if (!grants.get(id)!.clusterWide) continue;
    if (claims[id] === null) return 'all';
    coverage = 'all-named';
  }
  return coverage;
}

export function grantMark(row: WorkloadRow, verb: string, grants: BoundRoles, scope: WorkloadScope, incomplete: boolean): MatrixMark | undefined {
  if (!Object.hasOwn(row.evidence, verb)) return incomplete ? unknown : undefined;
  const claims = row.evidence[verb];
  const coverage = scope === 'all-namespaces' ? namespaceCoverage(claims, grants) : undefined;
  // An unrestricted local grant can mask a name restriction on the cluster-wide grant in the aggregate cell.
  const named = coverage === 'all-named' || (coverage !== 'all' && row.cells[verb] !== null);
  const partial = row.scopeUnknown || coverage === 'some' || named;
  const where = row.scopeUnknown ? '; target scope is unknown' : coverage === 'some' ? '; some namespaces' : coverage ? '; all namespaces' : '';
  const notAdvertised = Object.hasOwn(row.operations, verb) && row.operations[verb] === 'not-served';
  const target = row.nonResourceURL || row.resource;
  return {
    icon: notAdvertised ? 'circle-minus' : partial ? 'circle-dashed-check' : 'check',
    tone: notAdvertised ? 'muted' : partial ? 'info' : 'success',
    label: `${verb} ${target}: ${partial ? 'partially granted' : 'granted'}${where}${named ? '; name restrictions' : ''}${notAdvertised ? '; the API does not advertise this operation' : ''}`,
    details: {
      label: 'Grant evidence',
      width: 640,
      render: () => <GrantEvidence
        groups={evidenceByNamespace(claims, grants, row.nameSets)}
        broadScope={scope === 'cluster' ? 'Cluster scope' : row.scopeUnknown ? 'Cluster-wide binding' : 'All namespaces'}
        showNames={!row.nonResourceURL}
        parentNames={verb === 'create' && row.resource === '*'}
        notAdvertised={notAdvertised}
      />,
    },
  };
}

interface NamespaceRoleEvidence {
  readonly role: RoleFace;
  readonly names: readonly string[] | null;
  readonly bindings: { readonly id: string; readonly kind: string; readonly name: string }[];
}

function evidenceByNamespace(claims: Claims, grants: BoundRoles, nameSets: WorkloadRow['nameSets']): EvidenceGroups {
  const byNamespace = new Map<string, NamespaceRoleEvidence[]>();
  for (const [roleID, token] of Object.entries(claims)) {
    const { role, sources } = grants.get(roleID)!;
    const names = token === null ? null : nameSets[token];
    for (const { id, binding } of sources) {
      const { namespace, kind } = binding;
      const item = { id, kind, name: qualifiedName(binding) };
      let entries = byNamespace.get(namespace);
      if (!entries) {
        entries = [];
        byNamespace.set(namespace, entries);
      }
      // All bindings for one role are visited together, even when they span namespaces.
      const last = entries.at(-1);
      if (last?.role === role) last.bindings.push(item);
      else entries.push({ role, names, bindings: [item] });
    }
  }
  return [...byNamespace].sort(([left], [right]) => left.localeCompare(right));
}

export type EvidenceGroups = ReadonlyArray<readonly [string, readonly NamespaceRoleEvidence[]]>;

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
