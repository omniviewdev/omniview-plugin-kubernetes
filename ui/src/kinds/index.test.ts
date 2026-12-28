import type { ResourceType } from '@omniviewdev/runtime/ui/v2';
import { addressKey, resourceVisualKey } from '@omniviewdev/runtime/ui/v2';
import type { SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { isIconName } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { contributionV1 } from '../entry';
import { OVERVIEW_ENTRY, OVERVIEW_PAGE, OVERVIEW_TILE } from '../overview/entry';
import discovery from '../palette/fixtures/discovery.json';

import { GENERIC_TILE, typeOf } from './definition';
import { listDefinition } from './list';
import { hostRecord, type Capture } from './testing';

import { objectsIn,
  ACCESS,
  ADMISSION,
  CLUSTER,
  CONFIG,
  KINDS,
  PAGED_KINDS,
  NETWORK,
  SIDEBAR_GROUPS,
  STORAGE,
  WORKLOADS,
  detailTarget,
  kindPages,
  sidebarNodes,
} from './index';

// The registry of the kinds the plugin lists: the order the mock's sidebar names them (K61.2), and the facts every definition must hold for the one generic list page and the one data
// hook to serve it. A kind is added by a definition and a line in the registry; these cases are what a definition is held to.

const SORT_KINDS = ['text', 'number', 'ratio', 'time'];

/** The mock's `kindLabel(kind, { plural: true })` (shell-kubernetes.js, ch17 K60.4): `Endpoints` is its own plural, `y` after a consonant is `ies`, `s`, `x`, `z`, `ch` and `sh` take `es`, the rest take `s`. */
const pluralOf = (kind: string): string =>
  kind === 'Endpoints'
    ? kind
    : /[^aeiou]y$/.test(kind)
      ? `${kind.slice(0, -1)}ies`
      : /(s|x|z|ch|sh)$/.test(kind)
        ? `${kind}es`
        : `${kind}s`;

/** The kinds that live in no namespace, whether at the top level of the sidebar or in a group. */
const CLUSTER_SCOPED = new Set([
  'Node',
  'Namespace',
  'PersistentVolume',
  'StorageClass',
  'PriorityClass',
  'RuntimeClass',
  'IngressClass',
  'ClusterRole',
  'ClusterRoleBinding',
  'CertificateSigningRequest',
  'FlowSchema',
  'PriorityLevelConfiguration',
  'ComponentStatus',
  'VolumeAttachment',
  'CSIDriver',
  'CSINode',
  'MutatingWebhookConfiguration',
  'ValidatingWebhookConfiguration',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
]);

const nounsOf = (kinds: readonly { readonly nouns: { readonly other: string } }[]) =>
  kinds.map((kind) => kind.nouns.other);

describe("the sidebar of the mock (K61.2): the kinds this plugin lists so far, in the mock's order", () => {
  it("lists Nodes and Namespaces at the top: they are the mock's top level (the Overview is a page of the plugin and not a kind, `overview/`; Events is not built)", () => {
    expect(nounsOf(CLUSTER)).toEqual(['Nodes', 'Namespaces']);
    expect(CLUSTER.map((kind) => kind.page)).toEqual(['nodes', 'namespaces']);
  });

  it('lists Pods, Deployments, StatefulSets, DaemonSets, ReplicaSets, ReplicationControllers, Jobs and CronJobs in Workloads (PodTemplates and ControllerRevisions are not built yet)', () => {
    expect(nounsOf(WORKLOADS)).toEqual([
      'Pods',
      'Deployments',
      'StatefulSets',
      'DaemonSets',
      'ReplicaSets',
      'ReplicationControllers',
      'Jobs',
      'CronJobs',
    ]);
    expect(WORKLOADS.map((kind) => kind.page)).toEqual([
      'pods',
      'deployments',
      'statefulsets',
      'daemonsets',
      'replicasets',
      'replicationcontrollers',
      'jobs',
      'cronjobs',
    ]);
  });

  it('lists ConfigMaps, Secrets, ResourceQuotas, LimitRanges, HorizontalPodAutoscalers and PodDisruptionBudgets in Config, with PriorityClasses, RuntimeClasses, Leases, FlowSchemas, PriorityLevelConfigurations and ComponentStatuses after them', () => {
    expect(nounsOf(CONFIG)).toEqual([
      'ConfigMaps',
      'Secrets',
      'ResourceQuotas',
      'LimitRanges',
      'HorizontalPodAutoscalers',
      'PodDisruptionBudgets',
      'PriorityClasses',
      'RuntimeClasses',
      'Leases',
      'FlowSchemas',
      'PriorityLevelConfigurations',
      'ComponentStatuses',
    ]);
    expect(CONFIG.map((kind) => kind.page)).toEqual([
      'configmaps',
      'secrets',
      'resourcequotas',
      'limitranges',
      'horizontalpodautoscalers',
      'poddisruptionbudgets',
      'priorityclasses',
      'runtimeclasses',
      'leases',
      'flowschemas',
      'prioritylevelconfigurations',
      'componentstatuses',
    ]);
  });

  it("lists Services, Endpoints, EndpointSlices, Ingresses, IngressClasses and NetworkPolicies in Network, in the mock's order", () => {
    expect(nounsOf(NETWORK)).toEqual([
      'Services',
      'Endpoints',
      'EndpointSlices',
      'Ingresses',
      'IngressClasses',
      'NetworkPolicies',
    ]);
    expect(NETWORK.map((kind) => kind.page)).toEqual([
      'services',
      'endpoints',
      'endpointslices',
      'ingresses',
      'ingressclasses',
      'networkpolicies',
    ]);
  });

  it("lists PersistentVolumes, PersistentVolumeClaims, StorageClasses, VolumeAttachments, CSIDrivers, CSINodes and CSIStorageCapacities in Storage, in the mock's order", () => {
    expect(nounsOf(STORAGE)).toEqual([
      'PersistentVolumes',
      'PersistentVolumeClaims',
      'StorageClasses',
      'VolumeAttachments',
      'CSIDrivers',
      'CSINodes',
      'CSIStorageCapacities',
    ]);
    expect(STORAGE.map((kind) => kind.page)).toEqual([
      'persistentvolumes',
      'persistentvolumeclaims',
      'storageclasses',
      'volumeattachments',
      'csidrivers',
      'csinodes',
      'csistoragecapacities',
    ]);
  });

  it('lists ServiceAccounts, Roles, ClusterRoles, RoleBindings, ClusterRoleBindings and CertificateSigningRequests in Access control', () => {
    expect(nounsOf(ACCESS)).toEqual([
      'ServiceAccounts',
      'Roles',
      'ClusterRoles',
      'RoleBindings',
      'ClusterRoleBindings',
      'CertificateSigningRequests',
    ]);
    expect(ACCESS.map((kind) => kind.page)).toEqual([
      'serviceaccounts',
      'roles',
      'clusterroles',
      'rolebindings',
      'clusterrolebindings',
      'certificatesigningrequests',
    ]);
  });

  it("lists the webhook configurations and the admission policies and their bindings in Admission, in the mock's order", () => {
    expect(nounsOf(ADMISSION)).toEqual(['MutatingWebhookConfigurations', 'ValidatingWebhookConfigurations', 'ValidatingAdmissionPolicies', 'ValidatingAdmissionPolicyBindings']);
    expect(ADMISSION.map((kind) => kind.page)).toEqual(['mutatingwebhookconfigurations', 'validatingwebhookconfigurations', 'validatingadmissionpolicies', 'validatingadmissionpolicybindings']);
  });

  // The skeleton is read at admission by a host: a host that predates the count slot refuses a `null` count by name, and one that has it holds the slot at the width of a count from the first frame, so a count that
  // arrives moves no label. So every entry of a kind declares its slot (`count: null`); a group has no count, and so no slot, and neither has the Overview, which is a page of the connection and not a kind.
  // Each entry of a kind also carries the key of its type's visual, the very key the backend sends for the type (`type:<provider>/<type>`): the sidebar draws what the packs and the person's rules say of the type over the kind's glyph.
  it("is the Overview, then the top-level entries, then the groups Workloads, Config, Network, Storage, Access control and Admission: an entry for each kind, with the kind's glyph, its type's visual and its count slot held (`count: null`), and no count on a group", () => {
    const entry = (kind: (typeof KINDS)[number]) => ({
      id: kind.page,
      label: kind.nouns.other,
      icon: kind.tile.icon,
      visual: `type:kubernetes/${kind.type}`,
      count: null,
      keywords: [kind.kind, ...kind.shortNames],
    });
    expect(sidebarNodes()).toEqual([
      OVERVIEW_ENTRY,
      ...CLUSTER.map(entry),
      ...SIDEBAR_GROUPS.map((group) => ({
        id: group.id,
        label: group.label,
        icon: group.icon,
        children: group.kinds.map(entry),
      })),
    ]);
    expect(sidebarNodes()[0]).toBe(OVERVIEW_ENTRY);
    for (const node of sidebarNodes()) {
      if (node.children !== undefined) {
        expect(node).not.toHaveProperty('count');
      }
    }
    expect(SIDEBAR_GROUPS.map((group) => [group.id, group.label])).toEqual([
      ['workloads', 'Workloads'],
      ['config', 'Config'],
      ['network', 'Network'],
      ['storage', 'Storage'],
      ['access', 'Access control'],
      ['admission', 'Admission'],
    ]);
    expect(SIDEBAR_GROUPS.map((group) => group.kinds)).toEqual([
      WORKLOADS,
      CONFIG,
      NETWORK,
      STORAGE,
      ACCESS,
      ADMISSION,
    ]);
  });

  it('has a list page for each kind, by the id of its sidebar entry, and a detail page of its own for each kind that has an overview', () => {
    const pages = kindPages();
    const detailed = PAGED_KINDS.filter((kind) => kind.detail?.overview !== undefined);
    expect(Object.keys(pages)).toEqual([
      ...PAGED_KINDS.map((kind) => kind.page),
      ...detailed.map((kind) => kind.detail?.page),
    ]);
    // cert-manager's requests have pages and no place among the kinds of the sidebar.
    expect(PAGED_KINDS.filter((kind) => !KINDS.includes(kind)).map((kind) => kind.kind)).toEqual(['Certificate', 'CertificateRequest']);
    for (const kind of PAGED_KINDS) {
      expect(pages[kind.page]?.kind, kind.page).toBe('filter-list');
    }
    for (const kind of detailed) {
      expect(pages[kind.detail?.page ?? '']?.kind, kind.kind).toBe('detail');
    }
  });

  it('has a read ahead on every list page and every page of one object, which the host mounts while a person shows intent to open it', () => {
    for (const [id, page] of Object.entries(kindPages())) {
      expect(page.kind === 'filter-list' || page.kind === 'detail' ? page.usePrefetch : undefined, id).toBeTypeOf('function');
    }
  });

  it('registers the custom Pod page outside the generic overview registry', () => {
    expect(
      KINDS.filter((kind) => kind.detail !== undefined && kind.detail.overview === undefined).map(
        (kind) => kind.kind,
      ),
    ).toEqual(['Pod']);
  });

  it('names a page of one object by a page id of its own, the Kind in lower case (with `-object` where a list page has that), that no list page has', () => {
    for (const kind of KINDS.filter((candidate) => candidate.detail !== undefined)) {
      const id = kind.kind.toLowerCase();
      expect(kind.detail?.page, kind.kind).toBe(id === kind.page ? `${id}-object` : id);
      expect(
        KINDS.some((other) => other.page === kind.detail?.page),
        kind.kind,
      ).toBe(false);
    }
  });

  it("names a kind that lives in no namespace by its name alone, and a kind that lives in one by its namespace and its name: the catalog's own dimensions", () => {
    for (const kind of KINDS.filter((candidate) => candidate.detail !== undefined)) {
      expect(kind.detail?.identity, kind.kind).toEqual(
        CLUSTER_SCOPED.has(kind.kind) ? ['name'] : ['namespace', 'name'],
      );
    }
  });
});

describe('the palette\'s page of a resource the host names', () => {
  const read = contributionV1.palette.resourceTarget;
  const address = { provider: 'kubernetes', id: 'settings' };
  const scope = [{ dimension: 'namespace', value: 'checkout' }];

  it('is the plugin\'s page of the object, for a kind that has one', () => {
    expect(read({ ...address, type: 'k8s:/configmaps', scope })).toEqual({ page: 'configmap', params: { namespace: 'checkout', name: 'settings' } });
  });

  it('is nothing for a custom resource, so that the host opens its own page of the object', () => {
    expect(read({ ...address, type: 'k8s:inventory.example/widgets', scope })).toBeUndefined();
    expect(read({ ...address, type: 'k8s:global.example/widgets', scope: [] })).toBeUndefined();
  });

  it('is nothing for a foreign provider, a kind without a page or a scope that is not the kind\'s', () => {
    const configMap = { ...address, type: 'k8s:/configmaps', scope };
    expect(read({ ...configMap, provider: 'other' })).toBeUndefined();
    expect(read({ ...configMap, type: 'k8s:apps/controllerrevisions' })).toBeUndefined();
    expect(read({ ...configMap, id: '' })).toBeUndefined();
    expect(read({ ...configMap, scope: [] })).toBeUndefined();
    expect(read({ ...configMap, type: 'k8s:/namespaces' })).toBeUndefined();
    expect(read({ ...configMap, scope: [...scope, { dimension: 'namespace', value: 'another' }] })).toBeUndefined();
    expect(read({ ...configMap, scope: [{ dimension: 'zone', value: 'checkout' }] })).toBeUndefined();
  });
});

const { objectTarget, objectVisual } = objectsIn();

describe('objectTarget: where an object of a stored manifest goes', () => {
  it('opens the page of a kind only when the API group is that kind\'s too', () => {
    expect(objectTarget({ group: 'apps', kind: 'Deployment', name: 'web', namespace: 'shop' })).toEqual({ page: 'deployment', params: { namespace: 'shop', name: 'web' } });
    expect(objectTarget({ group: 'example.com', kind: 'Deployment', name: 'web', namespace: 'shop' })).toBeUndefined();
  });
});

describe('detailTarget: where a reference to another object goes', () => {
  it("is the page of the kind with the object's identity, when the plugin has a page for the kind: the first batch and the Pod", () => {
    expect(detailTarget({ kind: 'CronJob', name: 'nightly', namespace: 'batch' })).toEqual({
      page: 'cronjob',
      params: { namespace: 'batch', name: 'nightly' },
    });
    expect(detailTarget({ kind: 'Service', name: 'cart', namespace: 'checkout' })).toEqual({
      page: 'service',
      params: { namespace: 'checkout', name: 'cart' },
    });
    expect(detailTarget({ kind: 'Pod', name: 'cart-api-0', namespace: 'checkout' })).toEqual({
      page: 'pod',
      params: { namespace: 'checkout', name: 'cart-api-0' },
    });
    expect(
      detailTarget({ kind: 'ReplicaSet', name: 'cart-api-86bf766589', namespace: 'checkout' }),
    ).toEqual({
      page: 'replicaset',
      params: { namespace: 'checkout', name: 'cart-api-86bf766589' },
    });
  });

  it('names a kind that lives in no namespace by its name alone', () => {
    expect(detailTarget({ kind: 'Node', name: 'kind-control-plane' })).toEqual({
      page: 'node',
      params: { name: 'kind-control-plane' },
    });
  });

  it('names a kind that lives in no namespace by its name alone, whatever namespace the reference carries: a Pod on a Node is in a namespace and the Node is in none', () => {
    expect(detailTarget({ kind: 'Node', name: 'n1', namespace: 'kube-system' })).toEqual({
      page: 'node',
      params: { name: 'n1' },
    });
  });

  it('is the page of a Secret, a PersistentVolumeClaim and a ServiceAccount by namespace and name, and of a StorageClass by its name alone', () => {
    expect(detailTarget({ kind: 'Secret', name: 'tls', namespace: 'ci' })).toEqual({ page: 'secret', params: { namespace: 'ci', name: 'tls' } });
    expect(detailTarget({ kind: 'PersistentVolumeClaim', name: 'data', namespace: 'ci' })).toEqual({ page: 'persistentvolumeclaim', params: { namespace: 'ci', name: 'data' } });
    expect(detailTarget({ kind: 'ServiceAccount', name: 'builder', namespace: 'ci' })).toEqual({ page: 'serviceaccount', params: { namespace: 'ci', name: 'builder' } });
    expect(detailTarget({ kind: 'StorageClass', name: 'fast' })).toEqual({ page: 'storageclass', params: { name: 'fast' } });
    expect(detailTarget({ kind: 'StorageClass', name: 'fast', namespace: 'ci' })).toEqual({ page: 'storageclass', params: { name: 'fast' } });
  });

  it('is the page of a PersistentVolume by its name alone, whatever namespace a reference carries', () => {
    expect(detailTarget({ kind: 'PersistentVolume', name: 'pv-1' })).toEqual({ page: 'persistentvolume', params: { name: 'pv-1' } });
    expect(detailTarget({ kind: 'PersistentVolume', name: 'pv-1', namespace: 'ci' })).toEqual({ page: 'persistentvolume', params: { name: 'pv-1' } });
  });

  it('is nothing for a kind the plugin has no page for, so a reference to one is plain text and no link goes nowhere', () => {
    expect(detailTarget({ kind: 'Unheard', name: 'x', namespace: 'y' })).toBeUndefined();
  });

  it('is nothing for an object that cannot be named: a kind that lives in a namespace, with none given', () => {
    expect(detailTarget({ kind: 'Deployment', name: 'cart-api' })).toBeUndefined();
    expect(detailTarget({ kind: 'Deployment', name: 'cart-api', namespace: '' })).toBeUndefined();
  });
});

// The counts the sidebar draws are the plugin's to read (`ui/src/sidebar/`); the registry only says where each one goes: on the entry of the kind, by the id of its page, and on nothing else.
describe('sidebarNodes: the counts of the entries', () => {
  const leavesOf = (nodes: readonly SidebarNodeV1[]): readonly SidebarNodeV1[] =>
    nodes.flatMap((node) => (node.children === undefined ? [node] : leavesOf(node.children)));
  const countOf = (nodes: readonly SidebarNodeV1[], id: string) =>
    leavesOf(nodes).find((leaf) => leaf.id === id)?.count;

  it('puts the count it is given on the entry of the page it is given it for: a number, an approximate number, or none', () => {
    const nodes = sidebarNodes(
      new Map([
        ['pods', 12],
        ['deployments', { value: 300, approximate: true }],
        ['secrets', null],
      ]),
    );

    expect(countOf(nodes, 'pods')).toBe(12);
    expect(countOf(nodes, 'deployments')).toEqual({ value: 300, approximate: true });
    expect(countOf(nodes, 'secrets')).toBeNull();
  });

  it('puts zero on an entry: it is a count', () => {
    expect(countOf(sidebarNodes(new Map([['pods', 0]])), 'pods')).toBe(0);
  });

  it('holds the slot of an entry it is given nothing for: no number yet, and none for the Overview, which is no kind and has no slot', () => {
    const nodes = sidebarNodes(new Map([['pods', 12]]));

    for (const leaf of leavesOf(nodes)) {
      if (leaf.id === OVERVIEW_PAGE) {
        expect(leaf, leaf.id).not.toHaveProperty('count');
      } else if (leaf.id !== 'pods') {
        expect(leaf.count, leaf.id).toBeNull();
      }
    }
  });

  it('gives the Overview no count, whatever it is given for its id: a page of the connection is not counted', () => {
    expect(
      sidebarNodes(new Map([[OVERVIEW_PAGE, 5]])).find((node) => node.id === OVERVIEW_PAGE),
    ).not.toHaveProperty('count');
  });

  it('is the skeleton when it is given no counts, or none that name an entry', () => {
    expect(sidebarNodes(new Map())).toEqual(sidebarNodes());
    expect(sidebarNodes(new Map([['nowhere', 3]]))).toEqual(sidebarNodes());
  });

  it('gives a group no count, whatever it is given for the id of the group', () => {
    const nodes = sidebarNodes(
      new Map([
        ['workloads', 5],
        ['nodes', 2],
      ]),
    );
    const workloads = nodes.find((node) => node.id === 'workloads');

    expect(workloads).toBeDefined();
    expect(workloads).not.toHaveProperty('count');
    expect(countOf(nodes, 'nodes')).toBe(2);
  });

  it('keeps the words, the glyphs and the order of the skeleton, whatever it is given', () => {
    const strip = (nodes: readonly SidebarNodeV1[]): unknown =>
      nodes.map(({ count: _count, children, ...rest }) => ({
        ...rest,
        ...(children === undefined ? {} : { children: strip(children) }),
      }));

    expect(strip(sidebarNodes(new Map(KINDS.map((kind, index) => [kind.page, index]))))).toEqual(
      strip(sidebarNodes()),
    );
  });
});

describe.each(KINDS.map((kind) => [kind.kind, kind] as const))(
  'the %s definition',
  (_name, kind) => {
    const clustered = CLUSTER_SCOPED.has(kind.kind);

    it("names the type the plugin's catalog gives it: k8s:<group>/<resource>", () => {
      expect(kind.type).toBe(typeOf(kind.identity));
      expect(kind.type).toBe(`k8s:${kind.identity.group}/${kind.identity.resource}`);
      expect(kind.identity.resource).toBe(kind.identity.resource.toLowerCase());
    });

    it("says its nouns in the user's words: the Kind and its plural (KL1)", () => {
      expect(kind.nouns.one).toBe(kind.kind);
      expect(kind.nouns.other).toBe(pluralOf(kind.kind));
    });

    it("draws a tile with a glyph of the kit's registry, the plugin's one tone", () => {
      expect(isIconName(kind.tile.icon)).toBe(true);
      expect(kind.tile.tone).toBe('blue');
    });

    it('leads with the identity column, which is required and the only one of its fit, and has a field for each column', () => {
      const [first, ...rest] = kind.columns;
      expect(first).toMatchObject({ id: 'name', label: 'Name', fit: 'id', required: true });
      expect(rest.filter((column) => column.fit === 'id')).toEqual([]);
      expect(kind.fields.map((field) => field.id)).toEqual(kind.columns.map((column) => column.id));
      expect(new Set(kind.columns.map((column) => column.id)).size).toBe(kind.columns.length);
    });

    it('gives each column a sort kind of the closed set, a width, and a side', () => {
      for (const column of kind.columns) {
        expect(SORT_KINDS, column.id).toContain(column.sort);
        expect(column.width, column.id).toBeGreaterThan(0);
        expect(['left', 'right'], column.id).toContain(column.align);
      }
    });

    it('sorts by a column it has, ascending, until told otherwise', () => {
      expect(kind.columns.map((column) => column.id)).toContain(kind.list.defaultSort.id);
      expect(kind.list.defaultSort.direction).toBe('asc');
    });

    it('filters exact label values and annotation presence without turning omitted metadata into absence', () => {
      const { fields } = kind.list.filters;
      const labels = fields.find((field) => field.id === 'labels');
      const annotations = fields.find((field) => field.id === 'annotations');
      if (labels?.kind !== 'keyed' || annotations?.kind !== 'keyed') throw new Error(`Missing metadata fields on ${kind.kind}`);
      const { group, version } = kind.identity;
      const apiVersion = group === '' ? version : `${group}/${version}`;
      const host = hostRecord({
        apiVersion, kind: kind.kind,
        metadata: { name: 'example', labels: { tier: 'API' }, annotations: { owner: 'ignored' } },
      }, `${kind.type}:example`, kind.type);
      const row = kind.model.row(host);
      expect(labels.read(row, 'tier')).toBe('API');
      expect(labels.read(row, 'other')).toBeUndefined();
      expect(annotations.read(row, 'owner')).toBe(true);
      const model = `kubernetes.model.v1/${apiVersion}`;
      const partial = kind.model.row({ ...host, record: {
        ...host.record,
        representation: { id: model, revision: model },
        coverage: { kind: 'partial', paths: ['/metadata/managedFields', '/metadata/labels/tier'] },
      } });
      expect(labels.read(partial, 'tier')).toBeNull();
      expect(annotations.read(partial, 'owner')).toBe(true);
    });

    it('uses one line per row and puts Namespace beside Name only for namespaced kinds', () => {
      const list = listDefinition(kind, detailTarget);
      expect(kind.namespaced).toBe(!clustered);
      expect(list.lines).toBe(1);
      // Every kind leads its Name cell with the 20 px tile, so every list says its rows are as tall as it.
      expect(list.rowGlyph).toBe(20);
      expect(list.columns[0]?.id).toBe('name');
      const namespace = list.columns.find((column) => column.id === 'namespace');
      if (clustered) {
        expect(namespace).toBeUndefined();
      } else {
        expect(list.columns[1]).toBe(namespace);
        expect(namespace).toMatchObject({ header: 'Namespace', sortKind: 'text' });
        expect(namespace?.sortKey?.({ namespace: 'ns' })).toBe('ns');
        expect(namespace?.sortKey?.({ namespace: '' })).toBeUndefined();
      }
    });

    it("reads the objects the API calls it: the fixture's apiVersion and Kind are the definition's", () => {
      const directory = kind.identity.resource;
      const { captures } = JSON.parse(
        readFileSync(
          path.join(import.meta.dirname, directory, 'fixtures', `${directory}-table.json`),
          'utf8',
        ),
      ) as { captures: readonly Capture[] };
      const apiVersion =
        kind.identity.group === ''
          ? kind.identity.version
          : `${kind.identity.group}/${kind.identity.version}`;
      for (const { rows } of captures) {
        expect(rows.length).toBeGreaterThan(0);
        for (const { object } of rows) {
          expect(object.apiVersion).toBe(apiVersion);
          expect(object.kind).toBe(kind.kind);
        }
      }
    });
  },
);


/**
 * The mock's glyph of each kind (`KIND_GLYPHS` in shell-kubernetes.js) and of each group (`GROUPS`), with the name the kit's registry gives it (host docs/ui-next/status/G1.md); `null` is a mock glyph the registry
 * lacks (the kind keeps the generic tile, and the PR lists it). When the kit gains one of those, the case below fails until the kind names it.
 */
const MOCK_KIND_GLYPHS: ReadonlyArray<readonly [kind: string, mock: string, kit: string | null]> = [
  ['Node', 'LuServer', 'server'],
  ['Namespace', 'LuFolderTree', 'folder-tree'],
  ['Pod', 'LuBox', 'box'],
  ['Deployment', 'LuRocket', 'rocket'],
  ['StatefulSet', 'LuListOrdered', 'list-ordered'],
  ['DaemonSet', 'LuServerCog', 'server-cog'],
  ['ReplicaSet', 'LuCopy', 'copy'],
  ['Job', 'LuClipboardCheck', 'clipboard-check'],
  ['CronJob', 'LuCalendarClock', 'calendar-clock'],
  ['ConfigMap', 'LuFileCog', 'file-cog'],
  ['Secret', 'LuKeyRound', 'key-round'],
  ['ResourceQuota', 'LuGauge', 'gauge'],
  ['LimitRange', 'LuRuler', 'ruler'],
  ['HorizontalPodAutoscaler', 'LuScaling', 'scaling'],
  ['PodDisruptionBudget', 'LuUmbrella', 'umbrella'],
  ['PriorityClass', 'LuArrowUpWideNarrow', 'arrow-up-wide-narrow'],
  ['RuntimeClass', 'LuCpu', 'cpu'],
  ['Service', 'LuWaypoints', 'waypoints'],
  ['Endpoints', 'LuTarget', 'target'],
  ['EndpointSlice', 'LuSplit', 'split'],
  ['Ingress', 'LuGlobe', 'globe'],
  ['IngressClass', 'LuListTree', null],
  ['NetworkPolicy', 'LuBrickWall', 'brick-wall'],
  ['PersistentVolume', 'LuHardDrive', 'hard-drive'],
  ['PersistentVolumeClaim', 'LuHardDriveDownload', 'hard-drive-download'],
  ['StorageClass', 'LuArchive', 'archive'],
  ['ServiceAccount', 'LuUserCog', null],
  ['Role', 'LuIdCard', null],
  ['ClusterRole', 'LuBadgeCheck', 'badge-check'],
  ['RoleBinding', 'LuLink2', null],
  ['ClusterRoleBinding', 'LuMerge', null],
  ['CertificateSigningRequest', 'LuFileBadge', null],
  ['ReplicationController', 'LuRepeat', 'repeat'],
  ['Lease', 'LuHourglass', 'hourglass'],
  ['FlowSchema', 'LuWorkflow', 'workflow'],
  ['PriorityLevelConfiguration', 'LuListFilter', 'list-filter'],
  ['ComponentStatus', 'LuHeartPulse', 'heart-pulse'],
  ['CSIDriver', 'LuCircuitBoard', null],
  ['CSINode', 'LuMemoryStick', 'memory-stick'],
  ['VolumeAttachment', 'LuLink', 'link'],
  ['CSIStorageCapacity', 'LuChartPie', null],
  ['MutatingWebhookConfiguration', 'LuWebhook', 'webhook'],
  ['ValidatingWebhookConfiguration', 'LuListChecks', 'list-checks'],
  ['ValidatingAdmissionPolicy', 'LuScale', 'scale'],
  ['ValidatingAdmissionPolicyBinding', 'LuGitCompare', 'git-compare'],
];

const MOCK_GROUP_GLYPHS: ReadonlyArray<readonly [id: string, mock: string, kit: string]> = [
  ['workloads', 'LuLayers', 'layers'],
  ['config', 'LuSettings2', 'settings-2'],
  ['network', 'LuNetwork', 'network'],
  ['storage', 'LuDatabase', 'database'],
  ['access', 'LuShield', 'shield'],
  ['admission', 'LuShieldCheck', 'shield-check'],
];

describe("the glyphs of the mock (Q2b): each kind and each group wears the kit glyph the mock's one maps to", () => {
  it('covers every kind of the registry once, and every group', () => {
    expect(MOCK_KIND_GLYPHS.map(([kind]) => kind).sort()).toEqual(
      KINDS.map((kind) => kind.kind).sort(),
    );
    expect(MOCK_GROUP_GLYPHS.map(([id]) => id)).toEqual(SIDEBAR_GROUPS.map((group) => group.id));
  });

  it.each(MOCK_KIND_GLYPHS)(
    "%s: the mock's %s is the kit's %s, or the generic tile when the kit has none",
    (kindName, _mock, kit) => {
      const kind = KINDS.find((candidate) => candidate.kind === kindName);
      expect(kind, kindName).toBeDefined();
      if (kit === null) {
        expect(kind?.tile).toBe(GENERIC_TILE);
        return;
      }

      expect(isIconName(kit), `${kit} is in the kit`).toBe(true);
      expect(kind?.tile).toEqual({ icon: kit, tone: 'blue' });
    },
  );

  it("keeps the generic tile only for a mock glyph the kit's registry lacks", () => {
    for (const [kindName, mock, kit] of MOCK_KIND_GLYPHS) {
      if (kit === null) {
        expect(
          isIconName(
            mock
              .replace(/^Lu/, '')
              .replace(/([a-z])([A-Z0-9])/g, '$1-$2')
              .toLowerCase(),
          ),
          kindName,
        ).toBe(false);
      }
    }
  });

  it.each(MOCK_GROUP_GLYPHS)("the %s group: the mock's %s is the kit's %s", (id, _mock, kit) => {
    expect(isIconName(kit)).toBe(true);
    expect(SIDEBAR_GROUPS.find((group) => group.id === id)?.icon).toBe(kit);
    expect(sidebarNodes().find((node) => node.id === id)?.icon).toBe(kit);
  });

  it("puts the same glyphs in the sidebar skeleton: the kind's on its entry, the group's on its node", () => {
    const entries = sidebarNodes().flatMap((node) => [node, ...(node.children ?? [])]);
    for (const [kindName, , kit] of MOCK_KIND_GLYPHS) {
      const kind = KINDS.find((candidate) => candidate.kind === kindName);
      expect(entries.find((node) => node.id === kind?.page)?.icon, kindName).toBe(
        kit ?? GENERIC_TILE.icon,
      );
    }
  });

  it("wears a glyph of the kit that no kind wears, and says it in the skeleton as the page's tile does: the Overview is not a kind, so no tile of a kind says another kind", () => {
    expect(isIconName(OVERVIEW_TILE.icon)).toBe(true);
    expect(KINDS.map((kind) => kind.tile.icon)).not.toContain(OVERVIEW_TILE.icon);
    expect(SIDEBAR_GROUPS.map((group) => group.icon)).not.toContain(OVERVIEW_TILE.icon);
    expect(sidebarNodes().find((node) => node.id === OVERVIEW_PAGE)?.icon).toBe(OVERVIEW_TILE.icon);
  });
});

describe('the registry as a whole', () => {
  it('gives no two kinds the same page, type or kind', () => {
    for (const pick of [
      (kind: (typeof KINDS)[number]) => kind.page,
      (kind: (typeof KINDS)[number]) => kind.type,
      (kind: (typeof KINDS)[number]) => kind.kind,
    ]) {
      expect(new Set(KINDS.map(pick)).size).toBe(KINDS.length);
    }
  });

  it("gives no two kinds the same tile glyph, but the kinds that wait for a glyph of their own, which wear the generic tile: never a glyph that is another kind's", () => {
    const own = KINDS.filter((kind) => kind.tile !== GENERIC_TILE);
    expect(new Set(own.map((kind) => kind.tile.icon)).size).toBe(own.length);
    expect(KINDS.filter((kind) => kind.tile === GENERIC_TILE).map((kind) => kind.kind)).toEqual([
      'IngressClass',
      'CSIDriver',
      'CSIStorageCapacity',
      'ServiceAccount',
      'Role',
      'RoleBinding',
      'ClusterRoleBinding',
      'CertificateSigningRequest',
    ]);
    expect(isIconName(GENERIC_TILE.icon)).toBe(true);
    expect(GENERIC_TILE.tone).toBe('blue');
  });

  it('gives no kind the glyph of a group of the sidebar: a group and its entry would look alike', () => {
    const groupGlyphs = SIDEBAR_GROUPS.map((group) => group.icon);
    expect(groupGlyphs.every(isIconName)).toBe(true);
    for (const kind of KINDS) {
      expect(groupGlyphs, kind.kind).not.toContain(kind.tile.icon);
    }
  });

  it('gives no kind a glyph that reads as a state: a Failed Job beside a tick, or a Running one beside a loader, would say two things', () => {
    const STATE_LIKE = [
      'check',
      'play',
      'clock',
      'loader',
      'loader-circle',
      'circle-minus',
      'status-error',
      'status-info',
      'status-success',
      'status-warning',
    ];
    for (const kind of KINDS) {
      expect(STATE_LIKE, kind.kind).not.toContain(kind.tile.icon);
    }
  });
});

// The short names kubectl accepts for a kind (`kubectl get po`, `svc`, `deploy`) are the API server's: each resource's discovery entry says them (`shortNames`). The kind definitions hold them, because the sidebar
// needs them before any connection exists and the plugin's Go catalog has no static types to hold them. This is what holds the definitions to the server. The fixture is the discovery document of each group the
// plugin lists, as a real API server answered it, cut to what is read here. To make it again from a cluster:
//
//   for each of /api/v1 /apis/apps/v1 /apis/batch/v1 /apis/autoscaling/v2 /apis/policy/v1 /apis/networking.k8s.io/v1 /apis/discovery.k8s.io/v1 /apis/storage.k8s.io/v1 /apis/rbac.authorization.k8s.io/v1 /apis/scheduling.k8s.io/v1 /apis/node.k8s.io/v1:
//     kubectl --context <cluster> get --raw <path>   ->   groupVersions[<path>] = its `resources` without the subresources (names holding `/`), each as { name, kind, namespaced, shortNames } (`[]` when it has none)
//   server = `kubectl --context <cluster> version -o json`'s serverVersion.gitVersion; source = the sentence the fixture holds.
describe('the short names of the kinds', () => {
  type Resource = { readonly name: string; readonly kind: string; readonly namespaced: boolean; readonly shortNames: readonly string[] };
  const groupVersions: Readonly<Record<string, readonly Resource[]>> = discovery.groupVersions;

  /** The discovery path of a kind's group and version: the core group is `/api/<version>`, the others `/apis/<group>/<version>`. */
  const pathOf = ({ group, version }: { readonly group: string; readonly version: string }): string =>
    group === '' ? `/api/${version}` : `/apis/${group}/${version}`;

  const served = (kind: (typeof KINDS)[number]): Resource | undefined =>
    groupVersions[pathOf(kind.identity)]?.find((resource) => resource.name === kind.identity.resource);

  it("are read from a real server's discovery: the fixture holds every kind the plugin lists, under the version the plugin reads it at", () => {
    expect(discovery.server).toMatch(/^v1\./);
    for (const kind of KINDS) {
      const resource = served(kind);
      expect(resource, kind.type).toBeDefined();
      expect(resource?.kind, kind.type).toBe(kind.kind);
    }
  });

  it.each(KINDS.map((kind) => [kind.nouns.other, kind] as const))('are exactly what the server says for %s', (_name, kind) => {
    expect(kind.shortNames, kind.type).toEqual(served(kind)?.shortNames);
  });

  it('say something for the ones kubectl users type: po, deploy, svc, cm, ns', () => {
    const byPage = Object.fromEntries(KINDS.map((kind) => [kind.page, kind.shortNames]));

    expect(byPage).toMatchObject({ pods: ['po'], deployments: ['deploy'], services: ['svc'], configmaps: ['cm'], namespaces: ['ns'] });
  });

  // The SDK's rule for a resource type's short names (`^[a-z0-9]{1,16}$`, at most eight, none twice): the catalog reports the same words later, so the definitions keep inside it now.
  it("keep inside the SDK's rule for a short name: at most eight, each 1 to 16 lower-case letters or digits, none twice", () => {
    for (const kind of KINDS) {
      expect(kind.shortNames.length, kind.type).toBeLessThanOrEqual(8);
      for (const name of kind.shortNames) {
        expect(name, kind.type).toMatch(/^[a-z0-9]{1,16}$/);
      }
      expect(new Set(kind.shortNames).size, kind.type).toBe(kind.shortNames.length);
    }
  });
});

// The words the palette finds a kind's page by (the contract's sidebar `keywords`, C1e): the Kind and kubectl's short names, on the entry of each kind. The host reads at most eight, each one word of 1 to 32 characters, and leaves
// out one that is not valid with a problem for the plugin's author, so the plugin keeps inside that. (The describe above holds the short names themselves to a real server's discovery.)
describe("sidebarNodes: the keywords of the entries (the palette's aliases)", () => {
  const leavesOf = (nodes: readonly SidebarNodeV1[]): readonly SidebarNodeV1[] =>
    nodes.flatMap((node) => (node.children === undefined ? [node] : leavesOf(node.children)));
  const entries = leavesOf(sidebarNodes());

  it('has an entry for each of the 44 kinds, and each carries the Kind first and then its kubectl short names; the Overview is the one entry that is no kind', () => {
    expect(entries.filter((entry) => entry.id !== OVERVIEW_PAGE)).toHaveLength(KINDS.length);
    expect(entries.map((entry) => entry.id)).toContain(OVERVIEW_PAGE);
    for (const kind of KINDS) {
      const entry = entries.find((candidate) => candidate.id === kind.page);
      expect(entry?.keywords, kind.page).toEqual([kind.kind, ...kind.shortNames]);
    }
  });

  // A golden written out by hand, before the short names moved from a table in `palette/` into the definitions: the sidebar's keywords, and so the palette's aliases, are exactly what they were.
  it('is word for word what the sidebar said before the short names moved into the kind definitions', () => {
    const keywords = Object.fromEntries(entries.map((entry) => [entry.id, entry.keywords]));

    expect(keywords).toEqual({
      [OVERVIEW_PAGE]: ['cluster', 'summary', 'health'],
      nodes: ['Node', 'no'],
      namespaces: ['Namespace', 'ns'],
      pods: ['Pod', 'po'],
      deployments: ['Deployment', 'deploy'],
      statefulsets: ['StatefulSet', 'sts'],
      daemonsets: ['DaemonSet', 'ds'],
      replicasets: ['ReplicaSet', 'rs'],
      jobs: ['Job'],
      cronjobs: ['CronJob', 'cj'],
      configmaps: ['ConfigMap', 'cm'],
      secrets: ['Secret'],
      resourcequotas: ['ResourceQuota', 'quota'],
      limitranges: ['LimitRange', 'limits'],
      horizontalpodautoscalers: ['HorizontalPodAutoscaler', 'hpa'],
      poddisruptionbudgets: ['PodDisruptionBudget', 'pdb'],
      priorityclasses: ['PriorityClass', 'pc'],
      runtimeclasses: ['RuntimeClass'],
      services: ['Service', 'svc'],
      endpoints: ['Endpoints', 'ep'],
      endpointslices: ['EndpointSlice'],
      ingresses: ['Ingress', 'ing'],
      ingressclasses: ['IngressClass'],
      networkpolicies: ['NetworkPolicy', 'netpol'],
      persistentvolumes: ['PersistentVolume', 'pv'],
      persistentvolumeclaims: ['PersistentVolumeClaim', 'pvc'],
      storageclasses: ['StorageClass', 'sc'],
      serviceaccounts: ['ServiceAccount', 'sa'],
      roles: ['Role'],
      clusterroles: ['ClusterRole'],
      rolebindings: ['RoleBinding'],
      clusterrolebindings: ['ClusterRoleBinding'],
      certificatesigningrequests: ['CertificateSigningRequest', 'csr'],
      replicationcontrollers: ['ReplicationController', 'rc'],
      leases: ['Lease'],
      flowschemas: ['FlowSchema'],
      prioritylevelconfigurations: ['PriorityLevelConfiguration'],
      componentstatuses: ['ComponentStatus', 'cs'],
      volumeattachments: ['VolumeAttachment'],
      csidrivers: ['CSIDriver'],
      csinodes: ['CSINode'],
      csistoragecapacities: ['CSIStorageCapacity'],
      mutatingwebhookconfigurations: ['MutatingWebhookConfiguration'],
      validatingwebhookconfigurations: ['ValidatingWebhookConfiguration'],
      validatingadmissionpolicies: ['ValidatingAdmissionPolicy'],
      validatingadmissionpolicybindings: ['ValidatingAdmissionPolicyBinding'],
    });
  });

  it('says the words users type: po, deploy, svc, cm, ns, sts, ds, pvc', () => {
    const keywords = Object.fromEntries(entries.map((entry) => [entry.id, entry.keywords]));

    expect(keywords).toMatchObject({
      pods: ['Pod', 'po'],
      deployments: ['Deployment', 'deploy'],
      services: ['Service', 'svc'],
      configmaps: ['ConfigMap', 'cm'],
      namespaces: ['Namespace', 'ns'],
      statefulsets: ['StatefulSet', 'sts'],
      daemonsets: ['DaemonSet', 'ds'],
      persistentvolumeclaims: ['PersistentVolumeClaim', 'pvc'],
    });
  });

  it('keeps inside the contract: at most eight, each one word of 1 to 32 characters, none twice in any case (no kind has more than two, so none is chosen out of many)', () => {
    for (const entry of entries) {
      const words = entry.keywords ?? [];
      expect(words.length, entry.id).toBeGreaterThan(0);
      expect(words.length, entry.id).toBeLessThanOrEqual(8);
      for (const word of words) {
        expect(word, entry.id).toMatch(/^\S{1,32}$/);
      }
      expect(new Set(words.map((word) => word.toLowerCase())).size, entry.id).toBe(words.length);
    }
  });

  it('does not say `list`: as an alias it would be an exact name of every kind', () => {
    expect(entries.flatMap((entry) => entry.keywords ?? [])).not.toContain('list');
  });

  it('is on the entries of the kinds and never on a group (a group is not a page: the host does not read it)', () => {
    for (const node of sidebarNodes()) {
      if (node.children !== undefined) {
        expect(node).not.toHaveProperty('keywords');
      }
    }
  });

  it("is on the nodes the sidebar's hook answers, as on the skeleton: counts change nothing of it", () => {
    const counted = leavesOf(sidebarNodes(new Map(KINDS.map((kind, index) => [kind.page, index]))));

    expect(counted.map((entry) => [entry.id, entry.keywords])).toEqual(
      entries.map((entry) => [entry.id, entry.keywords]),
    );
  });
});

it('gives one object the key that the host gives its record, and none to a kind that no cluster says', () => {
  const one = { authority: 'uid-1', namespace: 'shop', name: 'web' };
  const key = resourceVisualKey(addressKey({ provider: 'kubernetes', authority: 'uid-1', type: 'k8s:apps/deployments', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'web' })!);
  expect(objectVisual({ group: 'apps', kind: 'Deployment' }, one)).toBe(key);
  expect(objectVisual({ group: 'example.com', kind: 'Widget' }, one)).toBeUndefined();
});

describe('the objects of a catalog', () => {
  const served = (type: string, displayName: string, namespaced = true) => ({ type, displayName, identityDimensions: namespaced ? [{ name: 'namespace', allowEmpty: false }] : [], queryDimensions: [], representations: [], capabilities: [{ operation: 'get' }] }) as unknown as ResourceType;
  const catalog = [
    served('k8s:monitoring.coreos.com/prometheusrules', 'PrometheusRule'),
    served('k8s:example.com/widgets', 'Widget'),
    served('k8s:example.com/widgetz', 'Widget'),
    served('k8s:example.com/fleets', 'Fleet', false),
  ];
  const { objectTarget, objectVisual } = objectsIn(catalog);
  const rule = { group: 'monitoring.coreos.com', kind: 'PrometheusRule', name: 'web', namespace: 'shop' };

  it('keys and links a built-in kind, and a hook of RBAC by its group', () => {
    expect(objectVisual({ group: 'apps', kind: 'Deployment' })).toBe('type:kubernetes/k8s:apps/deployments');
    expect(objectVisual({ group: 'rbac.authorization.k8s.io', kind: 'ClusterRole' })).toBe('type:kubernetes/k8s:rbac.authorization.k8s.io/clusterroles');
  });

  it("keys a custom kind by the catalog's type, and links it to the host's page of the object", () => {
    expect(objectVisual(rule)).toBe('type:kubernetes/k8s:monitoring.coreos.com/prometheusrules');
    expect(objectTarget(rule)).toEqual({ page: 'omniview.schema-object', params: { type: 'k8s:monitoring.coreos.com/prometheusrules', id: 'web', 'scope.namespace': '=shop' } });
    expect(objectTarget({ group: 'example.com', kind: 'Fleet', name: 'a', namespace: 'shop' })).toEqual({ page: 'omniview.schema-object', params: { type: 'k8s:example.com/fleets', id: 'a' } });
    expect(objectTarget({ ...rule, namespace: undefined })).toBeUndefined();
  });

  it('says nothing of a kind that two types serve', () => {
    expect(objectVisual({ group: 'example.com', kind: 'Widget' })).toBeUndefined();
    expect(objectTarget({ group: 'example.com', kind: 'Widget', name: 'a', namespace: 'shop' })).toBeUndefined();
  });

  it('describes a kind that the cluster does not serve by its group and the plural that kubectl guesses, with no link', () => {
    expect(objectVisual({ group: 'monitoring.coreos.com', kind: 'Prometheus' })).toBe('like:kubernetes/k8s:monitoring.coreos.com/prometheuses?{"kind":"Prometheus"}');
    expect(objectsIn().objectVisual({ group: 'monitoring.coreos.com', kind: 'ServiceMonitor' })).toBe('like:kubernetes/k8s:monitoring.coreos.com/servicemonitors?{"kind":"ServiceMonitor"}');
    expect(objectTarget({ group: 'monitoring.coreos.com', kind: 'Prometheus', name: 'a', namespace: 'shop' })).toBeUndefined();
  });
});
