import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_NAMESPACES, type NamespaceScope } from '../sidebar/scope';

import type { KindDefinition, KindRow } from './definition';
import { deploymentDefinition } from './deployments/definition';
import { listDefinition, listPage } from './list';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import type { PodRow } from './pods/row';
import { replicaSetDefinition } from './replicasets/definition';
import { serviceDefinition } from './services/definition';
import { hostRecord } from './testing';
import * as kindRows from './useKindRows';

import { KINDS, detailTarget } from './index';

const podsPage = listPage(podDefinition, detailTarget);
const usePodsPage = podsPage.usePage;
type PodsView = kindRows.KindReadView<PodRow>;

// The data layer is its own seam, tested in ./useKindRows.test.tsx: here the hook (`useKindRows`, called `usePods` below) answers a view, and the runtime answers the list of connections. What is under
// test is what the page hands the host: which connection it reads, what it puts in the frame, what the page lists and in what state, and the one
// connection it starts.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, useConnections: vi.fn(), useConnectionMetadata: vi.fn() };
});
vi.mock('./useKindRows', async (importActual) => {
  const actual = await importActual<typeof kindRows>();
  return { ...actual, useKindRows: vi.fn() };
});

const connections = vi.mocked(runtime.useConnections);
const usePods = vi.mocked(kindRows.useKindRows);
const connect = vi.fn(async () => undefined);

function view(over: Partial<PodsView> = {}): PodsView {
  const denied = over.state?.kind === 'denied' || over.failure?.kind === 'denied';
  const received = denied ? 'none' : over.complete !== false ? 'snapshot' : 'page';
  return {
    filtering: {
      contextKey: 'kind-a:pods',
      access: denied ? 'denied' : 'readable',
      received,
      enumeration: received === 'snapshot' ? 'exhausted' : 'unknown',
    },
    state: { kind: 'loaded' },
    failure: undefined,
    rows: [],
    loaded: 0,
    complete: true,
    count: { kind: 'exact', value: '0' },
    live: true,
    refreshing: false,
    namespaced: true,
    read: ALL_NAMESPACES,
    connect,
    retry: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...over,
  };
}

/** A connection as the host lists it: the exact context name for its name, the kubeconfig it came from, and an id (the name unless the plugin derived one). */
const record = (name: string, id: string = name, kubeconfig = '~/.kube/config') => ({
  id,
  name,
  labels: { 'kubeconfig.path': kubeconfig },
  data: { context: name },
});

const know = (...names: readonly string[]) => {
  connections.mockReturnValue({
    connections: { data: names.map((name) => record(name)), isPending: false },
  } as never);
};

/** The id the plugin derives for a connection: the context's name and ten hex digits, so that no id is a name. */
const idOf = (name: string) => `${name}-54c660ecd1`;

/** The connections of a plugin whose ids are derived: the page must say their names, and read them by their ids. */
const knowDerived = (...names: readonly string[]) => {
  connections.mockReturnValue({
    connections: { data: names.map((name) => record(name, idOf(name))), isPending: false },
  } as never);
};

/** What the host tells the page: the plugin it is installed under, and the route (the connection the hash names, if it names one). */
const context = (connection: string | undefined = undefined, plugin = 'kubernetes'): ContextV1 => ({
  plugin,
  route: { page: 'pods', connection, params: {} },
});

/** The page as the host runs it: one render of the hook, and the way to render it again for another route. */
const mount = (connection: string | undefined = undefined, plugin = 'kubernetes') =>
  renderHook((props: ContextV1) => usePodsPage(props), {
    initialProps: context(connection, plugin),
  });

beforeEach(() => {
  usePods.mockReturnValue(view());
  // What the connection serves is not known unless a test says so.
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
    supported: false,
    transportAvailable: false,
    isLoading: false,
    error: undefined,
    snapshot: undefined,
    refresh: vi.fn(),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('usePodsPage: which connection it reads', () => {
  it('reads the connection the route names, when the plugin knows it', () => {
    know('kind-a', 'kind-b');
    mount('kind-b');
    expect(usePods).toHaveBeenCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'kind-b',
    }));
  });

  it('reads the only connection when the route names none, and no connection for one the plugin does not know', () => {
    know('kind-a');
    mount();
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({ connectionID: 'kind-a' }));
    cleanup();
    mount('kind-gone');
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, {
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: undefined,
    });
  });

  it('reads the plugin it is installed under: the id the host tells it', () => {
    know('kind-a');
    mount('kind-a', 'kubernetes-qa');
    expect(connections).toHaveBeenCalledWith({ plugin: 'kubernetes-qa' });
    expect(usePods).toHaveBeenCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes-qa',
      connectionID: 'kind-a',
    }));
  });

  it('reads nothing while there is no connection to read, and says it is loading while the list of connections is on its way', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    const { result } = mount();
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, {
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: undefined,
    });
    expect(result.current.source.state).toEqual({ kind: 'loading' });
    expect(result.current.source.rows).toEqual([]);
  });

  it('says "No connections", with nothing to retry, when the plugin has none (or is not installed)', () => {
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    const { result } = mount();
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, {
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: undefined,
    });
    expect(result.current.source.state).toEqual({ kind: 'failed', message: 'No connections' });
    expect(result.current.source.complete).toBe(false);
  });

  it('reads another connection when the route changes to it', () => {
    know('kind-a', 'kind-b');
    const { rerender } = mount('kind-a');
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'kind-a',
    }));
    rerender(context('kind-b'));
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'kind-b',
    }));
  });
});

describe('usePodsPage: what it hands the host', () => {
  it('puts itself in the frame as the Pods of the connection the route names, with the connection and the namespaces in the scope lane', () => {
    know('kind-a');
    const { frame } = mount('kind-a').result.current;
    expect(frame).toEqual({
      tab: { title: 'Pods', icon: 'box' },
      path: ['Kubernetes', 'kind-a', 'Pods'],
      scope: [
        { label: 'Connection', icon: 'server', text: 'kind-a', role: 'connection' },
        { label: 'Namespaces', icon: 'folder-tree', text: 'All namespaces', dimension: 'namespace' },
      ],
    });
  });

  it('declares the scope lane and the connection in the path when the route names none and the plugin has one connection', () => {
    know('kind-a');
    const { frame } = mount().result.current;
    expect(frame.path).toEqual(['Kubernetes', 'kind-a', 'Pods']);
    expect(frame.scope).toEqual([
      { label: 'Connection', icon: 'server', text: 'kind-a', role: 'connection' },
      { label: 'Namespaces', icon: 'folder-tree', text: 'All namespaces', dimension: 'namespace' },
    ]);
  });

  it('names no other connection when the plugin does not know the one the route names', () => {
    know('kind-a');
    const { frame } = mount('kind-gone').result.current;
    expect(frame.scope?.[0]).toEqual({
      label: 'Connection',
      icon: 'server',
      text: 'Choose connection',
      role: 'connection',
    });
    expect(frame.path).toEqual(['Kubernetes', 'Pods']);
  });
});

// A connection has an id (`<name>-<10 hex>`: the page reads by it and a tab is found by it) and a name (the exact context name, or what the user renamed it to). A person reads the name: the frame never
// prints an id, and two connections of one name are told apart by the kubeconfig they came from.
describe('usePodsPage: the frame says the name of the connection, and the reads use its id', () => {
  it('says the name in the lane and in the path, and reads and keys by the id, whether the route names the connection or not', () => {
    for (const route of [idOf('kind-b'), undefined]) {
      const picked = route === undefined ? 'kind-a' : 'kind-b';
      knowDerived(...(route === undefined ? ['kind-a'] : ['kind-a', 'kind-b']));
      const { frame } = mount(route).result.current;
      expect(frame.path).toEqual(['Kubernetes', picked, 'Pods']);
      expect(frame.scope?.[0]).toEqual({
        label: 'Connection',
        icon: 'server',
        text: picked,
        role: 'connection',
      });
      expect(JSON.stringify(frame)).not.toContain('54c660ecd1');
      expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({
        filterList: true,
        pluginID: 'kubernetes',
        connectionID: idOf(picked),
      }));
      cleanup();
    }
  });

  it('reads and names nothing for a route that holds an old id (before ids were derived the id was the context name) or the id of a connection that is gone', () => {
    knowDerived('kind-a', 'kind-b');
    for (const stale of ['kind-b', idOf('kind-gone')]) {
      const { frame } = mount(stale).result.current;
      expect(frame.scope?.[0]).toEqual({
        label: 'Connection',
        icon: 'server',
        text: 'Choose connection',
        role: 'connection',
      });
      expect(frame.path).toEqual(['Kubernetes', 'Pods']);
      expect(JSON.stringify(frame)).not.toContain(stale);
      expect(usePods).toHaveBeenLastCalledWith(podDefinition, {
        filterList: true,
        pluginID: 'kubernetes',
        connectionID: undefined,
      });
      cleanup();
    }
  });

  it('tells two connections of one name apart by their kubeconfig, and keeps their ids apart', () => {
    connections.mockReturnValue({
      connections: {
        data: [
          record('prod', 'prod-1111111111', '~/.kube/config'),
          record('prod', 'prod-2222222222', '~/work/other'),
        ],
        isPending: false,
      },
    } as never);
    const [first, second] = [mount('prod-1111111111'), mount('prod-2222222222')].map(
      ({ result }) => result.current.frame,
    );
    expect(first?.scope?.[0]?.text).toBe('prod \u00B7 config');
    expect(second?.scope?.[0]?.text).toBe('prod \u00B7 other');
    expect(first?.path).toEqual(['Kubernetes', 'prod \u00B7 config', 'Pods']);
    expect(usePods).toHaveBeenCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'prod-1111111111',
    }));
    expect(usePods).toHaveBeenCalledWith(podDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'prod-2222222222',
    }));
  });
});

// The host reserves the scope lane while a plugin loads and gives it back when the page's first frame has none, so a frame with no scope moves the page by the lane's 40 px
// (docs/ui-next/status/S1b.md): the lane is declared from the first render, whatever the page does not know yet.
describe('usePodsPage: the scope lane is there from the first render', () => {
  const lane = (frame: {
    readonly scope?: ReadonlyArray<{ readonly label: string; readonly text: string }> | undefined;
  }) => frame.scope?.map((face) => `${face.label}: ${face.text}`);

  it('has both faces while the list of connections is on its way and the route names none, with a word for the connection that is not known yet', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    const { frame } = mount().result.current;
    expect(lane(frame)).toEqual(['Connection: Loading…', 'Namespaces: All namespaces']);
    expect(frame.path).toEqual(['Kubernetes', 'Pods']);
  });

  it('names no connection while the list of connections is on its way, even when the route names one: a route holds an id, and an id is never printed', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    const { frame } = mount(idOf('kind-b')).result.current;
    expect(lane(frame)).toEqual(['Connection: Loading…', 'Namespaces: All namespaces']);
    expect(frame.path).toEqual(['Kubernetes', 'Pods']);
  });

  it('has both faces when the plugin has no connection, which it says', () => {
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    expect(lane(mount().result.current.frame)).toEqual([
      'Connection: None',
      'Namespaces: All namespaces',
    ]);
  });

  it('marks the Connection face as the connection (role), in every one of those states', () => {
    for (const setUp of [
      () =>
        connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never),
      () => know('kind-a'),
      () => connections.mockReturnValue({ connections: { data: [], isPending: false } } as never),
    ]) {
      setUp();
      expect(mount().result.current.frame.scope?.map((face) => face.role)).toEqual([
        'connection',
        undefined,
      ]);
      cleanup();
    }
  });

  it('has the same two faces, in the same order, in every one of those states: the page never gains or loses the lane', () => {
    const states = [
      () =>
        connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never),
      () => know('kind-a'),
      () => connections.mockReturnValue({ connections: { data: [], isPending: false } } as never),
    ];
    for (const setUp of states) {
      setUp();
      expect(mount().result.current.frame.scope?.map((face) => face.label)).toEqual([
        'Connection',
        'Namespaces',
      ]);
      cleanup();
    }
  });
});

describe('usePodsPage: what else it hands the host', () => {
  it('hands over the rows and the state of what usePods read', () => {
    know('kind-a');
    const rows = [
      { key: 'k1', name: 'cart-api-1', namespace: 'checkout' },
    ] as unknown as PodsView['rows'];
    usePods.mockReturnValue(view({ rows, loaded: 1, complete: false, state: { kind: 'loaded' } }));
    const { source } = mount('kind-a').result.current;
    expect(source.rows).toBe(rows);
    expect(source.complete).toBe(false);
    expect(source.state).toEqual({ kind: 'ready' });
  });
});

describe('podsPage: what it contributes', () => {
  it('contributes the Pods columns and one owner filter catalog', () => {
    expect(podsPage.kind).toBe('filter-list');
    const { definition } = podsPage;
    expect(definition.title).toBe('Pods');
    expect(definition.nouns).toEqual({ one: 'Pod', other: 'Pods' });
    expect(definition.lines).toBe(1);
    expect(definition).not.toHaveProperty('quickFilters');
    expect(definition.filters.primary).toBe('state');
    expect(definition.filters.fields.map(({ id, label }) => [id, label])).toEqual([
      ['state', 'Status'],
      ['node', 'Node'],
      ['controlled-by', 'Controlled by'],
      ['qos', 'QoS class'],
      ['ip', 'Pod IP'],
      ['problem', 'Problem'],
      ['reason', 'Status reason'],
      ['labels', 'Labels'],
      ['annotations', 'Annotations'],
    ]);
    expect(definition.columns.map((column) => column.header)).toEqual([
      'Name',
      'Namespace',
      'Ready',
      'Status',
      'Restarts',
      'CPU',
      'Memory',
      'Age',
      'Node',
      'IP',
      'Containers',
      'Controlled By',
      'QoS',
    ]);
  });
});

describe('usePodsPage: the connection it starts (a development shortcut: a read never connects, plan D4)', () => {
  it('starts a connection it finds stopped, once', () => {
    know('kind-a');
    usePods.mockReturnValue(view({ state: { kind: 'disconnected' } }));
    const { rerender } = mount('kind-a');
    expect(connect).toHaveBeenCalledTimes(1);
    rerender(context('kind-a'));
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('starts nothing for a connection that is up, connecting, or failed', () => {
    know('kind-a');
    for (const state of [
      { kind: 'loaded' },
      { kind: 'connecting' },
      { kind: 'unreachable' },
    ] as const) {
      usePods.mockReturnValue(view({ state }));
      mount('kind-a');
      cleanup();
    }

    expect(connect).not.toHaveBeenCalled();
  });
});

describe('the same page for another kind: the definition is the only thing that differs', () => {
  const deploymentsPage = listPage(deploymentDefinition, detailTarget);
  const mountDeployments = (connection: string | undefined = undefined) =>
    renderHook((props: ContextV1) => deploymentsPage.usePage(props), {
      initialProps: {
        plugin: 'kubernetes',
        route: { page: 'deployments', connection, params: {} },
      } as ContextV1,
    });

  it('reads the kind it is given, through the connection the route names', () => {
    know('kind-a', 'kind-b');
    mountDeployments('kind-b');
    expect(usePods).toHaveBeenCalledWith(deploymentDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'kind-b',
    }));
  });

  it("puts itself in the frame as the kind's plural, with the kind's glyph, and the same two faces in the lane", () => {
    know('kind-a');
    const { frame } = mountDeployments('kind-a').result.current;
    expect(frame).toEqual({
      tab: { title: 'Deployments', icon: deploymentDefinition.tile.icon },
      path: ['Kubernetes', 'kind-a', 'Deployments'],
      scope: [
        { label: 'Connection', icon: 'server', text: 'kind-a', role: 'connection' },
        { label: 'Namespaces', icon: 'folder-tree', text: 'All namespaces', dimension: 'namespace' },
      ],
    });
  });

  it('contributes its own state choices, legacy presets and default columns', () => {
    const { definition } = deploymentsPage;
    expect(deploymentsPage.kind).toBe('filter-list');
    expect(definition.title).toBe('Deployments');
    expect(definition.nouns).toEqual({ one: 'Deployment', other: 'Deployments' });
    const state = definition.filters.fields.find((field) => field.id === 'state');
    expect(state?.kind === 'choice' && state.options.map(({ label }) => label)).toEqual(expect.arrayContaining([
      'Available', 'Progressing', 'Partially ready', 'Unavailable',
    ]));
    expect(definition.columns.map((column) => column.header)).toEqual([
      'Name',
      'Namespace',
      'Status',
      'Ready',
      'Up-to-date',
      'Age',
    ]);
  });

  it('says in the kind\'s own words that the connection is not there: "No connections", with nothing to retry', () => {
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    const { result } = mountDeployments();
    expect(result.current.source.state).toEqual({ kind: 'failed', message: 'No connections' });
  });
});

describe('resource filters on a cluster kind and a formerly unfiltered workload', () => {
  const nodesPage = listPage(nodeDefinition, detailTarget);
  const mountNodes = () =>
    renderHook((props: ContextV1) => nodesPage.usePage(props), {
      initialProps: {
        plugin: 'kubernetes',
        route: { page: 'nodes', connection: 'kind-a', params: {} },
      } as ContextV1,
    });

  it('exposes exact labels and annotation presence on ReplicaSets', () => {
    const { definition } = listPage(replicaSetDefinition, detailTarget);
    expect(definition.title).toBe('ReplicaSets');
    expect(definition.filters.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'labels', kind: 'keyed' }),
      expect.objectContaining({ id: 'annotations', kind: 'keyed' }),
    ]));
  });

  it('preserves each existing Node state preset', () => {
    const { filters } = nodesPage.definition;
    const state = filters.fields.find((field) => field.id === 'state');
    if (state?.kind !== 'choice') throw new Error('Missing Node state choices');
    for (const [id, label] of [['ready', 'Ready'], ['notready', 'NotReady'], ['cordoned', 'Scheduling disabled']] as const) {
      expect(state.options.find((option) => option.value === filters.legacy?.[id]?.value)?.label).toBe(label);
    }
  });

  it('reads a Node through the connection the route names, as it reads every kind: the kind and the connection, and no namespace', () => {
    know('kind-a');
    mountNodes();
    expect(usePods).toHaveBeenCalledWith(nodeDefinition, expect.objectContaining({
      filterList: true,
      pluginID: 'kubernetes',
      connectionID: 'kind-a',
      scope: undefined,
    }));
  });

  it("puts a Node page in the frame as the kind's plural with the kind's tile glyph", () => {
    know('kind-a');
    const { frame } = mountNodes().result.current;
    expect(frame.tab).toEqual({ title: 'Nodes', icon: nodeDefinition.tile.icon });
    expect(frame.path).toEqual(['Kubernetes', 'kind-a', 'Nodes']);
  });
});

// A list the user may not read (the host answered FORBIDDEN): asking again cannot help, so there is no Retry, and the words are the plugin's, naming the kind and where it was read. What came over the
// wire is not on the screen: the host's own text for a refusal is a fixed one that says nothing (docs/ui-next/status/K2b-2.md found the page showing it, with a Retry that could not help).
describe('usePodsPage: a list the user may not read', () => {
  const denied = { kind: 'denied', message: 'The operation could not be completed.' } as const;

  it("says so in the plugin's own words, naming the kind and every namespace, and offers no Retry", () => {
    know('kind-a');
    usePods.mockReturnValue(view({ state: denied, complete: false, namespaced: true }));

    const { source } = mount('kind-a').result.current;

    expect(source.state).toEqual({
      kind: 'failed',
      message: 'You do not have permission to list Pods in all namespaces.',
    });
    expect(source.state).not.toHaveProperty('retry');
  });

  it('says this cluster for a kind that lives in no namespace', () => {
    know('kind-a');
    usePods.mockReturnValue(view({ state: denied, complete: false, namespaced: false }));

    const { result } = renderHook((props: ContextV1) => listPage(nodeDefinition, detailTarget).usePage(props), {
      initialProps: {
        plugin: 'kubernetes',
        route: { page: 'nodes', connection: 'kind-a', params: {} },
      } as ContextV1,
    });

    expect(result.current.source.state).toEqual({
      kind: 'failed',
      message: 'You do not have permission to list Nodes in this cluster.',
    });
  });

  it('keeps the page usable and the lane in place: the page is a refusal, not a page that is gone', () => {
    know('kind-a');
    usePods.mockReturnValue(view({ state: denied, complete: false, namespaced: true }));

    const { frame } = mount('kind-a').result.current;

    expect(frame.scope?.map((face) => face.text)).toEqual(['kind-a', 'All namespaces']);
  });
});

describe('usePodsPage: what the rows\' menus need of the connection', () => {
  const metadata = vi.mocked(runtime.useConnectionMetadata);

  it('has the kind\'s row facts hook read the connection the page reads, once the list is loaded and not before', () => {
    know('kind-a');
    usePods.mockReturnValue(view({ state: { kind: 'loading' } }));
    const { rerender } = mount('kind-a');
    expect(metadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: false });
    usePods.mockReturnValue(view({ state: { kind: 'loaded' } }));
    rerender(context('kind-a'));
    expect(metadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
  });

  it('reads no connection fact for a kind that publishes none to its rows', () => {
    know('kind-a');
    usePods.mockReturnValue(view());
    renderHook((props: ContextV1) => listPage(replicaSetDefinition, detailTarget).usePage(props), { initialProps: context('kind-a') });
    expect(metadata).not.toHaveBeenCalled();
  });

  // What a MOUNTED list says to the menu of its rows: the page of each kind that has a row menu reads what the connection serves and says it where the row's menu reads it (`list.useRowFacts`). Each list is mounted ALONE: what a page says is
  // held by the connection and not by the kind, so a kind that does not wire the hook must not be given the capabilities by another's page.
  const serves = () =>
    metadata.mockReturnValue({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      error: undefined,
      snapshot: {
        active: true,
        refreshing: false,
        entries: { 'kubernetes.capabilities': { state: 'current', value: 'argo,metrics', observedAt: '' } },
      },
      refresh: vi.fn(),
    } as never);
  /** The menu the list of `kind` makes for the row of an object of its own, once its page is mounted in the connection `kind-a`. */
  function menuOfMountedList<TRow extends KindRow>(kind: KindDefinition<TRow>, apiVersion: string) {
    know('kind-a');
    serves();
    const made = hostRecord(
      { apiVersion, kind: kind.kind, metadata: { name: 'api', namespace: 'shop', uid: 'uid-1' } },
      undefined,
      kind.type,
    );
    made.route.connection = 'kind-a';
    made.record.reference.incarnation = 'uid-1';
    const row = kind.model.row(made);
    usePods.mockReturnValue(view({ rows: [row] }) as never);
    renderHook((props: ContextV1) => listPage(kind, detailTarget).usePage(props), { initialProps: context('kind-a') });
    return listDefinition(kind, detailTarget).rowOutlet?.(row);
  }

  it('gives the menu of a Pods row what the connection serves, once the list is mounted', () => {
    expect(menuOfMountedList(podDefinition, 'v1')?.context).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
  });

  it('gives the menu of a Deployments row what the connection serves, once the list is mounted', () => {
    expect(menuOfMountedList(deploymentDefinition, 'apps/v1')?.context).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
  });

  it('gives the menu of a Services row what the connection serves, once the list is mounted', () => {
    expect(menuOfMountedList(serviceDefinition, 'v1')?.context).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
  });
});

// What the person chose of the namespaces (SC1) reaches a list through `ContextV1.scope`: the host keeps the choice for the connection and hands it to every hook of every tab of it. A host that predates it says nothing, which is every namespace.
describe('the namespaces a list reads: what the host says is chosen', () => {
  const chosen = (...values: readonly string[]): ContextV1['scope'] => [{ dimension: 'namespace', match: 'oneOf', values }];
  const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });
  const contextIn = (scope: ContextV1['scope'], page = 'pods', connection = 'kind-a'): ContextV1 => ({ plugin: 'kubernetes', route: { page, connection, params: {} }, scope });
  const mountIn = (scope: ContextV1['scope'], kind: KindDefinition<KindRow> = podDefinition as KindDefinition<KindRow>) =>
    renderHook((props: ContextV1) => listPage(kind, detailTarget).usePage(props), { initialProps: contextIn(scope, kind.page) });
  const scopeRead = () => usePods.mock.calls.map(([, options]) => options.scope);

  beforeEach(() => {
    know('kind-a');
  });

  it('reads every namespace when the host says nothing, or says any: the data layer is asked for no scope, as it was', () => {
    mountIn(undefined);
    mountIn([{ dimension: 'namespace', match: 'any' }]);

    expect(usePods).toHaveBeenCalled();
    expect(scopeRead().every((scope) => scope === undefined)).toBe(true);
  });

  it('hands the data layer the namespaces chosen, sorted and each once, as the scope it reads', () => {
    mountIn(chosen('b', 'a', 'b'));

    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({ filterList: true, pluginID: 'kubernetes', connectionID: 'kind-a', scope: { kind: 'oneOf', namespaces: ['a', 'b'] } }));
  });

  it('reads the namespaces chosen for any kind, and leaves it to the data layer to give one to a kind that lives in a namespace and none to one that does not', () => {
    mountIn(chosen('a'), nodeDefinition as KindDefinition<KindRow>);

    expect(usePods).toHaveBeenLastCalledWith(nodeDefinition, expect.objectContaining({ pluginID: 'kubernetes', connectionID: 'kind-a', scope: oneOf('a'), filterList: true }));
  });

  it('hands the data layer one scope for one choice: a host that hands a new array at every render does not make the page read another', () => {
    const { rerender } = mountIn(chosen('b', 'a'));

    rerender(contextIn(chosen('b', 'a')));
    rerender(contextIn(chosen('a', 'b', 'a')));

    const scopes = scopeRead();
    expect(scopes.length).toBeGreaterThanOrEqual(3);
    expect(scopes[0]).toBeDefined();
    for (const scope of scopes) {
      expect(scope).toBe(scopes[0]);
    }
  });

  it('reads another scope when the choice changes, and none again when it goes back to every namespace', () => {
    const { rerender } = mountIn(chosen('a'));

    rerender(contextIn(chosen('a', 'b')));
    expect(scopeRead().at(-1)).toEqual(oneOf('a', 'b'));

    rerender(contextIn(undefined));
    expect(scopeRead().at(-1)).toBeUndefined();
  });

  describe('the Namespaces face of every kind\'s page', () => {
    /** The kinds that live in no namespace, from what a cluster is: the page of one of them is not narrowed by a namespace. */
    const CLUSTER_PAGES = ['nodes', 'namespaces', 'ingressclasses', 'persistentvolumes', 'storageclasses', 'priorityclasses', 'runtimeclasses', 'clusterroles', 'clusterrolebindings', 'certificatesigningrequests', 'flowschemas', 'prioritylevelconfigurations', 'componentstatuses', 'volumeattachments', 'csidrivers', 'csinodes', 'mutatingwebhookconfigurations', 'validatingwebhookconfigurations', 'validatingadmissionpolicies', 'validatingadmissionpolicybindings'];
    const faceOf = (kind: KindDefinition<KindRow>, scope: ContextV1['scope']) => mountIn(scope, kind).result.current.frame.scope?.[1];

    it('is tested over the 45 kinds the plugin lists, and the definitions say which of them live in no namespace', () => {
      expect(KINDS).toHaveLength(45);
      for (const kind of KINDS) {
        expect(kind.namespaced).toBe(!CLUSTER_PAGES.includes(kind.page));
      }
    });

    it('is the control of the namespace dimension on every page, with no cue, while every namespace is chosen', () => {
      for (const kind of KINDS) {
        expect(faceOf(kind, undefined)).toEqual({ label: 'Namespaces', icon: 'folder-tree', text: 'All namespaces', dimension: 'namespace' });
        cleanup();
      }
    });

    it('says the choice in its text on every page, and a cue only on the page of a kind that lives in no namespace: the choice does not filter it', () => {
      for (const kind of KINDS) {
        // The longest names of the admission kinds do not fit the 40 characters a cue has, and their pages say none.
        const cue = `Does not filter ${kind.nouns.other}`;

        expect(faceOf(kind, chosen('dev'))).toEqual({
          label: 'Namespaces',
          icon: 'folder-tree',
          text: 'dev',
          dimension: 'namespace',
          ...(CLUSTER_PAGES.includes(kind.page) && cue.length <= 40 ? { cue } : {}),
        });
        cleanup();
      }
    });

    it('says the Nodes\' cue in the words of the mock: "Does not filter Nodes"', () => {
      expect(faceOf(nodeDefinition as KindDefinition<KindRow>, chosen('dev'))?.cue).toBe('Does not filter Nodes');
    });

    it('has no cue on a page of a kind that lives in no namespace while every namespace is chosen, or the choice says any', () => {
      expect(faceOf(nodeDefinition as KindDefinition<KindRow>, undefined)).not.toHaveProperty('cue');
      cleanup();
      expect(faceOf(nodeDefinition as KindDefinition<KindRow>, [{ dimension: 'namespace', match: 'any' }])).not.toHaveProperty('cue');
    });

    it('leaves the cue out when the kind\'s name is too long for the 40 characters a cue has', () => {
      const long: KindDefinition<KindRow> = { ...(nodeDefinition as KindDefinition<KindRow>), nouns: { one: 'Thing', other: 'Things with a name that is too long' } };

      expect(faceOf(long, chosen('dev'))).toEqual({ label: 'Namespaces', icon: 'folder-tree', text: 'dev', dimension: 'namespace' });
    });

    it('says one namespace by its name, two joined by a comma, and more by how many', () => {
      expect(faceOf(podDefinition as KindDefinition<KindRow>, chosen('dev'))?.text).toBe('dev');
      cleanup();
      expect(faceOf(podDefinition as KindDefinition<KindRow>, chosen('dev', 'checkout'))?.text).toBe('checkout, dev');
      cleanup();
      expect(faceOf(podDefinition as KindDefinition<KindRow>, chosen('a', 'b', 'c'))?.text).toBe('3 namespaces');
    });

    it('says the choice from the first render, while the connections are on their way: the page never gains or loses the lane', () => {
      connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);

      const lane = mountIn(chosen('dev')).result.current.frame.scope;

      expect(lane?.map((face) => face.text)).toEqual(['Loading…', 'dev']);
      expect(lane?.[1]?.dimension).toBe('namespace');
    });
  });

  describe('a list the user may not read', () => {
    const denied = { kind: 'denied', message: 'The operation could not be completed.' } as const;

    it('names what the data layer says it read, and not what was chosen: the page has no words of its own for the namespaces', () => {
      usePods.mockReturnValue(view({ state: denied, namespaced: true, read: oneOf('b', 'a') }));
      expect(mountIn(chosen('dev')).result.current.source.state).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in the namespaces a and b.' });
      cleanup();

      usePods.mockReturnValue(view({ state: denied, namespaced: true, read: ALL_NAMESPACES }));
      expect(mountIn(chosen('dev')).result.current.source.state).toEqual({ kind: 'failed', message: 'You do not have permission to list Pods in all namespaces.' });
    });

    it('names the cluster for a kind that lives in no namespace, whatever is chosen', () => {
      usePods.mockReturnValue(view({ state: denied, namespaced: false }));

      const { result } = mountIn(chosen('dev'), nodeDefinition as KindDefinition<KindRow>);

      expect(result.current.source.state).toEqual({ kind: 'failed', message: 'You do not have permission to list Nodes in this cluster.' });
    });
  });
});

describe('a route that names a connection which is not in the kubeconfig any more', () => {
  it('lists nothing from another connection, offers no row menu and says which one is gone', () => {
    knowDerived('dev', 'kind-a');
    const { result } = mount('prod-0123456789');
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'failed', message: 'prod is not in the kubeconfig any more. Choose another connection.' });
    expect(result.current.layer).toBeUndefined();
  });

  it('reads none of several connections where the route names none, and asks for one', () => {
    knowDerived('dev', 'kind-a');
    const { result } = mount();
    expect(usePods).toHaveBeenLastCalledWith(podDefinition, expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'failed', message: 'Choose a connection.' });
    expect(result.current.layer).toBeUndefined();
    cleanup();
    knowDerived('dev');
    expect(mount().result.current.layer).toBeDefined();
  });
});
