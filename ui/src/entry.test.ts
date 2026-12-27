import { readFileSync } from 'node:fs';
import path from 'node:path';

import { isIconName } from '@omniviewdev/kit';
import type { ShellTreeNode, PageV1, PanelSessionV1, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import * as entry from './entry';
import discovery from './palette/fixtures/discovery.json';
import { useSidebarFacts } from './sidebar/useSidebarFacts';
import { useSidebarNodes } from './sidebar/useSidebarNodes';

// What the host checks before it builds anything from the bundle (`admit.ts` in omniviewdev/omniview): the export is `contributionV1`, `home` names a
// page, and a sidebar entry that opens no page is refused (no stub ships). The host's own admission runs on the real bundle in the end-to-end check;
// these are the same facts, on the source.
const leaves = (nodes: readonly SidebarNodeV1[]): readonly SidebarNodeV1[] => nodes.flatMap((node) => (node.children === undefined ? [node] : leaves(node.children)));

/** The list pages, in the order of the mock's sidebar (K61.2): the top level, then each group's kinds. */
const LISTS = [
  'nodes', 'namespaces',
  'pods', 'deployments', 'statefulsets', 'daemonsets', 'replicasets', 'replicationcontrollers', 'jobs', 'cronjobs',
  'configmaps', 'secrets', 'resourcequotas', 'limitranges', 'horizontalpodautoscalers', 'poddisruptionbudgets', 'priorityclasses', 'runtimeclasses', 'leases', 'flowschemas', 'prioritylevelconfigurations', 'componentstatuses',
  'services', 'endpoints', 'endpointslices', 'ingresses', 'ingressclasses', 'networkpolicies',
  'persistentvolumes', 'persistentvolumeclaims', 'storageclasses', 'volumeattachments', 'csidrivers', 'csinodes', 'csistoragecapacities',
  'serviceaccounts', 'roles', 'clusterroles', 'rolebindings', 'clusterrolebindings', 'certificatesigningrequests',
  'mutatingwebhookconfigurations', 'validatingwebhookconfigurations', 'validatingadmissionpolicies', 'validatingadmissionpolicybindings',
];

/** Well-known detail routes and their public page IDs. */
const DETAILS = ['node', 'namespace', 'deployment', 'statefulset', 'daemonset', 'replicaset', 'job', 'cronjob', 'configmap', 'secret', 'service', 'persistentvolume', 'persistentvolumeclaim', 'storageclass', 'priorityclass', 'runtimeclass', 'serviceaccount', 'role', 'clusterrole', 'replicationcontroller', 'lease', 'flowschema', 'prioritylevelconfiguration', 'componentstatus', 'volumeattachment', 'csidriver', 'csinode', 'csistoragecapacity', 'mutatingwebhookconfiguration', 'validatingwebhookconfiguration', 'validatingadmissionpolicy', 'validatingadmissionpolicybinding'];

describe('the contribution', () => {
  const { contributionV1 } = entry;

  it('maps only approved native types to the sync span enum declared in the shipped manifest', () => {
    const kinds = entry.resourceTelemetryKinds;
    expect(kinds).toEqual({
      'k8s:/pods': 'pod',
      'k8s:/services': 'service',
      'k8s:/namespaces': 'namespace',
      'k8s:/nodes': 'node',
      'k8s:apps/deployments': 'deployment',
      'k8s:apps/statefulsets': 'statefulset',
      'k8s:apps/daemonsets': 'daemonset',
      'k8s:apps/replicasets': 'replicaset',
      'k8s:batch/jobs': 'job',
      'k8s:batch/cronjobs': 'cronjob',
    });
    const manifest = parse(readFileSync(path.join(import.meta.dirname, '../../plugin.yaml'), 'utf8'));
    expect(manifest.telemetry.ui.spans).toContainEqual({
      name: 'source_view.sync',
      attributes: [{ key: 'plugin.resource.kind', type: 'enum', values: [...Object.values(kinds), 'other'] }],
    });
  });

  it('names the plugin the frame shows, with the rail track and the accent of the design', () => {
    expect(contributionV1.plugin).toEqual({ name: 'Kubernetes', accent: 'blue' });
    expect(contributionV1.rail).toBe(true);
  });

  // The host refuses a bundle whose dimension it cannot draw, and a bundle that is refused is not drawn at all: a word that grows past a limit takes the plugin with it (SC1: the words are the face's text and the picker's title, field and empty
  // state, which have a fixed room). At most two dimensions; the name 64 characters, `label`, `search` and `empty` 40, `all` 24 (it is the face's text) and `other` 20.
  it('declares dimensions the host admits: at most two, each with a glyph the kit has and words within the limits of the host', () => {
    const limits = { dimension: 64, label: 40, all: 24, other: 20, search: 40, empty: 40 } as const;

    expect(contributionV1.scopes.length).toBeGreaterThan(0);
    expect(contributionV1.scopes.length).toBeLessThanOrEqual(2);
    for (const { dimension, label, icon, words } of contributionV1.scopes) {
      expect(isIconName(icon)).toBe(true);
      expect(dimension.length).toBeGreaterThan(0);
      expect(dimension.length).toBeLessThanOrEqual(limits.dimension);
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(limits.label);
      for (const word of ['all', 'other', 'search', 'empty'] as const) {
        expect(words[word].length, word).toBeGreaterThan(0);
        expect(words[word].length, word).toBeLessThanOrEqual(limits[word]);
      }
    }
  });

  it('opens the Overview page, and every entry of its sidebar opens a page of the contribution: the Overview first, then the kinds', () => {
    expect(contributionV1.home).toBe('overview');
    expect(leaves(contributionV1.sidebar.nodes).map((leaf) => leaf.id)).toEqual(['overview', ...LISTS]);
    for (const leaf of leaves(contributionV1.sidebar.nodes)) {
      expect(contributionV1.pages).toHaveProperty(leaf.id);
    }
  });

  it('has the mock\'s top level (Overview, Nodes and Namespaces), then the groups Workloads, Config, Network, Storage, Access control and Admission, in the mock\'s order (K61.2)', () => {
    expect(contributionV1.sidebar.nodes.map((node) => [node.id, node.label, node.children === undefined ? 'entry' : 'group'])).toEqual([
      ['overview', 'Overview', 'entry'],
      ['nodes', 'Nodes', 'entry'],
      ['namespaces', 'Namespaces', 'entry'],
      ['workloads', 'Workloads', 'group'],
      ['config', 'Config', 'group'],
      ['network', 'Network', 'group'],
      ['storage', 'Storage', 'group'],
      ['access', 'Access control', 'group'],
      ['admission', 'Admission', 'group'],
    ]);
  });

  it('has, in each group, its entries in the mock\'s order, each with the glyph of its kind (the mock\'s, or the generic tile where the kit has none) and its count slot held (`count: null`: the counts arrive from the sidebar\'s hook)', () => {
    const [overview, nodes, namespaces, workloads, config, network, storage, access, admission] = contributionV1.sidebar.nodes;
    expect([overview, nodes, namespaces].map((node) => [node?.id, node?.icon])).toEqual([['overview', 'layout-template'], ['nodes', 'server'], ['namespaces', 'folder-tree']]);
    expect(workloads?.icon).toBe('layers');
    expect(workloads?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])).toEqual([
      ['pods', 'Pods', 'box'],
      ['deployments', 'Deployments', 'rocket'],
      ['statefulsets', 'StatefulSets', 'list-ordered'],
      ['daemonsets', 'DaemonSets', 'server-cog'],
      ['replicasets', 'ReplicaSets', 'copy'],
      ['replicationcontrollers', 'ReplicationControllers', 'repeat'],
      ['jobs', 'Jobs', 'clipboard-check'],
      ['cronjobs', 'CronJobs', 'calendar-clock'],
    ]);
    // Each group wears the glyph the mock gives it; each kind whose mock glyph the kit has none for wears the generic tile.
    expect([config, network, storage, access].map((group) => group?.icon)).toEqual(['settings-2', 'network', 'database', 'shield']);
    expect(config?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])).toEqual([
      ['configmaps', 'ConfigMaps', 'file-cog'],
      ['secrets', 'Secrets', 'key-round'],
      ['resourcequotas', 'ResourceQuotas', 'gauge'],
      ['limitranges', 'LimitRanges', 'ruler'],
      ['horizontalpodautoscalers', 'HorizontalPodAutoscalers', 'scaling'],
      ['poddisruptionbudgets', 'PodDisruptionBudgets', 'umbrella'],
      ['priorityclasses', 'PriorityClasses', 'arrow-up-wide-narrow'],
      ['runtimeclasses', 'RuntimeClasses', 'cpu'],
      ['leases', 'Leases', 'hourglass'],
      ['flowschemas', 'FlowSchemas', 'workflow'],
      ['prioritylevelconfigurations', 'PriorityLevelConfigurations', 'list-filter'],
      ['componentstatuses', 'ComponentStatuses', 'heart-pulse'],
    ]);
    expect(network?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])).toEqual([
      ['services', 'Services', 'waypoints'],
      ['endpoints', 'Endpoints', 'target'],
      ['endpointslices', 'EndpointSlices', 'split'],
      ['ingresses', 'Ingresses', 'globe'],
      ['ingressclasses', 'IngressClasses', 'box'],
      ['networkpolicies', 'NetworkPolicies', 'brick-wall'],
    ]);
    expect(storage?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])).toEqual([
      ['persistentvolumes', 'PersistentVolumes', 'hard-drive'],
      ['persistentvolumeclaims', 'PersistentVolumeClaims', 'hard-drive-download'],
      ['storageclasses', 'StorageClasses', 'archive'],
      ['volumeattachments', 'VolumeAttachments', 'link'],
      ['csidrivers', 'CSIDrivers', 'box'],
      ['csinodes', 'CSINodes', 'memory-stick'],
      ['csistoragecapacities', 'CSIStorageCapacities', 'box'],
    ]);
    expect(access?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])).toEqual([
      ['serviceaccounts', 'ServiceAccounts', 'box'],
      ['roles', 'Roles', 'box'],
      ['clusterroles', 'ClusterRoles', 'badge-check'],
      ['rolebindings', 'RoleBindings', 'box'],
      ['clusterrolebindings', 'ClusterRoleBindings', 'box'],
      ['certificatesigningrequests', 'CertificateSigningRequests', 'box'],
    ]);
    expect([admission?.icon, admission?.children?.map((leaf) => [leaf.id, leaf.label, leaf.icon])]).toEqual(['shield-check', [
      ['mutatingwebhookconfigurations', 'MutatingWebhookConfigurations', 'webhook'],
      ['validatingwebhookconfigurations', 'ValidatingWebhookConfigurations', 'list-checks'],
      ['validatingadmissionpolicies', 'ValidatingAdmissionPolicies', 'scale'],
      ['validatingadmissionpolicybindings', 'ValidatingAdmissionPolicyBindings', 'git-compare'],
    ]]);
    // The slot is declared on every entry of a kind from the first frame, so that a count that arrives moves no label; a host that predates the slot refuses a `null` count by name, so the bundle is never drawn wrong there. A group has no count.
    // The Overview is a page of the connection and not a kind: it has no count to arrive, so it declares no slot.
    for (const leaf of leaves(contributionV1.sidebar.nodes)) {
      if (leaf.id === 'overview') {
        expect(leaf).not.toHaveProperty('count');
      } else {
        expect(leaf.count, leaf.id).toBeNull();
      }
    }
    for (const node of contributionV1.sidebar.nodes) {
      if (node.children !== undefined) {
        expect(node).not.toHaveProperty('count');
      }
    }
  });

  it('has the Overview page, the list page of each kind, the page of one Pod and the page of one object of each kind that has one: none of the last has a sidebar entry, because it needs an object, so the list\'s links reach it', () => {
    expect(contributionV1.pages.overview.kind).toBe('overview');
    for (const id of LISTS) {
      expect(contributionV1.pages[id as keyof typeof contributionV1.pages].kind, id).toBe('filter-list');
    }
    for (const id of [...DETAILS, 'pod']) {
      expect(contributionV1.pages[id as keyof typeof contributionV1.pages].kind, id).toBe('detail');
      expect(leaves(contributionV1.sidebar.nodes).map((leaf) => leaf.id)).not.toContain(id);
    }
  });

  it('binds lists and details to the same native types so either page provides palette context', () => {
    const pages: Readonly<Record<string, PageV1>> = contributionV1.pages;
    for (const id of LISTS) {
      expect(pages[id], id).toHaveProperty('resourceType', expect.stringMatching(/^type:kubernetes\/k8s:/));
    }
    for (const [id, page] of Object.entries(pages)) {
      if (page.kind === 'detail') {
        expect(page.definition.tile.type, id).toBeTypeOf('string');
        expect(pages[page.definition.list.page], id).toHaveProperty('resourceType', page.definition.tile.type);
      }
    }
  });

  it('prefers workload hits over supporting configuration without promoting unrelated kinds', () => {
    const { resourcePriorities } = contributionV1.palette;
    const pages: Readonly<Record<string, PageV1>> = contributionV1.pages;
    for (const [page, type, tier] of [
      ['pods', 'k8s:/pods', 'high'],
      ['deployments', 'k8s:apps/deployments', 'high'],
      ['configmaps', 'k8s:/configmaps', 'low'],
      ['services', 'k8s:/services', undefined],
    ] as const) {
      const key = typeVisualKey('kubernetes', type);
      expect(pages[page], page).toHaveProperty('resourceType', key);
      expect(resourcePriorities[key], page).toBe(tier);
    }
  });

  // What the host's admission asks of a landing (`admit.ts` in omniviewdev/omniview): it names a custom page of scope `plugin`, a page that is read in no connection. Such a page has no sidebar entry (the window draws no
  // sidebar for it), and the page a chosen connection opens is `home`, which stays the Overview.
  it('declares its landing, the plugin\'s home page, and the page of all the connections and the settings of one beside it: all are custom pages read in no connection, with no sidebar entry, and a chosen connection still opens the Overview', () => {
    const { landing, home, pages } = contributionV1;

    expect(landing).toBe('landing');
    expect(pages.landing).toMatchObject({ kind: 'custom', scope: 'plugin', title: 'Kubernetes', icon: 'ship' });
    expect(pages.connections).toMatchObject({ kind: 'custom', scope: 'plugin', title: 'Connections', icon: 'server', layout: 'pane' });
    expect(pages['connection-settings']).toMatchObject({ kind: 'custom', scope: 'plugin', title: 'Connection settings', icon: 'sliders-horizontal', subject: 'id' });
    for (const page of [pages.landing, pages.connections, pages['connection-settings']]) {
      expect(isIconName(page.icon)).toBe(true);
      expect(typeof page.Body).toBe('function');
    }
    const entries = leaves(contributionV1.sidebar.nodes).map((leaf) => leaf.id);
    expect(entries).not.toContain('landing');
    expect(entries).not.toContain('connections');
    expect(entries).not.toContain('connection-settings');
    expect(home).toBe('overview');
  });

  it('gives each page that has an entry the words of its entry: the heading of a list is the plural the sidebar entry says, and the Overview\'s title is its entry\'s label', () => {
    const words = leaves(contributionV1.sidebar.nodes).map((leaf) => {
      const page = contributionV1.pages[leaf.id as keyof typeof contributionV1.pages];
      return [leaf.label, page.kind === 'filter-list' || page.kind === 'overview' ? page.definition.title : undefined];
    });
    expect(words.every(([label, title]) => label === title)).toBe(true);
  });

  // The host asks this map for the page of a link from a page of all clusters, and reads that page in the cluster of the link.
  it('opens the review of an upgrade in the cluster that a link names', () => {
    const { palette: { resourceTarget }, pages } = contributionV1;
    const scope = Object.entries({ namespace: 'shop', source: 'repo:lab', chart: 'web', version: '1.1.0' }).map(([dimension, value]) => ({ dimension, value }));
    const target = resourceTarget({ provider: 'kubernetes', type: 'helm:upgrade-review', id: 'checkout', scope });
    expect(target).toEqual({ page: 'helm-upgrade', params: { namespace: 'shop', name: 'checkout', source: 'repo:lab', chart: 'web', version: '1.1.0' } });
    expect(pages['helm-upgrade']).toMatchObject({ kind: 'custom', scope: 'connection' });
  });

  // The host refuses an id that a tree has twice, and an entry without a page.
  it('has a tree of Helm under the tree of the resources, whose entries open pages of the contribution and have ids of their own', () => {
    const [pane, ...others] = contributionV1.sidebar.panes;
    expect(others.map(({ id }) => id)).toEqual(['kustomize']);
    expect(pane).toMatchObject({ id: 'helm', title: 'Helm' });
    expect(pane.nodes.map(({ label }) => label)).toEqual(['This cluster', 'Across clusters', 'Charts']);
    expect(leaves(pane.nodes).map(({ label }) => label)).toEqual(['Releases', 'All releases', 'Chart versions', 'Updates', 'Catalog', 'Sources']);
    const ids = (nodes: readonly SidebarNodeV1[]): readonly string[] => nodes.flatMap((node) => [node.id, ...ids(node.children ?? [])]);
    const all = ids(pane.nodes);
    expect(new Set(all).size).toBe(all.length);
    for (const leaf of leaves(pane.nodes)) expect(contributionV1.pages).toHaveProperty(leaf.page ?? leaf.id);
  });

  // The host admits a detail page only when it names the type it shows, and keeps the page ids that begin `omniview.` for the pages it serves itself. The types are the catalog's: one per resource of the
  // server's discovery (`k8s:<group>/<resource>`).
  it('names on every detail page the type it shows, one the catalog serves, and takes no page id of the host', () => {
    const served = new Set(Object.entries(discovery.groupVersions).flatMap(([groupVersion, resources]) => {
      const group = groupVersion.startsWith('/apis/') ? groupVersion.split('/')[2] : '';
      return resources.map((resource) => typeVisualKey('kubernetes', `k8s:${group}/${resource.name}`));
    }));
    const pages: Readonly<Record<string, PageV1>> = contributionV1.pages;
    const details = Object.entries(pages).flatMap(([id, page]) => (page.kind === 'detail' ? [[id, page] as const] : []));

    expect(details.map(([id]) => id)).toEqual(expect.arrayContaining([...DETAILS, 'pod']));
    for (const [id, page] of details) {
      expect(served, id).toContain(page.resourceType);
      // The type of the list the page is read from: a served type, but another kind's, would be refused here.
      expect(pages[page.definition.list?.page ?? ''], id).toHaveProperty('resourceType', page.resourceType);
    }
    expect(Object.keys(pages).filter((id) => id.startsWith('omniview.'))).toEqual([]);
  });

  // What the host's admission refuses a detail page for (`admit.ts` in omniviewdev/omniview): it is never `home`, and the list it names is a list page of the contribution.
  it('has detail pages the host admits: none is the home page, and the list each is read from is one of the contribution\'s list pages', () => {
    expect(DETAILS.every((id) => id !== contributionV1.home)).toBe(true);
    for (const id of [...DETAILS, 'pod']) {
      const page = contributionV1.pages[id as keyof typeof contributionV1.pages];
      if (page.kind !== 'detail') {
        throw new Error(`${id} is not a detail page`);
      }

      const list = page.definition.list;
      expect(list, id).toBeDefined();
      expect(contributionV1.pages[(list?.page ?? '') as keyof typeof contributionV1.pages]?.kind, id).toBe('filter-list');
      expect(page.definition.tabs.length, id).toBeGreaterThan(0);
      expect(page.definition.identity.name, id).toBe('name');
    }
  });

  it('keeps Overview first and adds Permissions between Containers and Editor on Pod and native template workload pages', () => {
    const withTab = Object.entries(contributionV1.pages).flatMap(([id, page]) => (page.kind === 'detail' && page.definition.tabs.some((tab) => tab.id === 'containers') ? [id] : []));
    expect(withTab.sort()).toEqual(['cronjob', 'daemonset', 'deployment', 'job', 'pod', 'replicaset', 'statefulset']);
    for (const id of withTab) {
      const page = contributionV1.pages[id as keyof typeof contributionV1.pages];
      expect(page.kind === 'detail' ? page.definition.tabs.map((tab) => tab.id) : [], id).toEqual(['overview', 'containers', 'permissions', 'events', 'editor']);
    }
  });

  it('does not add workload permissions to unrelated detail pages or change the Role defaults', () => {
    const withTab = Object.entries(contributionV1.pages).flatMap(([id, page]) => (
      page.kind === 'detail' && page.definition.tabs.some(tab => tab.id === 'permissions') ? [id] : []
    ));
    expect(withTab.sort()).toEqual(['clusterrole', 'cronjob', 'daemonset', 'deployment', 'job', 'pod', 'replicaset', 'role', 'serviceaccount', 'statefulset']);
    for (const id of ['clusterrole', 'role'] as const) {
      const page = contributionV1.pages[id];
      expect(page.kind === 'detail' ? page.definition.tabs[0]?.id : undefined, id).toBe('permissions');
    }
  });

  // What the host's admission asks of an overview page (`admit.ts` in omniviewdev/omniview): it needs no object, so it may be `home` and an entry of the sidebar, where a detail page may be neither; it has a title, a
  // tile with a glyph, tabs that each have an id and a label (an id once), and a data hook. The host's own admission runs on the real bundle in the end-to-end check; these are the same facts, on the source.
  it('has an overview page the host admits: it is the home page and the first entry of the sidebar, which no detail page may be, and its definition and hook are what the host reads', () => {
    const { overview } = contributionV1.pages;
    const first = leaves(contributionV1.sidebar.nodes)[0];

    expect(overview.kind).toBe('overview');
    expect(contributionV1.pages[contributionV1.home as keyof typeof contributionV1.pages].kind).toBe('overview');
    expect(first?.id).toBe('overview');
    expect(contributionV1.pages[(first?.id ?? '') as keyof typeof contributionV1.pages].kind).toBe('overview');
    expect(overview.definition.title.trim()).not.toBe('');
    expect(isIconName(overview.definition.tile.icon)).toBe(true);
    expect(overview.definition.tabs.length).toBeGreaterThan(0);
    expect(new Set(overview.definition.tabs.map((tab) => tab.id)).size).toBe(overview.definition.tabs.length);
    for (const tab of overview.definition.tabs) {
      expect(tab.id).not.toBe('');
      expect(tab.label).not.toBe('');
    }
    expect(typeof overview.usePage).toBe('function');
  });

  it('says the Pod page as it was: the Pod, read from the Pods list, named by its namespace and its name', () => {
    const { pod } = contributionV1.pages;
    expect(pod.definition.list).toEqual({ page: 'pods', label: 'Pods' });
    expect(pod.definition.identity).toEqual({ name: 'name', facets: ['namespace'] });
    expect(pod.definition.kind).toBe('Pod');
  });

  it('says each generic page by its kind: the Kind, the list it is read from, and the parameters that name an object (a kind that lives in no namespace is named by its name alone)', () => {
    const pageOf = (id: string) => {
      const page = contributionV1.pages[id as keyof typeof contributionV1.pages];
      return page.kind === 'detail' ? page.definition : undefined;
    };
    expect(DETAILS.map((id) => [id, pageOf(id)?.kind, pageOf(id)?.list?.page, pageOf(id)?.identity.facets])).toEqual([
      ['node', 'Node', 'nodes', undefined],
      ['namespace', 'Namespace', 'namespaces', undefined],
      ['deployment', 'Deployment', 'deployments', ['namespace']],
      ['statefulset', 'StatefulSet', 'statefulsets', ['namespace']],
      ['daemonset', 'DaemonSet', 'daemonsets', ['namespace']],
      ['replicaset', 'ReplicaSet', 'replicasets', ['namespace']],
      ['job', 'Job', 'jobs', ['namespace']],
      ['cronjob', 'CronJob', 'cronjobs', ['namespace']],
      ['configmap', 'ConfigMap', 'configmaps', ['namespace']],
      ['secret', 'Secret', 'secrets', ['namespace']],
      ['service', 'Service', 'services', ['namespace']],
      ['persistentvolume', 'PersistentVolume', 'persistentvolumes', undefined],
      ['persistentvolumeclaim', 'PersistentVolumeClaim', 'persistentvolumeclaims', ['namespace']],
      ['storageclass', 'StorageClass', 'storageclasses', undefined],
      ['priorityclass', 'PriorityClass', 'priorityclasses', undefined],
      ['runtimeclass', 'RuntimeClass', 'runtimeclasses', undefined],
      ['serviceaccount', 'ServiceAccount', 'serviceaccounts', ['namespace']],
      ['role', 'Role', 'roles', ['namespace']],
      ['clusterrole', 'ClusterRole', 'clusterroles', undefined],
      ['replicationcontroller', 'ReplicationController', 'replicationcontrollers', ['namespace']],
      ['lease', 'Lease', 'leases', ['namespace']],
      ['flowschema', 'FlowSchema', 'flowschemas', undefined],
      ['prioritylevelconfiguration', 'PriorityLevelConfiguration', 'prioritylevelconfigurations', undefined],
      ['componentstatus', 'ComponentStatus', 'componentstatuses', undefined],
      ['volumeattachment', 'VolumeAttachment', 'volumeattachments', undefined],
      ['csidriver', 'CSIDriver', 'csidrivers', undefined],
      ['csinode', 'CSINode', 'csinodes', undefined],
      ['csistoragecapacity', 'CSIStorageCapacity', 'csistoragecapacities', ['namespace']],
      ['mutatingwebhookconfiguration', 'MutatingWebhookConfiguration', 'mutatingwebhookconfigurations', undefined],
      ['validatingwebhookconfiguration', 'ValidatingWebhookConfiguration', 'validatingwebhookconfigurations', undefined],
      ['validatingadmissionpolicy', 'ValidatingAdmissionPolicy', 'validatingadmissionpolicies', undefined],
      ['validatingadmissionpolicybinding', 'ValidatingAdmissionPolicyBinding', 'validatingadmissionpolicybindings', undefined],
    ]);
  });

  it('has a static skeleton that draws before any data is read, and the hook that fills its counts in once a connection is known; on the pages read in no connection the sidebar has the words of its own (the navigator is another list than the resources of a connection)', () => {
    expect(contributionV1.sidebar.label).toBe('Kubernetes resources');
    expect(contributionV1.sidebar.title).toBe('Resources');
    expect(contributionV1.sidebar.pluginScope).toEqual({ title: 'Connections', label: 'Kubernetes connections' });
    expect(contributionV1.sidebar.useNodes).toBe(useSidebarNodes);
    // The facts of the extension point of the sidebar's Extensions group (`kubernetes/sidebar-tools`): what the connection serves, so that a contributor's entry can be listed only for a cluster that has what it needs.
    expect(contributionV1.sidebar.useOutletContext).toBe(useSidebarFacts);
  });

  // Sidebar keywords feed the host's Go to rows. Type priorities rank the host's resource results without adding a provider.
  it('registers no palette provider: its kinds are found through the keywords of its sidebar entries', () => {
    expect(contributionV1.palette.providers).toBeUndefined();
    expect(leaves(contributionV1.sidebar.nodes).every((leaf) => (leaf.keywords?.length ?? 0) > 0)).toBe(true);
  });

  // The card of a Logs session this plugin opened (`panel.sessions.logs.card`): the host draws the session, and the plugin says where the resource is. One card serves the session of a Pod and the session of a workload.
  it('says on the card of the Logs session it opened where the resource is, and its Kind when the resource is a workload', () => {
    const session = (page: string): PanelSessionV1 => ({ id: 's-1', tool: 'logs', title: 'cart-api', scope: 'kind-a', state: 'running', since: 0, cause: '', route: { page, connection: 'kind-a', params: { namespace: 'checkout', name: 'cart-api' } } });
    const { card } = contributionV1.panel.sessions.logs;
    expect(card(session('pod'))?.facts).toEqual([['Connection', 'kind-a'], ['Namespace', 'checkout']]);
    expect(card(session('deployment'))?.facts).toEqual([['Connection', 'kind-a'], ['Namespace', 'checkout'], ['Kind', 'Deployment']]);
  });

  // A host that predates the keywords (C1e) admits the bundle and ignores the member: its admission has never refused a member it does not know. What it reads of a node is a node of the shell's tree, so the nodes
  // are that, whole, with the keywords left in: the type says it (a `ShellTreeNode` takes no excess check from a value that is not a literal), and the skeleton is the same without them.
  it('loads on a host without keyword support: a node is what an older host reads, and without its keywords it is the same skeleton', () => {
    const older: readonly ShellTreeNode[] = contributionV1.sidebar.nodes;
    const strip = (nodes: readonly SidebarNodeV1[]): unknown => nodes.map(({ keywords: _keywords, children, ...node }) => (children === undefined ? node : { ...node, children: strip(children) }));

    expect(older.length).toBe(contributionV1.sidebar.nodes.length);
    expect(JSON.stringify(strip(contributionV1.sidebar.nodes))).not.toContain('keywords');
    expect(leaves(strip(contributionV1.sidebar.nodes) as readonly SidebarNodeV1[]).map((leaf) => leaf.id)).toEqual(leaves(contributionV1.sidebar.nodes).map((leaf) => leaf.id));
  });
});
