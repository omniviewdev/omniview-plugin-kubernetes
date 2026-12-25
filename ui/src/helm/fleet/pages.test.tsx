import { LinkProvider, MenuHost, type LinkTarget } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionsViewV1, ConnectionV1, CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue, valueToJSON, type DataState } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { useHolding } from '../held';
import { listOf } from '../releases';

import { forgetClusters } from './clusters';
import { fleetPages } from './pages';

// What a person reads of all clusters, and above all what the pages do not do: connect one.

type Row = Readonly<Record<string, unknown>>;
type Asked = { readonly connection: string; readonly type: string; readonly representation: string };
const host = vi.hoisted(() => ({
  asked: [] as Asked[], calls: [] as { action: string; charts: unknown; connection: string }[], runs: [] as string[],
  rows: {} as Record<string, Row[]>, phase: {} as Record<string, Partial<DataState>>, sources: [] as Row[], saved: undefined as unknown, revision: 0, store: undefined as unknown, snapshot: { phase: 'ready', value: undefined as unknown, revision: '0' }, kube: {} as Record<string, string>, savedBy: new Set<() => void>(), refreshing: false, records: new Map<string, unknown>(),
}));
const now = '2026-12-24T12:00:00.000Z';
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding(binding: Asked | undefined) {
    if (!binding) return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined };
    host.asked.push(binding);
    const { connection, type } = binding, bodies = type === 'helm:releases' ? host.rows[connection] ?? [] : [], key = JSON.stringify([binding, bodies]);
    // As in a window, the data is one object until the host answers again.
    if (!host.records.has(key)) host.records.set(key, bodies.map(body => {
      const metadata = body.metadata as { name: string; namespace: string } | undefined, id = metadata?.name ?? String(body.name);
      return { key: `${connection}/${id}`, addressKey: id, targetId: 'one', route: { connection }, record: { reference: { address: { provider: 'kubernetes', authority: 'a', type, id, scope: [metadata ? { dimension: 'namespace', value: metadata.namespace } : { dimension: 'domain', value: 'helm-client' }] } }, ...tellBody(jsonToValue(body as never)) } };
    }));
    return { data: host.records.get(key), generation: 1, refresh: async () => undefined, state: { phase: 'ready', coverage: 'complete', freshness: 'live', asOf: Date.parse(now), ...(type === 'helm:releases' ? host.phase[connection] : {}) } };
  },
  // The plugin's own saved data, as one window holds it.
  pluginData: () => host.store ??= {
    subscribe: (listener: () => void) => { host.savedBy.add(listener); return () => { host.savedBy.delete(listener); }; }, getSnapshot: () => host.snapshot.value === host.saved ? host.snapshot : host.snapshot = { phase: 'ready', value: host.saved, revision: String(host.revision) },
    refresh: async () => undefined, swap: async (_: string, value: unknown) => { host.saved = value; host.revision += 1; for (const listener of host.savedBy) listener(); return { kind: 'swapped' }; },
  },
  useConnectionMetadata: ({ connectionID }: { connectionID?: string }) => {
    const value = host.kube[connectionID ?? ''];
    return { supported: true, transportAvailable: true, isLoading: false, error: undefined, snapshot: value ? { active: true, refreshing: false, entries: { 'kubernetes.server.version': { state: 'current', value } } } : undefined };
  },
  useConnections: () => ({ connections: { data: [], isPending: false } }),
  useConnectionReadiness: () => { throw new Error('a page of all clusters watches no single connection'); },
  useResolvedResourceTarget: ({ route, type, enabled }: { route: { connection: string }; type: string; enabled: boolean }) => {
    const key = `target ${route.connection} ${type}`;
    if (!host.records.has(key)) host.records.set(key, { targetId: 'one', target: { route, provider: 'kubernetes', authority: 'a', type, scope: [], representation: '' } });
    return { data: enabled ? host.records.get(key) : undefined, error: null };
  },
  callAction: async ({ request: { action, input, route } }: { request: { action: string; input: never; route: { connection: string } } }) => {
    if (action === 'helm.source.progress') return jsonToValue({ running: false, total: 0, waiting: 0, sources: {} });
    host.calls.push({ action, connection: route.connection, charts: (valueToJSON(input) as { charts: unknown }).charts });
    return jsonToValue({ sources: host.sources } as never);
  },
  runAction: async ({ request: { action, input } }: { request: { action: string; input: never } }) => { host.runs.push(`${action} ${JSON.stringify(valueToJSON(input))}`); return { status: 'ok', value: jsonToValue({}) }; },
}));

const release = (name: string, more: Row = {}): Row => ({ metadata: { name, namespace: 'shop' }, revision: 3, status: 'deployed', chart: 'web', chartVersion: '1.0.0', appVersion: '7', updated: '2026-12-24T10:00:00Z', payload: 'read', ...more });
const words = { connected: 'Connected', disconnected: 'Disconnected', unauthorized: 'Needs sign-in', unreachable: 'Not responding' } as const;
const connection = (key: string, state: keyof typeof words): ConnectionV1 => ({ key, name: key, labels: {}, state, word: words[state], role: state === 'connected' ? 'healthy' : 'attention' });
function connectionsOf(...first: readonly ConnectionV1[]) {
  let view: ConnectionsViewV1 = { loaded: true, failed: false, connections: first };
  const listeners = new Set<() => void>(), connected: string[] = [], opened: string[] = [];
  const handle = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => view, refresh: async () => undefined,
    connect: async (key: string) => { connected.push(key); return { ok: false as const, reason: 'No route to host' }; }, open: async (key: string) => { opened.push(key); return { ok: true as const }; },
  } as unknown as ConnectionsHostV1;
  return { handle, connected, opened, tell(...connections: readonly ConnectionV1[]) { act(() => { view = { ...view, connections }; for (const listener of listeners) listener(); }); settle(); } };
}
const followed: { target: LinkTarget; type: string }[] = [];
const links = {
  hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined,
  resources: { hrefOf: (resource: unknown) => `#${JSON.stringify(resource)}`, onOpen: (resource: never, { type }: { type: string }) => { followed.push({ target: { resource }, type }); } },
};
const settle = () => { act(() => { vi.advanceTimersByTime(300); }); };
const answers = async () => { for (let turn = 0; turn < 6; turn += 1) await act(async () => { await Promise.resolve(); }); };
function open(page: keyof typeof fleetPages, connections: ConnectionsHostV1, params: Record<string, string> = {}, beside: React.ReactNode = null) {
  const { Body } = fleetPages[page], setParams = vi.fn();
  const view = (given: Record<string, string>) => <LinkProvider handler={links}><MenuHost>{beside}<Body context={{ plugin: 'kubernetes', connections, setParams, route: { page, connection: undefined, params: given } } as unknown as CustomPageContextV1} /></MenuHost></LinkProvider>;
  const drawn = render(view(params));
  settle();
  return { ...drawn, setParams, with(next: Record<string, string>) { drawn.rerender(view(next)); settle(); } };
}
const said = () => (document.body.textContent ?? '').replaceAll('\u00a0', ' ');
const lines = () => screen.getAllByRole('row').slice(1).map(line => (line.textContent ?? '').replaceAll('\u00a0', ' '));
const unfold = (name: string, at = 0) => { fireEvent.click(screen.getAllByRole('button', { name })[at]); };
const releasesAsked = () => host.asked.filter(({ type }) => type === 'helm:releases');

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(now), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  forgetClusters();
  Object.assign(host, { kube: {}, saved: undefined, asked: [], calls: [], runs: [], phase: {}, sources: [], records: new Map(), rows: { eu: [release('checkout')], us: [release('checkout', { status: 'failed', chartVersion: '1.1.0' })], dev: [release('secret-of-dev')] } });
  followed.length = 0;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('reads the clusters that are connected and no other, and connects one only when a person says so', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'), connection('dev', 'disconnected'), connection('old', 'unauthorized'));
  open('helm-all-releases', connections.handle);
  expect(new Set(releasesAsked().map(item => item.connection))).toEqual(new Set(['eu', 'us']));
  // The plain list: it follows no workload.
  expect(new Set(releasesAsked().map(item => item.representation))).toEqual(new Set(['helm.release']));
  expect(lines().map(line => /us|eu/.exec(line)?.[0])).toEqual(['us', 'eu']);
  expect([connections.connected, connections.opened]).toEqual([[], []]);

  fireEvent.click(screen.getByRole('button', { name: '1 needs sign-in · 1 not connected' }));
  expect(said()).toContain('Not connected');
  expect(within(screen.getByRole('list', { name: 'Not connected' })).getByText('Needs sign-in')).toBeTruthy();
  expect(connections.connected).toEqual([]);
  fireEvent.click(within(screen.getByRole('list', { name: 'Not connected' })).getAllByRole('button', { name: 'Connect' })[0]);
  await answers();
  expect(connections.connected).toEqual(['dev']);
  expect(said()).toContain('No route to host');
  expect(new Set(releasesAsked().map(item => item.connection))).toEqual(new Set(['eu', 'us']));
});

it('keeps the last rows of a cluster that went away with their age, until the login is gone', () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-all-releases', connections.handle);
  act(() => { vi.advanceTimersByTime(20 * 60_000); });
  connections.tell(connection('eu', 'connected'), connection('us', 'unreachable'));
  const old = lines().find(line => line.includes('Lost contact'));
  expect(old).toContain('us · Lost contact 20 min');
  expect(old).toContain('Was Failed');
  connections.tell(connection('eu', 'connected'), connection('us', 'unauthorized'));
  expect(lines()).toHaveLength(1);
  connections.tell(connection('eu', 'connected'), connection('us', 'unreachable'));
  expect(lines()).toHaveLength(1);
});

it('says that no cluster is connected in Updates too, with the rows of before in memory', async () => {
  const connections = connectionsOf(connection('eu', 'connected'));
  open('helm-all-releases', connections.handle);
  cleanup();
  connections.tell(connection('eu', 'disconnected'));
  open('helm-updates', connections.handle);
  await answers();
  expect(said()).toContain('No connected clusters');
  expect(screen.getByRole('button', { name: 'Connect…' })).toBeTruthy();
});

it('forgets the rows of a cluster that refuses the read', () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-all-releases', connections.handle);
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  expect(lines()).toHaveLength(2);
  host.phase.us = { phase: 'denied' };
  connections.tell(connection('eu', 'connected'), connection('us', 'connected'));
  expect(lines()).toHaveLength(1);
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  expect(lines()).toHaveLength(1);
});

it('reads the list with the health where this window has it open already, and never beside it', () => {
  const list = listOf('kubernetes', 'eu', [])!, Holder = () => { useHolding(list, list); return null; };
  host.rows.eu = [release('checkout', { health: { state: 'known', value: { word: 'degraded', ready: 1, desired: 2, problem: true } } })];
  open('helm-all-releases', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, {}, <Holder />);
  const last = new Map(releasesAsked().map(item => [item.connection, item.representation]));
  expect([...last]).toEqual([['eu', 'helm.release.health'], ['us', 'helm.release']]);
  expect(said()).toContain('Degraded 1/2');
});

it('opens a release in its own cluster, by its link or by a press on its row', () => {
  open('helm-all-releases', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  const [, first, second] = screen.getAllByRole('row');
  fireEvent.click(within(first).getAllByRole('link')[0]);
  fireEvent.click(within(second).getByText('shop'));
  expect(followed.map(({ target }) => 'resource' in target ? [target.resource.connection, target.resource.reference.address.type, target.resource.reference.address.id] : [])).toEqual([['us', 'helm:releases', 'checkout'], ['eu', 'helm:releases', 'checkout']]);
});

it('says why there is nothing to show', () => {
  const nobody = open('helm-all-releases', connectionsOf(connection('dev', 'disconnected')).handle);
  expect(said()).toContain('No connected clusters');
  fireEvent.click(screen.getByRole('button', { name: 'Connect…' }));
  expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
  nobody.unmount();
  host.phase.eu = { phase: 'denied' };
  const refused = open('helm-all-releases', connectionsOf(connection('eu', 'connected')).handle);
  expect(said()).toContain('No access');
  expect(said()).not.toContain('No Helm releases');
  refused.unmount();
  host.phase = {};
  host.rows.eu = [];
  open('helm-all-releases', connectionsOf(connection('eu', 'connected')).handle);
  expect(said()).toContain('No Helm releases');
});

const lab: Row = { id: 'repo:lab', state: 'ready', address: 'https://lab.test', mark: 'mark-of-lab', fetched: '2026-12-22T12:00:00Z', installed: [] };
const found = (newest: string, step: string, more: Row = {}) => [{ at: 0, name: 'web', version: '1.0.0', newest, step, deprecated: false, has: true, listed: true, ...more }];
it('shows which cluster is behind in the versions of a chart', async () => {
  host.sources = [{ ...lab, installed: ['1.0.0', '1.1.0'].map((version, at) => ({ at, name: 'web', version, newest: '1.1.0', step: at ? 'current' : 'minor', deprecated: false, has: true, listed: true })) }];
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  // Before a source has both versions, nobody knows that they are of one chart.
  expect(document.body.innerHTML).not.toContain('behind');
  await answers();
  expect(screen.getByRole('button', { name: 'eu: web 1.0.0, behind 1.1.0' })).toBeTruthy();
  expect(document.body.innerHTML).toContain('eu: 1 chart behind');
  expect(document.body.innerHTML).not.toContain('us: 1 chart behind');
});

it('asks for each cluster with its own Kubernetes, and says where nothing newer fits', async () => {
  host.kube = { eu: 'v1.34.0', us: 'v1.41.0' };
  host.rows = { eu: [release('checkout')], us: [release('orders')] };
  host.sources = [{ ...lab, installed: [{ at: 0, name: 'web', version: '1.0.0', newest: '1.0.0', step: 'unfit', deprecated: false, has: true, listed: true }, { at: 1, name: 'web', version: '1.0.0', newest: '1.2.0', step: 'minor', deprecated: false, has: true, listed: true }] }];
  open('helm-updates', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  expect(host.calls.at(-1)?.charts).toEqual(['v1.34.0', 'v1.41.0'].map(kubeVersion => ({ name: 'web', version: '1.0.0', appVersion: '7', kubeVersion })));
  expect(lines()).toHaveLength(2);
  expect(lines().find(line => line.includes('1.2.0'))).toContain('Minor');
  expect(lines().find(line => !line.includes('1.2.0'))).toContain('Does not fit');
});

it('counts the lines of the updates in the footer, and has namespaces only beside releases', async () => {
  host.rows = { eu: [release('checkout'), release('orders')], us: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  open('helm-updates', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  expect(said()).toMatch(/1 group.*3 releases/);
  expect(screen.queryByRole('columnheader', { name: 'Namespace' })).toBeNull();
  unfold('web');
  expect(screen.getByRole('columnheader', { name: 'Namespace' })).toBeTruthy();
});

it('compares each chart once with all sources, through one cluster that is connected, and fetches nothing by itself', async () => {
  host.rows = { eu: [release('checkout'), release('orders')], us: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }, { id: 'oci:reg.test/charts', state: 'notListed', address: 'oci://reg.test/charts', installed: [] }];
  const page = open('helm-updates', connectionsOf(connection('dev', 'disconnected'), connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  expect(host.calls.filter(({ charts }) => (charts as unknown[]).length)).toEqual([{ action: 'helm.charts.newer', connection: 'eu', charts: [{ name: 'web', version: '1.0.0', appVersion: '7' }] }]);
  expect(host.runs).toEqual([]);
  expect(said()).toContain('3 updates');
  expect(said()).toContain('Index 2 days old');
  // One line for the chart, until it is unfolded.
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toMatch(/web.*1\.0\.0 → 1\.1\.0.*3 releases · 2 clusters.*Minor/);
  unfold('web');
  expect(lines()).toHaveLength(4);
  fireEvent.click(screen.getByRole('link', { name: 'Review upgrade of orders in eu to 1.1.0' }));
  expect(followed.map(({ target }) => 'resource' in target && [target.resource.connection, target.resource.reference.address.scope])).toEqual([['eu', [
    { dimension: 'namespace', value: 'shop' }, { dimension: 'source', value: 'repo:lab' }, { dimension: 'chart', value: 'web' }, { dimension: 'version', value: '1.1.0' }, { dimension: 'mark', value: 'mark-of-lab' }]]]);
  // What the update changes, in the pages about charts of a cluster that is connected.
  fireEvent.click(screen.getByRole('link', { name: 'Compare web 1.0.0 with 1.1.0' }));
  expect(followed.map(({ target }) => 'resource' in target && [target.resource.connection, target.resource.reference.address.type]).at(-1)).toEqual(['eu', 'helm:chart-page']);
  // A search shows what it found, also of a chart that was unfolded before it.
  page.with({ q: 'orders' });
  expect(lines()).toHaveLength(2);
  page.with({});
  expect(lines()).toHaveLength(4);
});

it('offers no upgrade from a source that may have another chart of the name, until the person chooses it for the release', async () => {
  host.rows = { eu: [release('checkout')], us: [release('checkout')] };
  const one = { ...lab, id: 'repo:one', address: 'https://one.test', installed: found('1.1.0', 'minor', { has: false, listed: false }) }, two = { ...lab, id: 'repo:two', address: 'https://two.test/charts', mark: 'mark-of-two', installed: found('4.0.0', 'major', { has: false, listed: false }) };
  host.sources = [one, two];
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  const page = open('helm-updates', connections.handle);
  await answers();
  expect(said()).toContain('0 updates · 2 source?');
  unfold('web');
  expect(screen.queryByRole('link', { name: /Review upgrade of/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /^Select/ })).toBeNull();

  // For one release of the two.
  fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('button', { name: 'Choose source' }));
  const sources = () => screen.getByRole('list', { name: 'Sources' });
  expect(within(sources()).queryByRole('link')).toBeNull();
  expect(sources().textContent.replaceAll('\u00a0', ' ')).toContain('Does not have 1.0.0');
  fireEvent.click(within(sources()).getByRole('button', { name: 'Use two' }));
  await answers();
  expect(host.saved).toEqual({ version: 1, entries: { eu: { 'shop/checkout': { chart: 'web', source: 'repo:two', mark: 'mark-of-two' } } } });
  expect(JSON.stringify(host.saved)).not.toContain('two.test');
  expect(said()).toContain('1 update · 1 major · 1 source?');
  page.unmount();

  // Another day.
  open('helm-updates', connections.handle);
  await answers();
  unfold('web');
  expect(screen.getByRole('link', { name: 'Review upgrade of checkout in eu to 4.0.0' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /checkout in us/ })).toBeNull();
  cleanup();

  // Another source took the name: it is not the one that was chosen, and the old choice can be forgotten.
  host.sources = [one, { ...two, mark: 'another' }];
  open('helm-updates', connections.handle);
  await answers();
  expect(said()).toContain('0 updates · 2 source?');
  unfold('web');
  expect(screen.queryByRole('link', { name: /Review upgrade of/ })).toBeNull();
  fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('button', { name: 'Choose source' }));
  fireEvent.click(screen.getByRole('button', { name: 'Forget choice' }));
  await answers();
  expect(host.saved).toEqual({ version: 1, entries: {} });
});

it('opens several reviews one by one', async () => {
  host.rows = { eu: [release('checkout')], us: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  open('helm-updates', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select 2 releases of web' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open 2 reviews…' }));
  expect(followed).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Open 2 in tabs' }));
  // As two middle presses, so each opens in a tab behind this one.
  expect(followed.map(({ target, type }) => ['resource' in target && target.resource.connection, type])).toEqual([['eu', 'auxclick'], ['us', 'auxclick']]);
});

it('tells an index that is not there from a chart that is nowhere', async () => {
  host.rows = { eu: [release('checkout')] };
  host.sources = [lab, { id: 'repo:two', state: 'notFetched', address: '', installed: [] }];
  open('helm-updates', connectionsOf(connection('eu', 'connected')).handle);
  await answers();
  expect(said()).toContain('1 of 2 sources without index');
  expect(lines()[0]).toContain('Unknown');
  expect(lines()[0]).not.toContain('Not found');
});

it('counts what is refused, what is lost and what is not connected apart, and is live only when all of it is', () => {
  host.phase.us = { phase: 'denied' };
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'), connection('dev', 'disconnected'));
  const list = open('helm-all-releases', connections.handle);
  expect(screen.getByRole('button', { name: '1 no access · 1 not connected' })).toBeTruthy();
  expect(said()).toContain('2 clusters');
  expect(said()).toContain('1 of 2 live');
  list.unmount();
  open('helm-versions', connections.handle);
  expect(screen.getByRole('columnheader', { name: /us · No access/ })).toBeTruthy();
  connections.tell(connection('eu', 'connected'));
  expect(said()).toMatch(/1 cluster.{0,3}Live/);
});
it('says that a cluster gave no answer where there never was a contact to lose', () => {
  open('helm-all-releases', connectionsOf(connection('eu', 'connected'), connection('us', 'unreachable')).handle);
  expect(screen.getByRole('button', { name: '1 no answer' })).toBeTruthy();
  expect(said()).not.toContain('ost contact');
});

it('is not live while it shows rows of a cluster that was lost', () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-all-releases', connections.handle);
  expect(said()).toMatch(/2 clusters.{0,3}Live/);
  connections.tell(connection('eu', 'connected'), connection('us', 'unreachable'));
  expect(said()).toContain('1 of 2 live');
  expect(screen.getByRole('button', { name: '1 lost contact' })).toBeTruthy();
});
it.each([
  ['left the list', []],
  ['came to name another cluster', [{ ...connection('us', 'disconnected'), labels: { 'kubeconfig.cluster': 'another' } }]],
  ['came to sign in as someone else', [{ ...connection('us', 'disconnected'), labels: { 'kubeconfig.user': 'another' } }]],
] as const)('keeps no rows of a connection that %s', (_, between) => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-all-releases', connections.handle);
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  expect(lines()).toHaveLength(2);
  connections.tell(connection('eu', 'connected'), ...between);
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  expect(lines()).toHaveLength(1);
});
it('keeps nothing of a login that was lost while no page was open', () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  const page = open('helm-all-releases', connections.handle);
  expect(lines()).toHaveLength(2);
  page.unmount();
  connections.tell(connection('eu', 'connected'), connection('us', 'unauthorized'));
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  open('helm-all-releases', connections.handle);
  expect(lines()).toHaveLength(1);
});
it('keeps the updates when a cluster before the one that carries the reads connects', async () => {
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  host.rows = { eu: [release('checkout')], dev: [release('checkout')] };
  const connections = connectionsOf(connection('dev', 'disconnected'), connection('eu', 'connected'));
  open('helm-updates', connections.handle);
  await answers();
  connections.tell(connection('dev', 'connected'), connection('eu', 'connected'));
  await answers();
  expect(new Set(host.calls.map(item => item.connection))).toEqual(new Set(['eu']));
});

it('fetches every index when a person asks, and compares again with the sources that were still read', async () => {
  host.rows = { eu: [release('checkout')] };
  host.sources = [{ ...lab, state: 'reading' }];
  open('helm-updates', connectionsOf(connection('eu', 'connected')).handle);
  await answers();
  expect(lines().join()).not.toContain('Minor');
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  act(() => { vi.advanceTimersByTime(700); });
  await answers();
  expect(said()).toContain('1 update');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh indexes' }));
  await answers();
  expect(host.runs).toEqual(['helm.source.refresh {}']);
});
