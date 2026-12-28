import { jsonToValue, resourceVisualKey, typeVisualKey, type BindingProjection, type HostRecord, type ReadBinding, type ResourcesBinding, type ScopeConstraint } from '@omniviewdev/runtime/ui/v2';

import { PROVIDER } from './host';
import { rowOf } from './record';
import { apiVersionOf, type ReleaseRow, type StoredObject } from './views/facts';

export const RELEASES_PAGE = 'helm-releases', RELEASE_PAGE = 'helm-release', ROLLBACK_PAGE = 'helm-rollback', UPGRADE_PAGE = 'helm-upgrade', INSTALL_PAGE = 'helm-install', COPY_PAGE = 'helm-copy', UNINSTALL_PAGE = 'helm-uninstall', RUN_PAGE = 'helm-run', RECOVERY_PAGE = 'helm-recovery';
/** The pages of all clusters. They are read in no connection, as those of charts are. */
export const ALL_RELEASES_PAGE = 'helm-all-releases', UPDATES_PAGE = 'helm-updates', VERSIONS_PAGE = 'helm-versions', COMPARE_PAGE = 'helm-compare';
/** The pages that are about one release. */
export const releasePages: readonly string[] = [RELEASE_PAGE, ROLLBACK_PAGE, UPGRADE_PAGE, UNINSTALL_PAGE, RUN_PAGE, RECOVERY_PAGE];
/** The name that the plugin's catalog gives the type. */
export const RELEASE_TYPE = 'helm:releases';
// The formats of a release that this module reads: what stands on the labels of its records, a row of the list with the health of its workloads, all of its record, and the objects of it.
const NAMES = 'helm.release.index', PLAIN = 'helm.release', HEALTH = 'helm.release.health', DETAIL = 'helm.release.detail', LIVE = 'helm.release.live';
export const RELEASE_VISUAL = typeVisualKey(PROVIDER, RELEASE_TYPE);
export const projection: BindingProjection = {
  fields: ['/metadata/name', '/metadata/namespace', '/revision', '/status', '/payload', '/problem', '/description', '/note', '/chart', '/chartVersion', '/appVersion', '/updated', '/firstDeployed', '/health', '/installedIn', '/stale', '/over', '/storage', '/also', '/from'],
};

const allNamespaces = { dimension: 'namespace', match: 'any' } as const;
const oneOf = (dimension: string, values: readonly string[]): ScopeConstraint => ({ dimension, match: 'oneOf', values });
export type ReleaseBinding = ResourcesBinding & { readonly scope: readonly [ScopeConstraint, ScopeConstraint] };
const source = (plugin: string, connection: string, representation: string, scope: ReleaseBinding['scope']) => ({ source: 'resources', plugin, connection, type: RELEASE_TYPE, representation, scope }) as const satisfies ReleaseBinding;
/** The same read, answered once. For a question of a moment, and for a person who may list the records and not watch them. */
export const once = (binding: ReleaseBinding): ReleaseBinding => ({ ...binding, updates: 'none' });
export const follows = ({ updates }: ReleaseBinding) => updates !== 'none';

/** Every release of a connection, or only the ones in the namespaces a person named. */
export const listOf = (plugin: string, connection: string | undefined, namespaces: readonly string[]): ReleaseBinding | undefined =>
  connection ? source(plugin, connection, HEALTH, [namespaces.length ? oneOf('namespace', namespaces) : allNamespaces, { dimension: 'name', match: 'any' }]) : undefined;
/** The names of the same releases, with their revision and Helm's word for their state. */
export const namesOf = (plugin: string, connection: string | undefined, namespaces: readonly string[]): ReleaseBinding | undefined => {
  const list = listOf(plugin, connection, namespaces);
  return list && { ...list, representation: NAMES };
};
/** The same releases without the health of their workloads: nothing but Helm's own records is followed for it. */
export const plainOf = (plugin: string, connection: string | undefined): ReleaseBinding | undefined => {
  const list = listOf(plugin, connection, []);
  return list && { ...list, representation: PLAIN };
};
/** One release with its history and its contents. */
export const releaseOf = (plugin: string, connection: string | undefined, namespace: string | undefined, name: string | undefined): ReleaseBinding | undefined =>
  connection && namespace && name ? source(plugin, connection, DETAIL, [oneOf('namespace', [namespace]), oneOf('name', [name])]) : undefined;
/** The objects of the same release as the cluster has them, and what they made, read as its record is. */
export const liveOf = (detail: ReleaseBinding): ReleaseBinding => ({ ...detail, representation: LIVE });

const read = (plugin: string, { route, record: { reference } }: HostRecord, action: string, params: Record<string, number | string | boolean>): ReadBinding =>
  ({ source: 'read', plugin, action, target: { route, reference }, params: jsonToValue(params) });
/** Two stored revisions of the release in this record. */
export const compareOf = (plugin: string, release: HostRecord, from: number, to: number) => read(plugin, release, 'helm.release.compare', { from, to });
/** Who wrote to the objects of a stored revision beside Helm. */
export const outsideOf = (plugin: string, release: HostRecord, revision: number, storage: string) => read(plugin, release, 'helm.release.outside', { revision, storage });
/** One object of one stored revision. */
export const manifestOf = (plugin: string, release: HostRecord, revision: number, { ref, hook }: StoredObject) => read(plugin, release, 'helm.release.manifest', {
  revision, apiVersion: apiVersionOf(ref), kind: ref.kind, name: ref.name, ...(ref.namespace ? { namespace: ref.namespace } : {}), ...(hook ? { hook } : {}),
});
/** What the change of a plan touches beside the objects that it writes. */
export const affectedOf = (plugin: string, release: HostRecord, plan: string) => read(plugin, release, 'helm.release.affected', { plan });
/** What a page of a release reads when it opens. The backend looks again then at what no watch tells about. */
export const openingOf = (live: ReleaseBinding): ReleaseBinding => once({ ...live, representation: DETAIL });
/** One release of a list. */
export const oneIn = (binding: ReleaseBinding, { namespace, name }: { readonly namespace: string; readonly name: string }): ReleaseBinding => ({ ...binding, scope: [oneOf('namespace', [namespace]), oneOf('name', [name])] });
export const inNamespaces = (binding: ReleaseBinding, namespaces: readonly string[]): ReleaseBinding => ({ ...binding, scope: [oneOf('namespace', namespaces), binding.scope[1]] });

const allows = (constraint: ScopeConstraint, value: string) => constraint.match !== 'oneOf' || constraint.values.includes(value);
/** A row, only of the type, the connection and the scope that were asked for. */
function verified(host: HostRecord, binding: ReleaseBinding): ReleaseRow | undefined {
  const { reference: { address }, body } = host.record;
  if (host.route.connection !== binding.connection || address.provider !== PROVIDER || address.type !== RELEASE_TYPE ||
      address.scope.length !== 1 || address.scope[0].dimension !== 'namespace') return undefined;
  const row = rowOf(body, { key: host.key, visual: resourceVisualKey(host.addressKey) });
  const [namespaces, names] = binding.scope;
  return row && row.name === address.id && row.namespace === address.scope[0].value && allows(namespaces, row.namespace) && allows(names, row.name) ? row : undefined;
}

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

// Reject a malformed snapshot instead of reporting a false empty list or a
// plausible but unverified detail. Only an exact detail has a name constraint.
// The host promises no order, and its table keeps rows that tie in the order given.
export function releasesOf(records: readonly HostRecord[], binding: ReleaseBinding): readonly ReleaseRow[] | undefined {
  if ((binding.representation === DETAIL || binding.representation === LIVE) && records.length > 1) return undefined;
  const rows: ReleaseRow[] = [];
  for (const record of records) {
    const row = verified(record, binding);
    if (!row) return undefined;
    rows.push(row);
  }
  return rows.sort((a, b) => compareText(a.name, b.name) || compareText(a.namespace, b.namespace));
}

/** Where the page of one release is. */
export const releaseTarget = ({ name, namespace }: Pick<ReleaseRow, 'name' | 'namespace'>) => ({ page: RELEASE_PAGE, params: { namespace, name } });
/** The list, searched for a name. For a name that proves nothing, such as the one in a label that anybody can write. */
export const releasesNamed = (name: string) => ({ page: RELEASES_PAGE, params: { q: name } });
