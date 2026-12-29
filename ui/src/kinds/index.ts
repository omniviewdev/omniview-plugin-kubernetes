import type { IconName, LinkTarget, PageLinkTarget } from '@omniviewdev/kit';
import type { PageV1, PaletteResourceAddressV1, PaletteV1, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as host from '@omniviewdev/runtime/ui/v2';
import { addressKey, resourceVisualKey, typeVisualKey, useConnections, useResourceTypes, type ResourceType } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { RELEASE_TYPE, releaseTarget, reviewTarget, type ObjectGlyph } from '../helm';
import { OVERVIEW_ENTRY } from '../overview/entry';
import type { SidebarCounts } from '../sidebar/count';

import { clusterRoleBindingDefinition } from './clusterrolebindings/definition';
import { clusterRoleDefinition } from './clusterroles/definition';
import { componentStatusDefinition } from './componentstatuses/definition';
import { configMapDefinition } from './configmaps/definition';
import { cronJobDefinition } from './cronjobs/definition';
import { csiDriverDefinition } from './csidrivers/definition';
import { csiNodeDefinition } from './csinodes/definition';
import { csiStorageCapacityDefinition } from './csistoragecapacities/definition';
import { daemonSetDefinition } from './daemonsets/definition';
import { PROVIDER, rowTarget, typeKeyOf, type KindDefinition } from './definition';
import { deploymentDefinition } from './deployments/definition';
import type { ObjectRef } from './detail/overview';
import { detailPage } from './detail/page';
import { certificateDefinition } from './certificates/certificate';
import { certificateRequestDefinition, certificateSigningRequestDefinition } from './certificates/definitions';
import { withPage } from './detail/plain';
import { hasOverview } from './detail/useKindDetailPage';
import { endpointsDefinition } from './endpoints/definition';
import { endpointSliceDefinition } from './endpointslices/definition';
import { flowSchemaDefinition } from './flowschemas/definition';
import { horizontalPodAutoscalerDefinition } from './horizontalpodautoscalers/definition';
import { ingressClassDefinition } from './ingressclasses/definition';
import { ingressDefinition } from './ingresses/definition';
import { jobDefinition } from './jobs/definition';
import { leaseDefinition } from './leases/definition';
import { limitRangeDefinition } from './limitranges/definition';
import { listPage } from './list';
import { mutatingWebhookConfigurationDefinition } from './mutatingwebhookconfigurations/definition';
import { namespaceDefinition } from './namespaces/definition';
import { networkPolicyDefinition } from './networkpolicies/definition';
import { nodeDefinition } from './nodes/definition';
import { persistentVolumeClaimDefinition } from './persistentvolumeclaims/definition';
import { persistentVolumeDefinition } from './persistentvolumes/definition';
import { podDisruptionBudgetDefinition } from './poddisruptionbudgets/definition';
import { podDefinition } from './pods/definition';
import { usePrefetchKind, usePrefetchObject } from './prefetch';
import { priorityClassDefinition } from './priorityclasses/definition';
import { priorityLevelConfigurationDefinition } from './prioritylevelconfigurations/definition';
import { replicaSetDefinition } from './replicasets/definition';
import { replicationControllerDefinition } from './replicationcontrollers/definition';
import { resourceQuotaDefinition } from './resourcequotas/definition';
import { roleBindingDefinition } from './rolebindings/definition';
import { roleDefinition } from './roles/definition';
import { runtimeClassDefinition } from './runtimeclasses/definition';
import { secretDefinition } from './secrets/definition';
import { serviceAccountDefinition } from './serviceaccounts/definition';
import { serviceDefinition } from './services/definition';
import { statefulSetDefinition } from './statefulsets/definition';
import { storageClassDefinition } from './storageclasses/definition';
import { validatingAdmissionPolicyDefinition } from './validatingadmissionpolicies/definition';
import { validatingAdmissionPolicyBindingDefinition } from './validatingadmissionpolicybindings/definition';
import { validatingWebhookConfigurationDefinition } from './validatingwebhookconfigurations/definition';
import { volumeAttachmentDefinition } from './volumeattachments/definition';

// The registry of the kinds the plugin lists, in the order of the mock's sidebar (ch17 K61.2): the sidebar and the pages are made from it, so a kind is added by a definition and a line here, and the
// order of the sidebar is the order of these lists. The row type is erased in this one place (`any`), as the contribution contract erases it in its own record of pages (`PageV1`): each definition is typed
// together with its row where it is written.
// oxlint-disable-next-line typescript/no-explicit-any
type AnyKind = KindDefinition<any>;

/** The mock's top level, below the Overview and above the groups: Nodes, then Namespaces (it has Events between them, which is not built; the Overview is a page of the plugin and not a kind: `overview/`). Both live in no namespace. */
export const CLUSTER: readonly AnyKind[] = [nodeDefinition, namespaceDefinition];

/** The Workloads of the mock, in its order (Pods, Deployments, StatefulSets, DaemonSets, ReplicaSets, ReplicationControllers, Jobs, CronJobs, PodTemplates, ControllerRevisions): the ones this plugin lists so far. */
export const WORKLOADS: readonly AnyKind[] = [podDefinition, deploymentDefinition, statefulSetDefinition, daemonSetDefinition, replicaSetDefinition, replicationControllerDefinition, jobDefinition, cronJobDefinition];

/** The Config group of the mock (ConfigMaps, Secrets, ResourceQuotas, LimitRanges, HorizontalPodAutoscalers, PodDisruptionBudgets, PriorityClasses, RuntimeClasses, Leases, FlowSchemas, PriorityLevelConfigurations, ComponentStatuses, ...): the ones this plugin lists so far. */
export const CONFIG: readonly AnyKind[] = [
  configMapDefinition, secretDefinition, resourceQuotaDefinition, limitRangeDefinition, horizontalPodAutoscalerDefinition, podDisruptionBudgetDefinition, priorityClassDefinition, runtimeClassDefinition,
  leaseDefinition, flowSchemaDefinition, priorityLevelConfigurationDefinition, componentStatusDefinition,
];

/** The Network group of the mock (Services, Endpoints, EndpointSlices, Ingresses, IngressClasses, NetworkPolicies): all of it. */
export const NETWORK: readonly AnyKind[] = [serviceDefinition, endpointsDefinition, endpointSliceDefinition, ingressDefinition, ingressClassDefinition, networkPolicyDefinition];

/** The Storage group of the mock (PersistentVolumes, PersistentVolumeClaims, StorageClasses, VolumeAttachments, CSIDrivers, CSINodes, CSIStorageCapacities): all of it. */
export const STORAGE: readonly AnyKind[] = [persistentVolumeDefinition, persistentVolumeClaimDefinition, storageClassDefinition, volumeAttachmentDefinition, csiDriverDefinition, csiNodeDefinition, csiStorageCapacityDefinition];

/** The Access control group of the mock (ServiceAccounts, Roles, ClusterRoles, RoleBindings, ClusterRoleBindings, CertificateSigningRequests): the ones this plugin lists so far. */
export const ACCESS: readonly AnyKind[] = [serviceAccountDefinition, roleDefinition, clusterRoleDefinition, roleBindingDefinition, clusterRoleBindingDefinition, certificateSigningRequestDefinition];

/** The Admission group of the mock (webhook configurations, admission policies and their bindings; the mutating policies, which it names too, are not built). */
export const ADMISSION: readonly AnyKind[] = [mutatingWebhookConfigurationDefinition, validatingWebhookConfigurationDefinition, validatingAdmissionPolicyDefinition, validatingAdmissionPolicyBindingDefinition];

/**
 * The groups of the sidebar, in the mock's order, each with the glyph the mock gives it (`GROUPS` in shell-kubernetes.js: Workloads `LuLayers`, Config `LuSettings2`, Network `LuNetwork`, Storage `LuDatabase`,
 * Access control `LuShield`, Admission `LuShieldCheck`). Helm's is made by its own module (`../helm`), because a release is not a kind of the cluster's API. Its Custom resources group is made from the connection's catalog (`sidebar/customResources.ts`).
 */
export const SIDEBAR_GROUPS = [
  { id: 'workloads', label: 'Workloads', icon: 'layers', kinds: WORKLOADS },
  { id: 'config', label: 'Config', icon: 'settings-2', kinds: CONFIG },
  { id: 'network', label: 'Network', icon: 'network', kinds: NETWORK },
  { id: 'storage', label: 'Storage', icon: 'database', kinds: STORAGE },
  { id: 'access', label: 'Access control', icon: 'shield', kinds: ACCESS },
  { id: 'admission', label: 'Admission', icon: 'shield-check', kinds: ADMISSION },
] as const satisfies ReadonlyArray<{ readonly id: string; readonly label: string; readonly icon: IconName; readonly kinds: readonly AnyKind[] }>;

/** Every kind, in the order of the sidebar, each with a page of one object: the pages are made from it. */
export const KINDS: readonly AnyKind[] = [...CLUSTER, ...WORKLOADS, ...CONFIG, ...NETWORK, ...STORAGE, ...ACCESS, ...ADMISSION].map(withPage);

/** Every kind that has pages: those of the sidebar's groups, and a custom resource the plugin draws itself, which the sidebar lists among the custom resources. */
export const PAGED_KINDS: readonly AnyKind[] = [...KINDS, ...[certificateDefinition, certificateRequestDefinition].map(withPage)];

/** The types of the kinds, which the sidebar counts and a prefetch asks the size of: one array, so that both read one binding. */
export const KIND_TYPES: readonly string[] = KINDS.map(({ type }) => type);

/** Turns the host's verified native address into the same object route a list row opens. */
function resourceTarget({ provider, type, id, scope }: PaletteResourceAddressV1): PageLinkTarget | undefined {
  if (provider !== PROVIDER) return undefined;

  const review = reviewTarget({ type, id, scope });
  if (review) return review;

  const namespace = scope[0]?.dimension === 'namespace' ? scope[0].value : undefined;
  const namespaced = namespace !== undefined;
  if (scope.length !== (namespaced ? 1 : 0) || namespace === '') return undefined;

  if (type === RELEASE_TYPE) return namespaced ? releaseTarget({ name: id, namespace }) : undefined;

  // A type with no page here, such as a custom resource, is answered with nothing: the host then opens its own page of the object.
  const kind = PAGED_KINDS.find((candidate) => candidate.type === type);
  return rowTarget(kind?.namespaced === namespaced ? kind.detail : undefined, { name: id, namespace });
}

// Prefer workload entry points and lower supporting configuration and network projections. Other kinds stay neutral.
export const KIND_PALETTE = {
  resourceTarget,
  resourcePriorities: {
    [typeKeyOf(podDefinition)]: 'high',
    [typeKeyOf(deploymentDefinition)]: 'high',
    [typeKeyOf(statefulSetDefinition)]: 'high',
    [typeKeyOf(daemonSetDefinition)]: 'high',
    [typeKeyOf(jobDefinition)]: 'high',
    [typeKeyOf(cronJobDefinition)]: 'high',
    [typeKeyOf(configMapDefinition)]: 'low',
    [typeKeyOf(secretDefinition)]: 'low',
    [typeKeyOf(endpointsDefinition)]: 'low',
    [typeKeyOf(endpointSliceDefinition)]: 'low',
    [typeKeyOf(leaseDefinition)]: 'low',
  },
} satisfies PaletteV1;

/**
 * The other names a kind's page is known by, which the palette finds it by (the contract's sidebar `keywords`, C1e): the Kind as the API spells it (`Pod`, for a person who types the singular) and the short names `kubectl`
 * accepts (`po`; the kind's `shortNames`, held to a real server's discovery by `index.test.ts`). One word each, and at most two for any kind here, within the contract's eight; `list` is not one (as an alias of every kind it would be an exact name of all of them).
 */
const keywordsOf = (kind: AnyKind): readonly string[] => [kind.kind, ...kind.shortNames];

const entryOf = (kind: AnyKind, counts: SidebarCounts | undefined): SidebarNodeV1 => ({
  id: kind.page,
  label: kind.nouns.other,
  icon: kind.tile.icon,
  visual: typeKeyOf(kind),
  count: counts?.get(kind.page) ?? null,
  keywords: keywordsOf(kind),
});

/**
 * The sidebar's nodes: the Overview, the entries of the top level, then the groups, and in each group one entry per kind, with the kind's glyph and its count. A group has no count, and neither has the Overview, a
 * page of the connection and not a kind (`overview/entry.ts`: it is the same entry whatever it is given). `counts` says what each entry of a kind draws, by the id of its page (`ui/src/sidebar/`: a number, an
 * approximate number, or `null`); an entry it says nothing of draws `null` too, which holds the entry's slot at the width of a count with nothing in it, so that a count that arrives moves no label. Called with no
 * counts it is the static skeleton the host reads at admission, which is why every entry of a kind declares its slot there: a host that predates the slot refuses a `null` count by name, so the bundle is never drawn
 * wrong on it. `served` are the types of the connection's catalog: a kind the cluster does not serve has no entry, and a group with none left is not there; until the catalog answers every kind has one.
 */
export function sidebarNodes(counts?: SidebarCounts, served?: ReadonlySet<string>): readonly SidebarNodeV1[] {
  const entries = (kinds: readonly AnyKind[]) => kinds.filter((kind) => served?.has(kind.type) ?? true).map((kind) => entryOf(kind, counts));
  const groups = SIDEBAR_GROUPS.map((group) => ({ id: group.id, label: group.label, icon: group.icon, children: entries(group.kinds) }));
  return [OVERVIEW_ENTRY, ...entries(CLUSTER), ...groups.filter((group) => group.children.length > 0)];
}

/**
 * Where a reference to another object goes: the page of the kind it names, when the plugin has one, with the object's identity. A kind with no page has no link, so no reference leads nowhere. (The Pod's page is
 * the plugin's own, and is a page like any other here.)
 */
export function detailTarget({ group, kind, name, namespace }: ObjectRef): LinkTarget | undefined {
  // A reference that says its group names a kind of that group alone. A custom resource's page needs the group said: `Certificate` is a kind of more than one project.
  const found = PAGED_KINDS.find((candidate) => candidate.kind === kind && (group === undefined ? KINDS.includes(candidate) : candidate.identity.group === group));
  return rowTarget(found?.detail, { name, namespace });
}

/**
 * The pages of the kinds, by id: the list page of each kind, by the id of its sidebar entry, and the generic page of one object of each kind that has an overview (`detail/page.ts`), by the id of its own, which has
 * no sidebar entry. A kind whose page of one object is its own (the Pod's) is contributed by the plugin's entry, not made here.
 */
export function kindPages(): Readonly<Record<string, PageV1>> {
  return Object.fromEntries([
    ...PAGED_KINDS.map((kind): [string, PageV1] => [kind.page, { ...listPage(kind, detailTarget), usePrefetch: (context) => { usePrefetchKind(kind, context, KIND_TYPES); } }]),
    ...PAGED_KINDS.filter(hasOverview).map((kind): [string, PageV1] => [kind.detail.page, { ...detailPage(kind, detailTarget), usePrefetch: (context) => { usePrefetchObject(kind, context); } }]),
  ]);
}

type GroupKind = { readonly group: string; readonly kind: string };
type OneObject = { readonly authority: string; readonly namespace: string; readonly name: string };

/** The kinds the plugin draws itself, by group and kind (no kind has a slash in it). */
const DRAWN: ReadonlyMap<string, AnyKind> = new Map(PAGED_KINDS.map((kind) => [`${kind.identity.group}/${kind.kind}`, kind]));

/** The kind of a name alone, for a reference whose group is wrong or unsaid. `null` where the plugin draws two of the name. */
const BY_KIND = new Map<string, AnyKind | null>();
for (const kind of PAGED_KINDS) BY_KIND.set(kind.kind, BY_KIND.has(kind.kind) ? null : kind);

/** The host's page of one object of a type that no plugin draws a page of (`ui-next/plugins/host/schemaPages`): `{ type, id }` and `scope.<dimension>`, its value after a `=`. */
const SCHEMA_OBJECT_PAGE = 'omniview.schema-object';

/** A host that predates described keys draws the fallback glyph for a kind the catalog does not say. */
const describes = () => typeof host.describedVisualKey === 'function';

/** The plural `kubectl` guesses for a kind (apimachinery's `UnsafeGuessKindToResource`). */
function pluralOf(kind: string): string {
  const singular = kind.toLowerCase();
  if (singular.endsWith('endpoints')) return singular;
  if (singular.endsWith('s')) return `${singular}es`;
  return singular.endsWith('y') ? `${singular.slice(0, -1)}ies` : `${singular}s`;
}

const readable = ({ capabilities }: ResourceType) => capabilities.some(({ operation }) => operation === 'get');

/** The catalog's type of each group and kind. Of several, the only one that can be read; `null` where that does not say which. */
function servedBy(types: readonly ResourceType[]): ReadonlyMap<string, ResourceType | null> {
  const named = new Map<string, ResourceType[]>();
  for (const type of types) {
    // A type of the API is keyed `k8s:<group>/<resource>`, and its display name is its Kind.
    if (!type.type.startsWith('k8s:')) continue;
    const key = `${type.type.slice(4, type.type.indexOf('/'))}/${type.displayName}`;
    const held = named.get(key);
    if (held) held.push(type);
    else named.set(key, [type]);
  }

  return new Map(
    Array.from(named, ([key, all]) => {
      const one = all.length === 1 ? all : all.filter(readable);
      return [key, one.length === 1 ? one[0] : null];
    }),
  );
}

function objectsOf(types: readonly ResourceType[]) {
  const served = servedBy(types);
  // The glyph of a kind is asked for every row that names one.
  const glyphs = new Map<string, ReturnType<ObjectGlyph>>();

  const keyOfKind = (key: string, { group, kind }: GroupKind): string | undefined => {
    const drawn = DRAWN.get(key);
    if (drawn) return typeKeyOf(drawn);
    const type = served.get(key);
    if (type) return typeVisualKey(PROVIDER, type.type);
    // No one type says: the store is asked what such a thing would look like, which the packs' defaults for a whole group answer.
    return describes() ? host.describedVisualKey(PROVIDER, `k8s:${group}/${pluralOf(kind)}`, {}) : undefined;
  };

  return {
    /** Where the page of an object is that a stored manifest names, by its API group, because another group can have a kind of the same name. */
    objectTarget({ group, kind, name, namespace }: ObjectRef & GroupKind): PageLinkTarget | undefined {
      const key = `${group}/${kind}`;
      const drawn = DRAWN.get(key);
      if (drawn) return rowTarget(drawn.detail, { name, namespace });

      const type = served.get(key);
      if (!type || !name || !readable(type)) return undefined;
      const params: Record<string, string> = { type: type.type, id: name };
      for (const dimension of type.identityDimensions) {
        if (dimension.name !== 'namespace' || !namespace) return undefined;
        params['scope.namespace'] = `=${namespace}`;
      }
      return { page: SCHEMA_OBJECT_PAGE, params };
    },

    /** How an object's kind looks, on every page of the plugin: the key of it in the window's store, and the glyph of the plugin's own definition until the store has one. */
    objectGlyph(object: GroupKind): ReturnType<ObjectGlyph> {
      const key = `${object.group}/${object.kind}`;
      let glyph = glyphs.get(key);
      if (!glyph) {
        glyphs.set(key, (glyph = { type: keyOfKind(key, object), fallback: (DRAWN.get(key) ?? BY_KIND.get(object.kind))?.tile.icon ?? 'box' }));
      }
      return glyph;
    },

    /** Whether objects of the kind lie in a namespace. Undefined: neither the plugin nor the catalog knows the kind. */
    isNamespaced({ group, kind }: GroupKind): boolean | undefined {
      const key = `${group}/${kind}`;
      return DRAWN.get(key)?.namespaced ?? served.get(key)?.identityDimensions.some(({ name }) => name === 'namespace');
    },

    /** The key of the look of `one` object: the logo of what it runs. */
    objectLogo({ group, kind }: GroupKind, one: OneObject): string | undefined {
      const key = `${group}/${kind}`;
      const type = DRAWN.get(key)?.type ?? served.get(key)?.type;
      const address = type && addressKey({ provider: PROVIDER, authority: one.authority, type, scope: [{ dimension: 'namespace', value: one.namespace }], id: one.name });
      return address ? resourceVisualKey(address) : undefined;
    },
  };
}

const NO_TYPES: readonly ResourceType[] = [];
/** One index for each catalog revision, shared by every page that reads it. */
const indexed = new WeakMap<readonly ResourceType[], ReturnType<typeof objectsOf>>();

/** Where the objects of a connection's catalog are and how they look. Without a catalog: the plugin's own kinds, and the look of the rest by its group. */
export function objectsIn(types: readonly ResourceType[] = NO_TYPES) {
  let objects = indexed.get(types);
  if (!objects) indexed.set(types, (objects = objectsOf(types)));
  return objects;
}

/** The last catalog read of a connection, which stands while the connection reconnects and reads it again. The oldest first. */
const lastRead = new Map<string, { readonly plugin: string; readonly connection: string; readonly types: readonly ResourceType[] }>();
const LAST_READ_LIMIT = 8;

/** `objectsIn` of the catalog of `connection`, which the sidebar reads too. */
export function useObjects(plugin: string, connection: string | undefined) {
  const route = useMemo(() => ({ connection: connection ?? '' }), [connection]);
  const read = useResourceTypes({ pluginID: plugin, route, enabled: connection !== undefined }).resourceTypes.data;
  const known = useConnections({ plugin }).connections.data;
  // A connection that is gone takes its catalog with it: its id can come back as another cluster's.
  if (known) {
    for (const [key, held] of lastRead) {
      if (held.plugin === plugin && !known.some(({ id }) => id === held.connection)) lastRead.delete(key);
    }
  }
  if (connection === undefined) return objectsIn();

  const key = `${plugin}/${connection}`;
  if (read && lastRead.get(key)?.types !== read) {
    lastRead.delete(key);
    lastRead.set(key, { plugin, connection, types: read });
    const [oldest] = lastRead.keys();
    if (lastRead.size > LAST_READ_LIMIT && oldest !== undefined) lastRead.delete(oldest);
  }
  return objectsIn(read ?? lastRead.get(key)?.types);
}
