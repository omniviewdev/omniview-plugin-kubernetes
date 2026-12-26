import type { PaneContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { helmPane, useHasPane } from './pane';
import { RELEASE_TYPE } from './releases';

const host = vi.hoisted(() => ({ data: [] as unknown[], asked: [] as unknown[], state: {} as object, pending: false }));
vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding: (binding: unknown) => { if (binding !== undefined) host.asked.push(binding); return binding === undefined ? { data: undefined, generation: 0, state: { phase: 'idle' } } : { data: host.data, generation: 1, state: host.state }; },
}));
vi.mock('./host', async (original) => ({ ...await original<typeof import('./host')>(), useChosenConnection: () => ({ chosen: host.pending ? undefined : { id: 'work' }, named: 'work', pending: host.pending }) }));

const release = (name: string, status: string) => ({
  key: name, addressKey: name, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: 'a', type: RELEASE_TYPE, id: name, scope: [{ dimension: 'namespace', value: 'shop' }] } }, coverage: { kind: 'complete', paths: [] }, representation: { id: 'helm.release.index', revision: '1' },
    ...tellBody(jsonToValue({ metadata: { namespace: 'shop', name }, revision: 1, status })) },
});
const context = (page: string, open: readonly string[]) => ({ plugin: 'kubernetes', route: { page, connection: ['landing', 'helm-all-releases', 'helm-versions', 'helm-updates', 'helm-charts', 'helm-chart', 'helm-sources'].includes(page) ? undefined : 'work', params: {} }, open, pane: 'helm' }) as unknown as PaneContextV1;
const tree = (page: string, open: readonly string[]) => renderHook(() => helmPane.useTree!(context(page, open))).result.current;
const nodes = (page: string, open: readonly string[]) => { const answer = tree(page, open); return answer.state === 'ready' ? answer.nodes : []; };
const header = (open: readonly string[]) => renderHook(() => helmPane.useHeader!(context('pods', open))).result.current;
beforeEach(() => { host.asked = []; host.pending = false; host.state = { phase: 'ready', coverage: 'complete' }; host.data = [release('a', 'failed'), release('b', 'failed'), release('c', 'pending-upgrade'), release('d', 'deployed')]; });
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
  host.state = { phase: 'failed' };
  expect(opened()).toEqual({ state: 'unavailable', reason: 'failed' });
  host.state = { phase: 'loading' };
  expect(opened()).toMatchObject({ state: 'ready', nodes: [{ children: [{ label: 'Releases', count: null }] }, { label: 'Across clusters' }, { label: 'Charts' }] });
  host.pending = true;
  expect(opened()).toEqual({ state: 'loading' });
  expect(tree('landing', [])).toMatchObject({ state: 'ready', nodes: [{ label: 'Across clusters' }, { label: 'Charts' }] });
});

it('keeps the releases of a read that failed after it answered', () => {
  host.state = { phase: 'failed' };
  expect(nodes('pods', ['helm-cluster'])[0]?.children?.[0]).toMatchObject({ label: 'Releases' });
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
