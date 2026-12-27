import type { PaneContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { helmPane, useHasPane } from './pane';
import { forgetTold } from './sidebar';
import { RELEASE_TYPE } from './releases';

const host = vi.hoisted(() => ({ data: [] as unknown[], asked: [] as unknown[], state: {} as object, pending: false, list: { loaded: true, failed: false, connections: [] as unknown[] }, listeners: new Set<() => void>(), chosen: { id: 'work' } as object, cluster: 'one', generation: 1, refresh: async () => undefined }));
vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding: (binding: unknown) => { if (binding !== undefined) host.asked.push(binding); return binding === undefined ? { data: undefined, generation: 0, state: { phase: 'idle' } } : { data: host.data, generation: host.generation, state: host.state, refresh: host.refresh }; },
}));
vi.mock('./host', async (original) => ({ ...await original<typeof import('./host')>(), useClusterIdentity: () => ({ state: 'last', id: host.cluster }), useChosenConnection: () => ({ chosen: host.pending ? undefined : host.chosen, named: 'work', pending: host.pending }) }));

const release = (name: string, status: string) => ({
  key: name, addressKey: name, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: 'a', type: RELEASE_TYPE, id: name, scope: [{ dimension: 'namespace', value: 'shop' }] } }, coverage: { kind: 'complete', paths: [] }, representation: { id: 'helm.release.index', revision: '1' },
    ...tellBody(jsonToValue({ metadata: { namespace: 'shop', name }, revision: 1, status })) },
});
const connections = { subscribe: (listener: () => void) => { host.listeners.add(listener); return () => { host.listeners.delete(listener); }; }, getSnapshot: () => host.list };
const tellList = () => { act(() => { for (const listener of host.listeners) listener(); }); };
const all = [release('a', 'failed'), release('b', 'failed'), release('c', 'pending-upgrade'), release('d', 'deployed')];
const context = (page: string, open: readonly string[]) => ({ plugin: 'kubernetes', route: { page, connection: ['landing', 'helm-all-releases', 'helm-versions', 'helm-updates', 'helm-charts', 'helm-chart', 'helm-sources'].includes(page) ? undefined : 'work', params: {} }, open, pane: 'helm', connections }) as unknown as PaneContextV1;
const tree = (page: string, open: readonly string[]) => renderHook(() => helmPane.useTree!(context(page, open))).result.current;
const nodes = (page: string, open: readonly string[]) => { const answer = tree(page, open); return answer.state === 'ready' ? answer.nodes : []; };
const header = (open: readonly string[]) => renderHook(() => helmPane.useHeader!(context('pods', open))).result.current;
const stands = (state: string, word: string) => { host.list = { loaded: true, failed: false, connections: [{ key: 'work', state, word }] }; tellList(); };
beforeEach(() => { forgetTold(); stands('connected', 'Connected'); host.asked = []; host.pending = false; host.state = { phase: 'ready', coverage: 'complete' }; host.data = all; host.chosen = { id: 'work' }; host.cluster = 'one'; host.generation = 1; host.refresh = async () => undefined; });
afterEach(cleanup);

it('has the releases of the open cluster, and the pages of all clusters also where none is open', () => {
  const all = nodes('pods', ['helm-cluster']), [cluster, ...others] = all;
  // The catalog of an open cluster is read in it, so that the tab, the tree and the install keep it.
  expect(all[2]).toMatchObject({ label: 'Charts', children: [{ label: 'Catalog', page: 'helm-cluster-charts' }, { label: 'Sources', page: 'helm-sources' }] });
  expect(others.map(({ label, children }) => [label, children?.map(item => item.label)])).toEqual([['Across clusters', ['All releases', 'Chart versions', 'Updates']], ['Charts', ['Catalog', 'Sources']]]);
  expect(cluster).toMatchObject({ label: 'This cluster', expanded: true });
  expect(cluster?.children?.map(({ label, count }) => [label, count])).toEqual([['Releases', 4], ['Needs attention', 2], ['Running', 1]]);
  host.asked = [];
  const outside = [others[0], { ...others[1], children: others[1]!.children!.map(entry => entry.label === 'Catalog' ? { ...entry, page: 'helm-charts' } : entry) }];
  for (const page of ['landing', 'helm-all-releases', 'helm-versions', 'helm-updates', 'helm-charts', 'helm-chart', 'helm-sources']) expect(tree(page, ['helm-cluster'])).toEqual({ state: 'ready', nodes: outside });
  // The plugin's first connection is never taken for one that a person opened.
  expect(host.asked).toEqual([]);
});

it('says why there is no tree, and never that there is nothing', () => {
  const opened = () => tree('pods', ['helm-cluster']);
  host.data = [];
  host.state = { phase: 'denied' };
  expect(opened()).toEqual({ state: 'unavailable', reason: 'no-access' });
  for (const [state, label] of [
    [{ phase: 'unavailable', error: { code: 'UNAVAILABLE' } }, 'Not responding'], [{ phase: 'unavailable', error: { code: 'TIMEOUT' } }, 'Not responding'],
    [{ phase: 'denied', error: { code: 'UNAUTHORIZED' } }, 'Login expired'], [{ phase: 'failed', error: { code: 'UNSUPPORTED' } }, 'Not supported'], [{ phase: 'failed' }, 'Read failed'],
    [{ phase: 'unavailable', error: { code: 'OWNER_UNAVAILABLE' } }, 'Plugin not running'], [{ phase: 'unavailable', error: { code: 'CERTIFICATE_ERROR' } }, 'Certificate problem'],
  ] as const) {
    host.state = state;
    expect(opened()).toMatchObject({ state: 'ready', nodes: [{ children: [{ label: 'Releases', count: null, status: { role: 'error', label } }] }, { label: 'Across clusters' }, { label: 'Charts' }] });
  }
  host.state = { phase: 'loading' };
  expect(opened()).toMatchObject({ state: 'ready', nodes: [{ children: [{ label: 'Releases', count: null }] }, { label: 'Across clusters' }, { label: 'Charts' }] });
  host.pending = true;
  expect(opened()).toEqual({ state: 'loading' });
  expect(tree('landing', [])).toMatchObject({ state: 'ready', nodes: [{ label: 'Across clusters' }, { label: 'Charts' }] });
});

it('keeps what it knew of a cluster that stopped answering, and says that it is old and why', () => {
  const { result, rerender } = renderHook(() => helmPane.useTree!(context('pods', ['helm-cluster'])));
  const drawn = () => { const answer = result.current; return answer.state === 'ready' ? answer.nodes[0]!.children!.map(({ label, count, status }) => [label, count, status?.label]) : answer; };
  expect(drawn()).toEqual([['Releases', 4, undefined], ['Needs attention', 2, undefined], ['Running', 1, undefined]]);
  const { data } = host;
  // The host can hold the rows of a silent cluster, or let go of them.
  for (const held of [data, undefined]) {
    host.state = { phase: 'unavailable', freshness: 'stale', error: { code: 'UNAVAILABLE' } };
    host.data = held as typeof data;
    rerender();
    expect(drawn()).toEqual([['Releases', { value: 4, approximate: true }, 'Not responding'], ['Needs attention', 2, undefined], ['Running', 1, undefined]]);
  }
  expect(header([])).toMatchObject({ status: { role: 'error', label: 'No answer' } });
  host.state = { phase: 'ready', coverage: 'complete' };
  host.data = data;
  rerender();
  expect(drawn()).toEqual([['Releases', 4, undefined], ['Needs attention', 2, undefined], ['Running', 1, undefined]]);
});

const known = [['Releases', { value: 4, approximate: true }], ['Needs attention', 2], ['Running', 1]] as const;
const told = (page = 'pods') => { const [cluster] = nodes(page, ['helm-cluster']); cleanup(); return cluster!.children!.map(({ label, count, status }) => [label, count, status?.label]); };
const head = () => { const { status } = header([]) ?? {}; cleanup(); return status && [status.role, status.label]; };
const silent = () => { host.state = { phase: 'idle' }; host.data = undefined as unknown as unknown[]; };

describe.each([
  ['a cluster that does not answer', 'unreachable', 'Not responding', 'No answer'],
  ['a certificate that is not trusted', 'certificate', 'Certificate problem', 'Certificate'],
  ['a start that failed', 'failed', 'Connection failed', 'Offline'],
])('during %s', (_, state, word, short) => {
  const old = known.map(([label, count]) => [label, count, label === 'Releases' ? word : undefined]);
  it('an open section keeps what it knew, with a sign that says why', () => {
    const { result, rerender } = renderHook(() => helmPane.useTree!(context('pods', ['helm-cluster'])));
    stands(state, word);
    silent();
    rerender();
    const answer = result.current;
    expect(answer.state === 'ready' && answer.nodes[0]!.children!.map(({ label, count, status }) => [label, count, status?.label])).toEqual(old);
  });
  it('a closed one says why in a word that fits', () => {
    told();
    stands(state, word);
    silent();
    expect(head()).toEqual(['error', short]);
    expect(short.length).toBeLessThanOrEqual(12);
  });
  it('one that is closed and opened again keeps it too, each time', () => {
    told();
    stands(state, word);
    silent();
    for (let opened = 0; opened < 2; opened += 1) {
      expect(told()).toEqual(old);
      head();
    }
  });
});

it('has no word for a connection that is on its way or that nobody opened', () => {
  host.state = { phase: 'idle' };
  host.data = undefined as unknown as unknown[];
  for (const state of ['connecting', 'disconnected']) {
    stands(state, 'Later');
    expect(nodes('pods', ['helm-cluster'])[0]!.children).toMatchObject([{ label: 'Releases', count: null }]);
    expect(nodes('pods', ['helm-cluster'])[0]!.children![0]!.status).toBeUndefined();
    expect(header([])?.status).toBeUndefined();
  }
});

describe('what may no longer be known is forgotten, and does not come back when the cluster goes silent', () => {
  const outage = () => { stands('unreachable', 'Not responding'); silent(); return told(); };
  const nothing = [['Releases', null, 'Not responding']];
  beforeEach(() => { told(); });

  it.each([
    ['the login ended', { phase: 'denied', error: { code: 'UNAUTHORIZED' } }], ['the right ended', { phase: 'denied', error: { code: 'FORBIDDEN' } }],
    ['another cluster answers', { phase: 'replaced' }], ['there is none', { phase: 'not-found' }],
  ])('the read says that %s', (_, state) => {
    host.state = state;
    host.data = undefined as unknown as unknown[];
    const now = tree('pods', ['helm-cluster']);
    cleanup();
    expect(JSON.stringify(now)).not.toContain('Needs attention');
    expect(outage()).toEqual(nothing);
  });
  it.each([
    ['disconnected', 'Disconnected'], ['unauthorized', 'Needs sign-in'], ['forbidden', 'Access denied'],
  ])('the connection is %s, seen while the section is open, closed or not there', (state, word) => {
    const open = renderHook(() => helmPane.useTree!(context('pods', ['helm-cluster'])));
    stands(state, word);
    silent();
    open.rerender();
    expect(JSON.stringify(open.result.current)).not.toContain('Needs attention');
    stands('unreachable', 'Not responding');
    open.rerender();
    expect(JSON.stringify(open.result.current)).not.toContain('Needs attention');
    cleanup();
    expect(outage()).toEqual(nothing);
    stands('connected', 'Connected');
    host.state = { phase: 'ready', coverage: 'complete' };
    host.data = all;
    told();
    // Nobody draws the section now. The window's list says it all the same.
    stands(state, word);
    expect(outage()).toEqual(nothing);
  });
  it('the connection is not listed any more', () => {
    host.list = { ...host.list, connections: [] };
    tellList();
    expect(outage()).toEqual(nothing);
  });
  it('the connection has another context, server or login', () => {
    host.chosen = { id: 'work', data: { context: 'other' } };
    expect(outage()).toEqual(nothing);
    host.chosen = { id: 'work' };
    expect(outage()).toEqual(nothing);
  });
  it('another cluster stands behind it', () => {
    host.cluster = 'two';
    expect(outage()).toEqual(nothing);
  });
  it('a closed section learns it from the names that it counts', () => {
    host.state = { phase: 'denied', error: { code: 'UNAUTHORIZED' } };
    host.data = undefined as unknown as unknown[];
    head();
    expect(outage()).toEqual(nothing);
  });
});

it.each(['partial', 'unknown'])('gives no number to an empty answer that is not whole (%s)', coverage => {
  host.state = { phase: 'ready', coverage };
  host.data = [];
  expect(told()[0]).toEqual(['Releases', null, undefined]);
});

it('reads again when the list says later than the read that the connection is back', () => {
  stands('disconnected', 'Disconnected');
  const { result, rerender } = renderHook(() => helmPane.useTree!(context('pods', ['helm-cluster'])));
  const count = () => result.current.state === 'ready' && result.current.nodes[0]!.children![0]!.count;
  const refresh = vi.fn(async () => { host.generation += 1; });
  host.refresh = refresh;
  // The new read has answered, and the list still says that there is no connection.
  host.generation = 2;
  rerender();
  expect(refresh).not.toHaveBeenCalled();
  stands('connected', 'Connected');
  rerender();
  expect(refresh).toHaveBeenCalledTimes(1);
  rerender();
  expect(count()).toBe(4);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('gives each entry an id of its own in the tree', () => {
  const ids = (list: ReturnType<typeof nodes>): readonly string[] => list.flatMap(({ id, children }) => [id, ...ids(children ?? [])]);
  const all = ids(nodes('pods', ['helm-cluster']));
  expect(all.length).toBeGreaterThan(4);
  expect(new Set(all).size).toBe(all.length);
});

it('says while it is closed what needs a look, and that the health is not in it', () => {
  expect(header([])).toMatchObject({ status: { role: 'error', label: '2+ failed' } });
  host.data = [release('c', 'pending-upgrade')];
  expect(header([])).toMatchObject({ status: { role: 'progress', label: '1+ running' } });
  host.data = [];
  expect(header([])?.status).toBeUndefined();
});

it('leads to an install in the open cluster, and nowhere without one', () => {
  expect(header(['helm-cluster'])?.actions).toEqual([{ id: 'install', label: 'Install chart…', icon: 'plus', page: 'helm-install', connection: 'work' }]);
  expect(renderHook(() => helmPane.useHeader!(context('landing', []))).result.current).toBeUndefined();
});

it('asks once for the rows: the header leaves them to an open tree', () => {
  header(['helm-cluster']);
  expect(host.asked).toEqual([]);
  nodes('pods', []);
  expect(host.asked).toEqual([]);
});

it('knows a host with panes by its call of the header, so that the group of the main tree goes away', async () => {
  vi.resetModules();
  const fresh = await import('./pane');
  const seen = renderHook(() => fresh.useHasPane());
  expect(seen.result.current).toBe(false);
  renderHook(() => fresh.helmPane.useHeader!(context('pods', [])));
  expect(seen.result.current).toBe(true);
  expect(renderHook(() => useHasPane()).result.current).toBe(true);
});
