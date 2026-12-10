import { avatarColorOf } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContextV1, SidebarContextV1, SidebarNodeV1 } from '../contract/v1';
import { CONFIG, KINDS, SIDEBAR_GROUPS, WORKLOADS, detailTarget } from '../kinds';
import { listPage } from '../kinds/list';
import { podDefinition } from '../kinds/pods/definition';
import { hostRecord } from '../kinds/testing';
import * as model from '../landing/model';
import { change as changeFolders, moveFolder } from '../landing/organization/folders';
import { diskOf } from '../landing/organization/testing';
import { change as changeViews, moveView } from '../landing/organization/views';
import { connectionOf, hostOf, viewOf } from '../landing/testing';

import { forgetSidebarCounts } from './countStores';
import { openKey, publishOpenCount, resetOpenCounts } from './openCounts';
import { MAX_NAMESPACE_READS } from './scope';
import { fake, hooks, isCount, type FakeRead } from './testing';
import { resourceNodes, useSidebarNodes } from './useSidebarNodes';

// The sidebar's `useNodes`: what the host calls with the context every hook gets and the groups that are open. It answers the skeleton's nodes with the counts the plugin has read, and nothing (so that the
// skeleton stays) while it does not know which connection it is for. The reads themselves, what they cost and what they say are `useSidebarCounts.test.tsx`'s; here is what the host is handed.
const saved = vi.hoisted(() => ({ data: undefined as runtime.PluginData | undefined, recent: undefined as runtime.PluginData | undefined, identities: undefined as runtime.PluginData | undefined, folders: undefined as runtime.PluginData | undefined, views: undefined as runtime.PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return {
    ...actual,
    ...fakes,
    // The saved data the landing's navigator reads (`organization.v1`, `folders.v1`, `views.v1`, `recent.v1` and `identities.v1`): none is a host that predates `pluginData`.
    get pluginData() {
      return saved.data === undefined && saved.recent === undefined && saved.identities === undefined && saved.folders === undefined && saved.views === undefined
        ? undefined
        : ({ key }: { key: string }) => (key === 'recent.v1' ? saved.recent : key === 'identities.v1' ? saved.identities : key === 'folders.v1' ? saved.folders : key === 'views.v1' ? saved.views : saved.data);
    },
  };
});
vi.mock('../landing/model', async (importActual) => {
  const actual = await importActual<typeof model>();
  return { ...actual, rowsOf: vi.fn(actual.rowsOf) };
});

const GROUPS = SIDEBAR_GROUPS.map((group) => group.id);
const PODS = WORKLOADS[0];
const SECRETS = CONFIG[1];

/** What the host tells the hook: the plugin it is installed under, the route of the page on screen, the groups of the tree that are open and the plugin's connections. */
const context = (open: readonly string[] = [], connection: string | undefined = 'kind-a', plugin = 'kubernetes', page = 'pods', params: Readonly<Record<string, string>> = {}, connections = hostOf(viewOf()).connections): SidebarContextV1 => ({
  plugin,
  route: { page, connection, params },
  open,
  connections,
});
const mount = (initial: SidebarContextV1 = context()) => renderHook((props: SidebarContextV1) => useSidebarNodes(props), { initialProps: initial });

const leaves = (nodes: readonly SidebarNodeV1[]): readonly SidebarNodeV1[] => nodes.flatMap((node) => (node.children === undefined ? [node] : leaves(node.children)));
const countOf = (nodes: readonly SidebarNodeV1[] | undefined, id: string) => leaves(nodes ?? []).find((leaf) => leaf.id === id)?.count;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  fake.reset(KINDS);
  saved.data = undefined;
  saved.recent = undefined;
  saved.identities = undefined;
  saved.folders = undefined;
  saved.views = undefined;
});

afterEach(() => {
  cleanup();
  forgetSidebarCounts();
  resetOpenCounts();
  vi.useRealTimers();
});

describe('useSidebarNodes: which connection it is for', () => {
  it('answers nothing while the plugin\'s connections are on their way, so that the skeleton stays', () => {
    fake.set({ connectionsPending: true });

    expect(mount().result.current).toBeUndefined();
    expect(fake.reads).toEqual([]);
  });

  it('answers nothing for a plugin that has no connection, and reads nothing', () => {
    fake.set({ connections: [] });

    expect(mount(context(GROUPS)).result.current).toBeUndefined();
    expect(fake.reads).toEqual([]);
  });

  it('is for the connection the route names, when the plugin knows it', () => {
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });

    mount(context([], 'kind-b'));

    expect(hooks.useConnectionReadiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-b', enabled: true });
    expect(hooks.useResolvedResourceTarget).toHaveBeenCalledWith(expect.objectContaining({ route: { connection: 'kind-b' }, enabled: true }));
  });

  it('is for the plugin\'s first connection when the route names none, or one the plugin does not know: the choice the pages make', () => {
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });

    mount(context([], undefined));
    mount(context([], 'ghost'));

    expect(hooks.useConnectionReadiness).not.toHaveBeenCalledWith(expect.objectContaining({ connectionID: 'ghost' }));
    expect(hooks.useConnectionReadiness).not.toHaveBeenCalledWith(expect.objectContaining({ connectionID: 'kind-b' }));
    expect(hooks.useConnectionReadiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
  });

  it('reads under the plugin id the host tells it', () => {
    mount(context(GROUPS, 'kind-a', 'kubernetes-qa'));

    expect(hooks.useResources).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
    expect(hooks.useResources).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
  });
});

describe('useSidebarNodes: the nodes it answers', () => {
  it('are the skeleton\'s, with the slot of every kind held and no number in it, until a count has been read; the Overview is no kind and holds no slot', () => {
    const { result } = mount();

    expect(result.current).toEqual(resourceNodes());
    for (const leaf of leaves(result.current ?? [])) {
      if (leaf.id === 'overview' || leaf.id === 'discovered-resources') {
        expect(leaf).not.toHaveProperty('count');
      } else {
        expect(leaf.count, leaf.id).toBeNull();
      }
    }
  });

  it('give a group no count: only an entry has one', () => {
    const { result } = mount(context(GROUPS));
    fake.drain();

    for (const node of result.current ?? []) {
      if (node.children !== undefined) {
        expect(node).not.toHaveProperty('count');
      }
    }
  });

  it('draw the counts as they arrive: a number for an exact count, an approximate one for an estimate, and none for what is unknown or refused', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '1234' } });
    fake.script(WORKLOADS[1]?.type ?? '', { count: { kind: 'estimate', value: '300' } });
    fake.script(WORKLOADS[2]?.type ?? '', { count: { kind: 'unknown' } });
    fake.script(SECRETS?.type ?? '', { error: { code: 'FORBIDDEN', title: '', message: 'Source session failed.' } });
    fake.script(CONFIG[0]?.type ?? '', { count: { kind: 'exact', value: '0' } });
    const { result } = mount(context(GROUPS));

    fake.drain();

    expect(countOf(result.current, 'pods')).toBe(1234);
    expect(countOf(result.current, 'deployments')).toEqual({ value: 300, approximate: true });
    expect(countOf(result.current, 'statefulsets')).toBeNull();
    expect(countOf(result.current, 'secrets')).toBeNull();
    expect(countOf(result.current, 'configmaps')).toBe(0);
    expect(countOf(result.current, 'nodes')).toBe(1);
    // A row stays an entry that opens its page, with its words and its glyph, whatever its count says.
    expect(leaves(result.current ?? []).map((leaf) => leaf.id)).toEqual(leaves(resourceNodes()).map((leaf) => leaf.id));
  });

  it('keep every other word of the skeleton: the ids, the labels, the glyphs, the groups and their order', () => {
    const { result } = mount(context(GROUPS));
    fake.drain();

    const strip = (nodes: readonly SidebarNodeV1[]): unknown => nodes.map(({ count: _count, children, ...rest }) => ({ ...rest, ...(children === undefined ? {} : { children: strip(children) }) }));

    expect(strip(result.current ?? [])).toEqual(strip(resourceNodes()));
  });

  it('are the same array for as long as no count changes: a render of the host runs nothing again', () => {
    const { result, rerender } = mount(context(GROUPS));
    fake.drain();
    const first = result.current;

    rerender(context(GROUPS));
    rerender(context([...GROUPS]));

    expect(result.current).toBe(first);
  });

  it('are another array when a count arrives', () => {
    const { result } = mount(context(['workloads']));
    const first = result.current;

    act(() => {
      fake.answer(fake.pending(isCount)[0] as FakeRead);
    });

    expect(result.current).not.toBe(first);
    expect(countOf(result.current, 'nodes')).toBe(1);
  });

  it('are the skeleton\'s again, with no number, when the connection is not connected: nothing is read, so there is nothing to say', () => {
    fake.set({ phase: 'disconnected' });

    const { result } = mount(context(GROUPS));

    expect(result.current).toEqual(resourceNodes());
    expect(fake.reads).toEqual([]);
    expect(fake.connect).not.toHaveBeenCalled();
  });
});

describe('useSidebarNodes: only what is on screen is counted', () => {
  it('reads the top level and the groups the host says are open, and no group that is closed', () => {
    const { rerender } = mount(context([]));
    fake.drain();
    expect(fake.counts()).toHaveLength(2);

    rerender(context(['workloads']));
    fake.drain();
    expect(fake.counts()).toHaveLength(9);

    rerender(context(['workloads', 'config']));
    fake.drain();
    expect(fake.counts()).toHaveLength(15);
  });

  it('stops reading a group when the host says it is closed: what was in flight for it is cancelled, and nothing of it is read later', () => {
    const { rerender } = mount(context(GROUPS));
    expect(fake.pending(isCount)).toHaveLength(4);

    rerender(context([]));

    // Pods and Deployments were in flight; Nodes and Namespaces, the top level, are still on screen.
    expect(fake.cancelled().map((read) => read.type)).toEqual([PODS?.type, WORKLOADS[1]?.type]);
    expect(fake.pending(isCount)).toHaveLength(2);
    fake.drain();
    expect(fake.counts()).toHaveLength(4);
  });
});

describe('useSidebarNodes: a kind whose list is open', () => {
  it('draws the list\'s count, and reads no second one', () => {
    publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? ''), 12);
    const { result } = mount(context(['workloads']));

    fake.drain();

    expect(countOf(result.current, 'pods')).toBe(12);
    expect(fake.counts().map((read) => read.type)).not.toContain(PODS?.type);
  });

  it('follows the list live', () => {
    publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? ''), 12);
    const { result } = mount(context(['workloads']));
    fake.drain();

    act(() => {
      publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? ''), 13);
    });

    expect(countOf(result.current, 'pods')).toBe(13);
  });
});

// What the person chose of the namespaces (SC1) reaches the sidebar in the context every hook of the plugin is given (`ContextV1.scope`): the counts are of the namespaces chosen. A host that predates it says nothing, which is every namespace.
describe('useSidebarNodes: the namespaces the host says are chosen', () => {
  const chosen = (...values: readonly string[]): ContextV1['scope'] => [{ dimension: 'namespace', match: 'oneOf', values }];
  const within = (scope: ContextV1['scope'], open: readonly string[] = ['workloads']): SidebarContextV1 => ({ ...context(open), scope });
  const podReads = () => fake.counts().filter((read) => read.type === PODS?.type);

  it('counts every namespace when the host says nothing, or says any: no read has a namespace', () => {
    mount(within(undefined));
    fake.drain();
    cleanup();
    forgetSidebarCounts();
    fake.reset(KINDS);
    mount(within([{ dimension: 'namespace', match: 'any' }]));
    fake.drain();

    expect(fake.counts().length).toBeGreaterThan(0);
    expect(fake.counts().every((read) => read.namespaces === undefined)).toBe(true);
  });

  it('reads the one namespace the host says, and draws the count of the kind in it', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '4' } });
    const { result } = mount(within(chosen('dev')));

    fake.drain();

    expect(podReads().map((read) => read.namespaces)).toEqual([['dev']]);
    expect(countOf(result.current, 'pods')).toBe(4);
  });

  it('reads each of several namespaces and draws their sum, and nothing for the kind until every one is read', () => {
    const { result } = mount(within(chosen('b', 'a')));
    expect(podReads().map((read) => read.namespaces)).toEqual([['a'], ['b']]);

    act(() => {
      fake.answer(podReads()[0] as FakeRead, { count: { kind: 'exact', value: '3' } });
    });
    expect(countOf(result.current, 'pods')).toBeNull();

    act(() => {
      fake.answer(podReads()[1] as FakeRead, { count: { kind: 'exact', value: '4' } });
    });
    expect(countOf(result.current, 'pods')).toBe(7);
  });

  it('does not read again for a new context that says the same choice: a render of the host reads nothing', () => {
    const { rerender } = mount(within(chosen('a', 'b')));
    fake.drain();
    const before = fake.counts().length;

    rerender(within(chosen('b', 'a')));
    rerender(within(chosen('a', 'b', 'a')));

    expect(fake.counts()).toHaveLength(before);
    expect(fake.pending()).toEqual([]);
  });

  it('follows the choice when it changes: the entry draws nothing until the namespaces now chosen are read', () => {
    const { result, rerender } = mount(within(chosen('a')));
    fake.drain();
    expect(countOf(result.current, 'pods')).toBe(1);

    rerender(within(chosen('b')));
    expect(countOf(result.current, 'pods')).toBeNull();
    fake.drain();

    expect(countOf(result.current, 'pods')).toBe(1);
    expect(podReads().map((read) => read.namespaces)).toEqual([['a'], ['b']]);
  });
});

// The page of a kind and the sidebar are two components of the host that share the module's registry and nothing else: here both run, on one fake runtime, with the page the plugin contributes.
describe('the sidebar and the list of a kind, together', () => {
  // These integration tests await native WebCrypto. The sidebar's fake clock would also stop waitFor's polling.
  beforeEach(() => {
    vi.useRealTimers();
  });

  const pods = listPage(podDefinition, detailTarget);
  const page: ContextV1 = { plugin: 'kubernetes', route: { page: 'pods', connection: 'kind-a', params: {} } };
  const podRecord = (name: string) => hostRecord({ metadata: { name, namespace: 'checkout' }, status: { phase: 'Running' } }, `row:checkout/${name}`);
  const listReads = () => fake.pending((read) => read.type === PODS?.type && read.pageSize > 1);

  it('draws the count of the open list from the list\'s own reads, the estimate of its first page and then the whole of it, and reads no page of one of that kind', async () => {
    const list = renderHook((props: ContextV1) => pods.usePage(props), { initialProps: page });
    const { result } = mount(context(['workloads']));
    expect(fake.pending(isCount).map((read) => read.type)).toEqual(KINDS.filter((kind) => kind.page !== 'pods').slice(0, 4).map((kind) => kind.type));

    const [collection, first] = [listReads().find((read) => read.collection), listReads().find((read) => !read.collection)];
    expect(collection).toBeDefined();
    expect(first).toBeDefined();

    // The first page answers before the collection does: its count is what the source says, here an estimate.
    act(() => {
      fake.answer(first as NonNullable<typeof first>, { count: { kind: 'estimate', value: '5025' }, records: [podRecord('a'), podRecord('b')] });
    });
    await waitFor(() => expect(countOf(result.current, 'pods')).toEqual({ value: 5025, approximate: true }));

    // The collection completes: the count is the number of its rows, exact.
    act(() => {
      fake.answer(collection as NonNullable<typeof collection>, { count: { kind: 'exact', value: '3' }, records: [podRecord('a'), podRecord('b'), podRecord('c')] });
    });
    expect(countOf(result.current, 'pods')).toBe(3);

    fake.drain();
    expect(fake.counts().map((read) => read.type)).not.toContain(PODS?.type);

    // The list goes (its tab is closed): the number it said stays as the sidebar's own answer, drawn at once and not read again until it is due.
    list.unmount();
    expect(countOf(result.current, 'pods')).toBe(3);
    expect(fake.pending(isCount)).toEqual([]);
  });

  it('cancels a read of the kind that was in flight when its list opened', () => {
    const { result } = mount(context(['workloads']));
    expect(fake.pending(isCount).map((read) => read.type)).toContain(PODS?.type);

    renderHook((props: ContextV1) => pods.usePage(props), { initialProps: page });

    expect(fake.cancelled().map((read) => read.type)).toEqual([PODS?.type]);
    fake.drain();
    expect(fake.counts().filter((read) => read.type === PODS?.type)).toHaveLength(1);
    expect(countOf(result.current, 'pods')).toBeNull();
  });

  // The list and the sidebar of one connection read one choice (the host hands both the same `scope`), and the open list's count is of the namespaces it reads.
  describe('with a choice of namespaces', () => {
    const chosen = (...values: readonly string[]): ContextV1['scope'] => [{ dimension: 'namespace', match: 'oneOf', values }];
    const podIn = (name: string, namespace: string) => hostRecord({ metadata: { name, namespace }, status: { phase: 'Running' } }, `row:${namespace}/${name}`);
    const names = (count: number) => Array.from({ length: count }, (_, index) => `ns-${String(index)}`);

    it('draws the open list\'s count of the namespaces it reads, from its own reads, and reads no count of that kind', async () => {
      renderHook((props: ContextV1) => pods.usePage(props), { initialProps: { ...page, scope: chosen('a', 'b') } });
      const { result } = mount({ ...context(['workloads']), scope: chosen('a', 'b') });
      const collection = listReads().find((read) => read.collection);
      expect(collection?.namespaces).toEqual(['a', 'b']);

      act(() => {
        fake.answer(collection as NonNullable<typeof collection>, { count: { kind: 'exact', value: '3' }, records: [podIn('x', 'a'), podIn('y', 'b'), podIn('z', 'a')] });
      });

      await waitFor(() => expect(countOf(result.current, 'pods')).toBe(3));
      fake.drain();
      expect(fake.counts().map((read) => read.type)).not.toContain(PODS?.type);
    });

    it('does not take the count of a list of other namespaces for its own: it reads what it is told to', () => {
      renderHook((props: ContextV1) => pods.usePage(props), { initialProps: { ...page, scope: chosen('a', 'b') } });
      const { result } = mount({ ...context(['workloads']), scope: chosen('c') });
      const collection = listReads().find((read) => read.collection);

      act(() => {
        fake.answer(collection as NonNullable<typeof collection>, { count: { kind: 'exact', value: '3' }, records: [podIn('x', 'a'), podIn('y', 'b'), podIn('z', 'a')] });
      });
      fake.drain();

      expect(countOf(result.current, 'pods')).toBe(1);
      expect(fake.counts().filter((read) => read.type === PODS?.type).map((read) => read.namespaces)).toEqual([['c']]);
    });

    it('draws the count of the rows the list keeps above the cap, where its one source reads every namespace, and never the first page\'s count, which is of all of them', async () => {
      const above = names(MAX_NAMESPACE_READS + 1);
      renderHook((props: ContextV1) => pods.usePage(props), { initialProps: { ...page, scope: chosen(...above) } });
      const { result } = mount({ ...context(['workloads']), scope: chosen(...above) });
      const collection = listReads().find((read) => read.collection);
      const first = listReads().find((read) => !read.collection);
      expect(collection?.namespaces).toBeUndefined();

      act(() => {
        fake.answer(first as NonNullable<typeof first>, { count: { kind: 'estimate', value: '5025' }, records: [podIn('x', above[0] ?? ''), podIn('y', 'elsewhere')] });
      });
      expect(countOf(result.current, 'pods')).toBeNull();

      act(() => {
        fake.answer(collection as NonNullable<typeof collection>, { count: { kind: 'exact', value: '4' }, records: [podIn('x', above[0] ?? ''), podIn('y', 'elsewhere'), podIn('z', above[5] ?? ''), podIn('w', 'elsewhere')] });
      });

      await waitFor(() => expect(countOf(result.current, 'pods')).toBe(2));
      fake.drain();
      expect(fake.counts().map((read) => read.type)).not.toContain(PODS?.type);
    });
  });
});

describe('useSidebarNodes: on a page of the landing', () => {
  const MIX = [
    connectionOf('alpha', 'connected'),
    connectionOf('beta', 'unauthorized', { reason: 'The connection needs you to sign in.' }),
    connectionOf('gamma', 'disconnected'),
  ];

  it('answers the navigator and not the skeleton, reads no connection, follows what the host says of the connections, starts its group of the connections open, and carries the facets of the page on screen (its route\'s parameters) to the entries of the states, so that the entry that is the page on screen has the page\'s very parameters', () => {
    const host = hostOf(viewOf(...MIX));
    const { result, rerender } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));

    // Which connection is read for is none: nothing is counted, though the plugin has a first connection that a page of a connection would read.
    expect(fake.reads).toEqual([]);
    expect(hooks.useConnectionReadiness).not.toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));

    const nodes = result.current ?? [];
    // The settings of one connection are read in no connection either: its sidebar is the same navigator.
    expect(mount(context([], undefined, 'kubernetes', 'connection-settings', { id: 'alpha' }, host.connections)).result.current?.map((node) => node.id)).toEqual(nodes.map((node) => node.id));
    expect(nodes.map((node) => [node.id, node.label, node.count])).toEqual([
      ['landing', 'Kubernetes', undefined],
      ['connections-all', 'All connections', 3],
      ['connections-connected', 'Connected', 1],
      ['connections-attention', 'Needs attention', 1],
      ['connection-list', 'Connections', 3],
    ]);
    // A leaf that opens the page with a parameter is the page and its parameters; the host's word for a connection that needs a look is its badge; the group of the connections says that it starts open.
    expect(nodes.slice(1, 4).map((node) => [node.page, node.params])).toEqual([['connections', {}], ['connections', { state: 'connected' }], ['connections', { state: 'attention' }]]);
    expect(nodes[4]).toMatchObject({ expanded: true });
    const alpha = nodes[4]?.children?.[0];
    const beta = nodes[4]?.children?.[1];
    expect(alpha).toMatchObject({ label: 'alpha', connection: 'alpha' });
    expect(alpha).not.toHaveProperty('status');
    expect(beta?.status).toEqual({ role: 'attention', label: 'Needs sign-in' });

    // A state that changes is a new answer; one the page of a connection would not see.
    act(() => {
      host.set(viewOf(...MIX.map((connection) => (connection.key === 'gamma' ? connectionOf('gamma', 'connected') : connection))));
    });
    expect(result.current?.[2]?.count).toBe(2);

    // The page on screen has a state and two platforms chosen: every entry of a state opens the page with those platforms kept, and the one for its state has the route's very parameters.
    const chosen = { state: 'attention', platform: 'EKS,kind' };
    rerender(context([], undefined, 'kubernetes', 'connections', chosen, host.connections));
    expect(result.current?.slice(1, 4).map((node) => node.params)).toEqual([{ platform: 'EKS,kind' }, { state: 'connected', platform: 'EKS,kind' }, chosen]);
  });

  it('has Recent and Pinned after All connections, in the mock\'s order, each with how many connections it holds, only while it holds one or the page is at it; each opens the page with its scope and keeps the facets', async () => {
    const host = hostOf(viewOf(...MIX));
    const ids = (nodes: readonly SidebarNodeV1[] | undefined) => (nodes ?? []).map((node) => node.id);
    const WITHOUT = ['landing', 'connections-all', 'connections-connected', 'connections-attention', 'connection-list'];
    expect(ids(mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections)).result.current)).toEqual(WITHOUT);
    cleanup();

    saved.data = diskOf({ version: 1, pins: ['beta', 'away'] }).window();
    saved.recent = diskOf({ version: 1, entries: [{ key: 'gamma', at: 20 }, { key: 'alpha', at: 10 }, { key: 'away', at: 30 }] }).window();
    const { result, rerender } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    // Nothing is held until the saved data has been read: the entries are not drawn before it.
    expect(ids(result.current)).toEqual(WITHOUT);
    await act(async () => {
      await Promise.resolve();
    });
    const nodes = result.current ?? [];
    expect(nodes.map((node) => [node.id, node.label, node.icon, node.count, node.params])).toEqual([
      ['landing', 'Kubernetes', 'boxes', undefined, undefined],
      ['connections-all', 'All connections', 'server', 3, {}],
      ['connections-recent', 'Recent', 'history', 2, { state: 'recent' }],
      ['connections-pinned', 'Pinned', 'pin', 1, { state: 'pinned' }],
      ['connections-connected', 'Connected', 'plug', 1, { state: 'connected' }],
      ['connections-attention', 'Needs attention', 'triangle-alert', 1, { state: 'attention' }],
      ['connection-list', 'Connections', 'server', 3, undefined],
    ]);
    expect(nodes.filter((node) => node.params !== undefined).every((node) => node.page === 'connections')).toBe(true);

    // The page is at Pinned with a platform chosen: every entry keeps the platform, and the one for its scope has the route's very parameters.
    const chosen = { state: 'pinned', platform: 'EKS' };
    rerender(context([], undefined, 'kubernetes', 'connections', chosen, host.connections));
    expect(result.current?.filter((node) => node.params !== undefined).map((node) => node.params)).toEqual([
      { platform: 'EKS' },
      { state: 'recent', platform: 'EKS' },
      chosen,
      { state: 'connected', platform: 'EKS' },
      { state: 'attention', platform: 'EKS' },
    ]);

    // A scope that holds nothing has no entry, unless the page is at it: then it is there with its count, and the other, which the page is not at, is not.
    cleanup();
    saved.data = diskOf().window();
    saved.recent = diskOf().window();
    const empty = mount(context([], undefined, 'kubernetes', 'connections', { state: 'recent' }, host.connections));
    await act(async () => {
      await Promise.resolve();
    });
    expect(empty.result.current?.map((node) => [node.id, node.count])).toEqual([
      ['landing', undefined],
      ['connections-all', 3],
      ['connections-recent', 0],
      ['connections-connected', 1],
      ['connections-attention', 1],
      ['connection-list', 3],
    ]);
  });

  it('has a Folders group between the states and the connections, an entry in it for each folder this build reads with how many of the listed connections it holds, which opens the page at that folder and keeps the facets; the entries of the states leave the folder', async () => {
    const host = hostOf(viewOf(...MIX));
    saved.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'beta', 'away'], color: 'red', icon: 'shield' }, 'broken', { id: 'f2', name: 'Empty', members: [] }] }).window();
    const { result, rerender } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    await act(async () => {
      await Promise.resolve();
    });
    const group = () => result.current?.find((node) => node.id === 'connections-folders');
    expect(result.current?.map((node) => node.id).slice(-3)).toEqual(['connections-attention', 'connections-folders', 'connection-list']);
    expect(group()).toMatchObject({ label: 'Folders', icon: 'folder', expanded: true });
    expect(group()?.children?.map((leaf) => [leaf.label, leaf.count, leaf.page, leaf.params])).toEqual([['Production', 2, 'connections', { folder: 'f1' }], ['Empty', 0, 'connections', { folder: 'f2' }]]);
    // The entry wears the folder's icon and color, and the folder icon and no color where it has none.
    expect(group()?.children?.map((leaf) => [leaf.icon, leaf.tone])).toEqual([['shield', 'red'], ['folder', undefined]]);
    // And it is drawn as the host's visual store draws the folder (`folder:` key): what a pack or a rule of the person's says of it wins over the icon and the color, which stand until it says.
    expect(group()?.children?.map((leaf) => leaf.visual)).toEqual(['folder:kubernetes/f1', 'folder:kubernetes/f2']);

    // At a folder with a platform chosen: its entry has the route's very parameters, and the entries of the states leave the folder and keep the platform.
    rerender(context([], undefined, 'kubernetes', 'connections', { folder: 'f1', platform: 'EKS' }, host.connections));
    expect(group()?.children?.[0]?.params).toEqual({ folder: 'f1', platform: 'EKS' });
    expect(result.current?.slice(1, 4).map((node) => node.params)).toEqual([{ platform: 'EKS' }, { state: 'connected', platform: 'EKS' }, { state: 'attention', platform: 'EKS' }]);

    // At a state with a platform chosen, the folder's entry leaves the state and keeps the platform.
    rerender(context([], undefined, 'kubernetes', 'connections', { state: 'connected', platform: 'EKS' }, host.connections));
    expect(group()?.children?.[0]?.params).toEqual({ folder: 'f1', platform: 'EKS' });
  });

  it('has a Saved views group after the Folders, an entry in it for each view this build reads, which opens the page at the view\'s own parameters (the ones this build reads of them) and its id, so that the entry that is the page on screen is the view applied; the entries of the states leave the view and keep the rest of the page', async () => {
    const host = hostOf(viewOf(...MIX));
    saved.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Production', members: [] }] }).window();
    const mine = { state: 'attention', folder: 'f1', search: 'prod', platform: 'EKS', presentation: 'cards', sort: 'status:descending' };
    saved.views = diskOf({ version: 1, views: [{ id: 'v1', name: 'EKS attention', ...mine, later: 'x' }, 'broken', { id: 'v2', name: 'Plain', state: 'bogus', presentation: 'debug', sort: 'bogus' }] }).window();
    const { result, rerender } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    await act(async () => {
      await Promise.resolve();
    });
    const group = () => result.current?.find((node) => node.id === 'connections-views');
    expect(result.current?.map((node) => node.id).slice(-3)).toEqual(['connections-folders', 'connections-views', 'connection-list']);
    expect(group()).toMatchObject({ label: 'Saved views', icon: 'bookmark', expanded: true });
    expect(group()?.children?.map((leaf) => [leaf.label, leaf.page, leaf.params])).toEqual([['EKS attention', 'connections', { ...mine, view: 'v1' }], ['Plain', 'connections', { view: 'v2' }]]);

    // The entries of the states leave the view and keep what else the page has.
    rerender(context([], undefined, 'kubernetes', 'connections', { ...mine, view: 'v1' }, host.connections));
    expect(result.current?.find((node) => node.id === 'connections-connected')?.params).toEqual({ state: 'connected', search: 'prod', platform: 'EKS', presentation: 'cards', sort: 'status:descending' });
  });

  it('lists the folders and the saved views in the order the person put them in, not by name, and follows a move made in another window with no reload', async () => {
    const host = hostOf(viewOf(...MIX));
    const filed = diskOf({ version: 1, folders: [{ id: 'f1', name: 'Production', members: [] }, 'broken', { id: 'f2', name: 'Alpha', members: [] }, { id: 'f3', name: 'Beta', members: [] }] });
    const shelf = diskOf({ version: 1, views: [{ id: 'v1', name: 'Plain' }, { id: 'v2', name: 'EKS attention' }] });
    [saved.folders, saved.views] = [filed.window(), shelf.window()];
    const { result } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    await act(async () => {
      await Promise.resolve();
    });
    const labels = () => ['connections-folders', 'connections-views'].map((id) => result.current?.find((node) => node.id === id)?.children?.map((leaf) => leaf.label));
    expect(labels()).toEqual([['Production', 'Alpha', 'Beta'], ['Plain', 'EKS attention']]);
    await act(async () => {
      await changeFolders(filed.window(), moveFolder('f3', 'up', 'f1'));
      await changeViews(shelf.window(), moveView('v2', 'up', 'v1'));
    });
    expect(labels()).toEqual([['Beta', 'Production', 'Alpha'], ['EKS attention', 'Plain']]);
  });

  it('counts in a folder the connections its rules say as well as the ones put there by hand: one whose platform is not known is counted by no rule, a negative one too', async () => {
    const host = hostOf(viewOf(connectionOf('alpha', 'connected', { labels: { 'kubernetes.platform': 'eks' } }), connectionOf('beta', 'disconnected', { labels: { 'kubernetes.platform': 'gke' } }), connectionOf('gamma', 'disconnected')));
    saved.folders = diskOf({ version: 1, folders: [{ id: 'f1', name: 'EKS', members: ['gamma'], rules: { mode: 'all', items: [{ field: 'platform', op: 'equals', value: 'EKS' }] } }, { id: 'f2', name: 'Not GKE', members: [], rules: { mode: 'all', items: [{ field: 'platform', op: 'not-equals', value: 'GKE' }] } }] }).window();
    const { result } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current?.find((node) => node.id === 'connections-folders')?.children?.map((leaf) => [leaf.label, leaf.count])).toEqual([['EKS', 2], ['Not GKE', 1]]);
  });

  it('counts a folder by a tag rule only once the tags are read: before that, and while they cannot be read, no rule puts a connection in, a negative one too', async () => {
    const host = hostOf(viewOf(connectionOf('alpha', 'connected'), connectionOf('beta', 'disconnected')));
    const tagged = (id: string, op: string) => ({ id, name: id, members: [], rules: { mode: 'all', items: [{ field: 'tag', op, value: 'prod' }] } });
    saved.folders = diskOf({ version: 1, folders: [tagged('has', 'contains'), tagged('lacks', 'not-contains')] }).window();
    const tags = diskOf({ version: 1, entries: { alpha: { tags: ['prod'] } } });
    const counts = async (identities: runtime.PluginData) => {
      saved.identities = identities;
      const { result } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
      await act(async () => {
        await Promise.resolve();
      });
      return result.current?.find((node) => node.id === 'connections-folders')?.children?.map((leaf) => [leaf.label, leaf.count]);
    };
    expect(await counts({ ...tags.window(), subscribe: () => () => undefined })).toEqual([['has', 0], ['lacks', 0]]);
    expect(await counts(diskOf({ version: 2, entries: {} }).window())).toEqual([['has', 0], ['lacks', 0]]);
    expect(await counts(tags.window())).toEqual([['has', 1], ['lacks', 1]]);
  });

  it('makes the rows once for the connections and what the person did, not at each state of the page', async () => {
    const host = hostOf(viewOf(...MIX));
    const { rerender } = mount(context([], undefined, 'kubernetes', 'connections', {}, host.connections));
    vi.mocked(model.rowsOf).mockClear();
    rerender(context([], undefined, 'kubernetes', 'connections', { state: 'connected' }, host.connections));
    expect(model.rowsOf).not.toHaveBeenCalled();
  });

  it('reads what the person pinned, filed, saved as a view, opened and gave a color for the navigator only: a page of a connection subscribes to none of it, so that a change made in another window draws nothing there, and the landing subscribes to each once', async () => {
    const organization = diskOf({ version: 1, pins: ['alpha'] }).window();
    const recent = diskOf({ version: 1, entries: [{ key: 'alpha', at: 5 }] }).window();
    const identities = diskOf({ version: 1, entries: { alpha: { color: 'red' } } }).window();
    const folders = diskOf({ version: 1, folders: [] }).window();
    const views = diskOf({ version: 1, views: [] }).window();
    const subscribed = [vi.spyOn(organization, 'subscribe'), vi.spyOn(recent, 'subscribe'), vi.spyOn(identities, 'subscribe'), vi.spyOn(folders, 'subscribe'), vi.spyOn(views, 'subscribe')];
    saved.data = organization;
    saved.recent = recent;
    saved.identities = identities;
    saved.folders = folders;
    saved.views = views;

    const { rerender } = mount(context(['workloads']));
    await act(async () => {
      await Promise.resolve();
    });
    expect(subscribed.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);

    rerender(context([], undefined, 'kubernetes', 'connections', {}, hostOf(viewOf(...MIX)).connections));
    await act(async () => {
      await Promise.resolve();
    });
    expect(subscribed.map((spy) => spy.mock.calls.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it('draws a connection\'s row in the color the person gave its avatar (the tone the tile has on the pages), and in the hue of its name where they gave none or gave one this build does not know', async () => {
    saved.identities = diskOf({ version: 1, entries: { alpha: { color: 'red', tags: ['prod'] }, beta: { color: 'magenta' }, away: { color: 'green' } } }).window();
    const { result } = mount(context([], undefined, 'kubernetes', 'connections', {}, hostOf(viewOf(...MIX)).connections));
    expect(result.current?.at(-1)?.children?.map((leaf) => leaf.tone)).toEqual([avatarColorOf('alpha'), avatarColorOf('beta'), avatarColorOf('gamma')]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current?.at(-1)?.children?.map((leaf) => [leaf.label, leaf.tone])).toEqual([['alpha', 'red'], ['beta', avatarColorOf('beta')], ['gamma', avatarColorOf('gamma')]]);
  });

  it('draws each connection\'s row as the host\'s visual store draws the connection (`conn:` key of the plugin it is installed under), whatever the color and the glyph that stand until it says', () => {
    const { result } = mount(context([], undefined, 'kubernetes', 'connections', {}, hostOf(viewOf(...MIX)).connections));
    const leaves = result.current?.at(-1)?.children ?? [];
    expect(leaves.map((leaf) => [leaf.connection, leaf.visual, leaf.icon])).toEqual([
      ['alpha', 'conn:kubernetes/alpha', 'server'],
      ['beta', 'conn:kubernetes/beta', 'server'],
      ['gamma', 'conn:kubernetes/gamma', 'server'],
    ]);
  });
});
