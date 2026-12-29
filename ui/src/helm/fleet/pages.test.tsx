import { LinkProvider, Matrix, MenuHost, type LinkTarget } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionsViewV1, ConnectionV1, CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue, valueToJSON, type DataState } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within, renderHook } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { useHolding } from '../held';
import { listOf } from '../releases';
import { untiled } from '../tiles.testing';
import { chosenIn } from '../views/conditions';

import { textIn } from '../testing';

import { forgetClusters } from './clusters';
import { fleetPages as fleetPagesOf } from './pages';
import { useNewer, useOwnHolds } from './ownNewer';

const fleetPages = fleetPagesOf(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' }), objectLogo: () => undefined }));

// What a person reads of all clusters, and above all what the pages do not do: connect one.

type Row = Readonly<Record<string, unknown>>;
type Asked = { readonly connection: string; readonly type: string; readonly representation: string };
const host = vi.hoisted(() => ({
  asked: [] as Asked[], reread: [] as string[], scopes: [] as string[], calls: [] as { action: string; charts: unknown; connection: string }[], runs: [] as string[], health: {} as Record<string, unknown>, uids: {} as Record<string, string | null>, storePhase: {} as Record<string, string>,
  /** What is saved under other keys than that of the sources. */ held: {} as Record<string, unknown>, stores: {} as Record<string, unknown>,
  /** Who reads the rows, for an answer that comes while the page is open. */ readers: new Set<() => void>(),
  rows: {} as Record<string, Row[]>, phase: {} as Record<string, Partial<DataState>>, sources: [] as Row[], saved: undefined as unknown, revision: 0, store: undefined as unknown, snapshot: { phase: 'ready', value: undefined as unknown, revision: '0' }, kube: {} as Record<string, string>, savedBy: new Set<() => void>(), refreshing: false, records: new Map<string, unknown>(),
}));
const now = '2026-12-24T12:00:00.000Z';
function heldStore(key: string) {
  const listeners = new Set<() => void>();
  let snapshot = { phase: host.storePhase[key] ?? 'ready', value: host.held[key], revision: '0' };
  return { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => snapshot, refresh: async () => { snapshot = { ...snapshot, phase: 'ready', value: host.held[key] }; for (const listener of listeners) listener(); },
    swap: async (_: string, value: unknown) => { host.held[key] = value; snapshot = { phase: 'ready', value, revision: `${Number(snapshot.revision) + 1}` }; for (const listener of listeners) listener(); return { kind: 'swapped' }; } };
}
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding(binding: Asked | undefined) {
    useSyncExternalStore(told => { host.readers.add(told); return () => { host.readers.delete(told); }; }, () => host.rows);
    if (!binding) return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined };
    host.asked.push(binding);
    const { connection, type } = binding, bodies = type === 'helm:releases' ? host.rows[connection] ?? [] : [], key = JSON.stringify([binding, bodies]);
    // As in a window, the data is one object until the host answers again.
    if (!host.records.has(key)) host.records.set(key, bodies.map(body => {
      const metadata = body.metadata as { name: string; namespace: string } | undefined, id = metadata?.name ?? String(body.name);
      return { key: `${connection}/${id}`, addressKey: id, targetId: 'one', route: { connection }, record: { reference: { address: { provider: 'kubernetes', authority: 'a', type, id, scope: [metadata ? { dimension: 'namespace', value: metadata.namespace } : { dimension: 'domain', value: 'helm-client' }] } }, ...tellBody(jsonToValue(body as never)) } };
    }));
    return { data: host.records.get(key), generation: 1, refresh: async () => { host.reread.push(connection); }, state: { phase: 'ready', coverage: 'complete', freshness: 'live', asOf: Date.parse(now), ...(type === 'helm:releases' ? host.phase[connection] : {}) } };
  },
  // The plugin's own saved data, as one window holds it.
  pluginData: ({ key }: { key: string }) => key !== 'helm-sources.v1' ? host.stores[key] ??= heldStore(key) : host.store ??= {
    subscribe: (listener: () => void) => { host.savedBy.add(listener); return () => { host.savedBy.delete(listener); }; }, getSnapshot: () => host.snapshot.value === host.saved ? host.snapshot : host.snapshot = { phase: 'ready', value: host.saved, revision: String(host.revision) },
    refresh: async () => undefined, swap: async (_: string, value: unknown) => { host.saved = value; host.revision += 1; for (const listener of host.savedBy) listener(); return { kind: 'swapped' }; },
  },
  useConnectionMetadata: ({ connectionID }: { connectionID?: string }) => {
    const value = host.kube[connectionID ?? ''], uid = host.uids[connectionID ?? ''] === undefined ? `uid-of-${connectionID}` : host.uids[connectionID ?? ''];
    return { supported: true, transportAvailable: true, isLoading: false, error: undefined, snapshot: { active: true, refreshing: false, entries: { ...(value ? { 'kubernetes.server.version': { state: 'current', value } } : {}), ...(uid ? { 'kubernetes.cluster.uid': { state: 'current', value: uid } } : {}) } } };
  },
  useConnections: () => ({ connections: { data: [], isPending: false } }),
  useConnectionReadiness: () => { throw new Error('a page of all clusters watches no single connection'); },
  useResolvedResourceTarget: ({ route, type, scope, enabled }: { route: { connection: string }; type: string; scope?: unknown; enabled: boolean }) => {
    if (enabled) host.scopes.push(`${type} ${route.connection} ${JSON.stringify(scope)}`);
    const key = `target ${route.connection} ${type}`;
    if (!host.records.has(key)) host.records.set(key, { targetId: 'one', target: { route, provider: 'kubernetes', authority: 'a', type, scope: [], representation: '' } });
    return { data: enabled ? host.records.get(key) : undefined, error: null };
  },
  callAction: async ({ request: { action, input, route }, signal }: { signal?: AbortSignal; request: { action: string; input: never; route: { connection: string } } }) => {
    if (action === 'helm.source.progress') return jsonToValue({ running: false, total: 0, waiting: 0, sources: {} });
    if (action === 'helm.releases.health') {
      host.runs.push(`${action} ${route.connection}`);
      signal?.addEventListener('abort', () => { host.runs.push(`stopped ${route.connection}`); });
      return host.health[route.connection] === undefined ? new Promise(() => undefined) : jsonToValue(host.health[route.connection] as never);
    }
    if (action === 'helm.release.lend' || action === 'helm.release.compare-with') {
      const asked = `${action.split('.').at(-1)} ${route.connection} ${JSON.stringify(valueToJSON(input))}`;
      host.runs.push(asked);
      const answer = host.health[action];
      if (answer instanceof Error) throw answer;
      return answer === undefined ? new Promise(() => undefined) : jsonToValue(answer as never);
    }
    host.calls.push({ action, connection: route.connection, charts: (valueToJSON(input) as { charts: unknown }).charts });
    return jsonToValue({ sources: host.sources } as never);
  },
  runAction: async ({ request: { action, input } }: { request: { action: string; input: never } }) => { host.runs.push(`${action} ${JSON.stringify(valueToJSON(input))}`); return { status: 'ok', value: jsonToValue({}) }; },
}));

const release = (name: string, more: Row = {}): Row => ({ metadata: { name, namespace: 'shop' }, revision: 3, status: 'deployed', chart: 'web', chartVersion: '1.0.0', appVersion: '7', updated: '2026-12-24T10:00:00Z', firstDeployed: '2026-12-01T08:00:00Z', payload: 'read', ...more });
const words = { connected: 'Connected', disconnected: 'Disconnected', unauthorized: 'Needs sign-in', unreachable: 'Not responding' } as const;
const connection = (key: string, state: keyof typeof words): ConnectionV1 => ({ key, name: key, identity: { visual: `conn:kubernetes/${key}`, name: key }, labels: {}, state, word: words[state], role: state === 'connected' ? 'healthy' : 'attention' });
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
const said = () => textIn(document.body);
const lines = () => screen.getAllByRole('row').slice(1).map(line => (line.textContent ?? '').replaceAll('\u00a0', ' '));
const unfold = (name: string, at = 0) => { fireEvent.click(screen.getAllByRole('button', { name })[at]); };
const releasesAsked = () => host.asked.filter(({ type }) => type === 'helm:releases');

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollIntoView = () => undefined;
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(now), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  forgetClusters();
  Object.assign(host, { health: {}, uids: {}, storePhase: {}, held: {}, stores: {}, kube: {}, saved: undefined, asked: [], calls: [], runs: [], phase: {}, sources: [], records: new Map(), rows: { eu: [release('checkout')], us: [release('checkout', { status: 'failed', chartVersion: '1.1.0' })], dev: [release('secret-of-dev')] } });
  followed.length = 0;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('names the way to the chart versions before the counts, so that it is the last to fold', async () => {
  open('helm-all-releases', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  const links = [...document.querySelectorAll('header a')].map(item => item.textContent);
  expect(links[0]).toBe('Chart versions');
  expect(links.length).toBeGreaterThan(1);
});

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
  expect(said()).toMatch(/Differs 1(?! known)/);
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

it('compares each chart once with all sources, in no connection, and fetches nothing by itself', async () => {
  host.rows = { eu: [release('checkout'), release('orders')], us: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }, { id: 'oci:reg.test/charts', state: 'notListed', address: 'oci://reg.test/charts', installed: [] }];
  const page = open('helm-updates', connectionsOf(connection('dev', 'disconnected'), connection('eu', 'connected'), connection('us', 'connected')).handle);
  await answers();
  expect(host.calls.filter(({ charts }) => (charts as unknown[]).length)).toEqual([{ action: 'helm.charts.newer', connection: '', charts: [{ name: 'web', version: '1.0.0', appVersion: '7' }] }]);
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
  // What the update changes, on the page of the chart, which says what a cluster of these releases has.
  expect(JSON.parse(screen.getByRole('link', { name: 'Compare web 1.0.0 with 1.1.0' }).getAttribute('href')!.slice(1))).toEqual({ page: 'helm-chart', params: { source: 'repo:lab', mark: 'mark-of-lab', name: 'web', version: '1.1.0', tab: 'versions', from: '1.0.0', cluster: 'eu' } });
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
  expect(said()).toContain('2 source?');
  expect(said()).toContain('0 updates');
  unfold('web');
  expect(screen.queryByRole('link', { name: /Review upgrade of/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /^Select/ })).toBeNull();

  // For one release of the two.
  fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('button', { name: 'Choose source' }));
  const sources = () => screen.getByRole('list', { name: 'Sources' });
  const cluster = sources().closest('[data-ov-part="body"]')!.querySelector('[data-ov-part="row"]')!;
  expect(cluster.textContent).toBe('Clustereu');
  expect(cluster.querySelector('[data-ov-part="avatar"]')).not.toBeNull();
  expect(cluster.nextElementSibling?.textContent).toContain('Chart');
  expect(within(sources()).queryByRole('link')).toBeNull();
  expect(sources().textContent.replaceAll('\u00a0', ' ')).toContain('Does not have 1.0.0');
  fireEvent.click(within(sources()).getByRole('button', { name: 'Use two' }));
  await answers();
  expect(host.saved).toEqual({ version: 1, entries: { eu: { 'shop/checkout': { chart: 'web', source: 'repo:two', mark: 'mark-of-two', at: 3, first: '2026-12-01T08:00:00.000Z' } } } });
  expect(JSON.stringify(host.saved)).not.toContain('two.test');
  expect(screen.getByRole('link', { name: '1 major' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '1 source?' })).toBeTruthy();
  expect(said()).toContain('1 update');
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
  expect(said()).toContain('2 source?');
  expect(said()).toContain('0 updates');
  unfold('web');
  expect(screen.queryByRole('link', { name: /Review upgrade of/ })).toBeNull();
  fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('button', { name: 'Choose source' }));
  fireEvent.click(screen.getByRole('button', { name: 'Forget choice' }));
  await answers();
  expect(host.saved).toEqual({ version: 1, entries: {} });
});

it('knows the source of what Omniview installed, and keeps no choice for a release that was made anew', async () => {
  const at = { firstDeployed: '2026-12-20T08:00:00Z' }, connections = connectionsOf(connection('eu', 'connected'));
  const one = { ...lab, id: 'repo:one', installed: found('1.1.0', 'minor') }, two = { ...lab, id: 'repo:two', mark: 'mark-of-two', installed: found('4.0.0', 'major', { listed: false }) };
  const offered = async () => { open('helm-updates', connections.handle); await answers(); unfold('web'); const link = screen.queryByRole('link', { name: /Review upgrade of/ })?.getAttribute('aria-label') ?? undefined; return link?.split(' ').at(-1); };
  host.sources = [one, two];
  host.rows = { eu: [release('checkout', { ...at, from: { source: 'repo:two', mark: 'mark-of-two' } })] };
  expect(await offered()).toBe('4.0.0');
  cleanup();
  // A failed attempt after it, or another client: the plugin says nothing of that revision.
  host.rows = { eu: [release('checkout', at)] };
  expect(await offered()).toBe('1.1.0');
  cleanup();
  host.saved = { version: 1, entries: { eu: { 'shop/checkout': { chart: 'web', source: 'repo:two', mark: 'mark-of-two', first: '2026-12-20T08:00:00.000Z' } } } };
  expect(await offered()).toBe('4.0.0');
  cleanup();
  // It was upgraded from the other one since.
  host.rows = { eu: [release('checkout', { ...at, from: { source: 'repo:one', mark: 'm' } })] };
  expect(await offered()).toBe('1.1.0');
  // Nobody knows for which revision that choice was, so it is passed over and stays.
  expect(host.saved).toMatchObject({ entries: { eu: { 'shop/checkout': { source: 'repo:two' } } } });
  cleanup();
  const chosen = { version: 1, entries: { eu: { 'shop/checkout': { chart: 'web', source: 'repo:two', mark: 'mark-of-two', at: 5, first: '2026-12-20T08:00:00.000Z' } } } };
  const from = { source: 'repo:one', mark: 'm' };
  // A page that still shows an older revision ends no choice of a newer one, and neither does that revision itself.
  for (const revision of [4, 5]) {
    host.saved = chosen;
    host.rows = { eu: [release('checkout', { ...at, revision, from })] };
    expect(await offered()).toBe('4.0.0');
    expect(host.saved).toBe(chosen);
    cleanup();
  }
  // A later one ends it for good, also when the next one says nothing.
  host.rows = { eu: [release('checkout', { ...at, revision: 6, from })] };
  expect(await offered()).toBe('1.1.0');
  expect(host.saved).toEqual({ version: 1, entries: {} });
  cleanup();
  host.saved = chosen;
  host.rows = { eu: [release('checkout', { firstDeployed: '2026-12-23T08:00:00Z' })] };
  expect(await offered()).toBe('1.1.0');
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
  // The list of the sources has Artifact Hub too, which is not compared with and is not counted.
  const { page, params } = JSON.parse(screen.getByRole('link', { name: '1 of 2 sources without index' }).getAttribute('href')!.slice(1)) as { page: string; params?: Record<string, string> };
  expect([page, chosenIn(params ?? {}, 'kind')]).toEqual(['helm-sources', ['Repository', 'Registry']]);
  expect(lines()[0]).toContain('Unknown');
  expect(lines()[0]).not.toContain('Not found');
});

it('counts what is refused, what is lost and what is not connected apart, and is live only when all of it is', async () => {
  host.phase.us = { phase: 'denied' };
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'), connection('dev', 'disconnected'));
  const list = open('helm-all-releases', connections.handle);
  expect(screen.getByRole('button', { name: '1 no access · 1 not connected' })).toBeTruthy();
  expect(said()).toContain('2 clusters');
  expect(said()).toContain('1 of 2 live');
  list.unmount();
  open('helm-versions', connections.handle);
  await answers();
  expect(screen.getByRole('columnheader', { name: /us · No access/ })).toBeTruthy();
  expect(said()).toContain('Differs not known');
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

const both = { ...lab, installed: ['1.0.0', '1.1.0'].map((version, at) => ({ at, name: 'web', version, newest: '1.1.0', step: at ? 'current' : 'minor', deprecated: false, has: true, listed: true })) };
const judged = (word: string, more: Row = {}) => ({ state: 'known', value: { word, ready: word === 'ready' ? 2 : 0, desired: 2, problem: word !== 'ready', failing: word === 'ready' ? [] : ['apps/Deployment//web'], ...more } });
const checked = (...items: readonly { name: string; revision?: number; word: string }[]) => ({ at: '2026-12-24T11:58:00Z', missed: '', silent: [] as string[], releases: items.map(({ name, revision = 3, word }) => ({ namespace: 'shop', name, revision, health: judged(word) })) });
const press = async () => { fireEvent.click(screen.getByRole('button', { name: 'Check health' })); await answers(); settle(); };
const heldAt = (at: string, since = '2026-12-01T08:00:00.000Z', uid = 'uid-of-eu', revision = 3) => ({ version: 1, entries: { [uid]: { 'shop/checkout': { chart: 'web', at, revision, since, seen: '2026-12-24' } } } });
const cellAt = (app: string) => within(screen.getByRole('row', { name: new RegExp(app) })).getAllByRole('cell').map(cell => cell.textContent);

it('shows an app in all clusters, and reads its health only at a press, once for each connected cluster', async () => {
  host.sources = [both];
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'), connection('dev', 'disconnected'));
  const page = open('helm-versions', connections.handle, { by: 'apps' });
  await answers();
  expect(cellAt('shop/checkout')).toEqual(['1.0.0', '1.1.0']);
  expect(host.runs).toEqual([]);
  host.health.eu = checked({ name: 'checkout', word: 'degraded' });
  await press();
  expect(host.runs.filter(run => run.startsWith('helm'))).toEqual(['helm.releases.health eu', 'helm.releases.health us']);
  expect(host.runs).not.toContain('stopped us');
  expect(screen.getByLabelText('eu: shop/checkout Degraded 0/2')).toBeTruthy();
  expect(said()).toContain('Checking 1');
  // One that never answers is let go with the page.
  page.unmount();
  expect(host.runs.at(-1)).toBe('stopped us');
});

it('says nothing of a release that changed since it was checked, and names a cluster that did not answer', async () => {
  host.health = { eu: checked({ name: 'checkout', revision: 2, word: 'degraded' }), us: { nonsense: true } };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await press();
  expect(screen.queryByLabelText(/Degraded/)).toBeNull();
  expect(said()).toContain('Health 2 min ago');
  expect(said()).toContain('us · Not checked');
  expect(said()).toContain('2 not known');
});

it('reads a cluster that was lost during the check only at another press', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  host.health.eu = checked({ name: 'checkout', word: 'ready' });
  open('helm-versions', connections.handle, { by: 'apps' });
  await press();
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  await answers();
  expect(host.runs).toContain('stopped us');
  connections.tell(connection('eu', 'connected'), connection('us', 'connected'));
  await answers();
  expect(host.runs.filter(run => run === 'helm.releases.health us')).toHaveLength(1);
  expect(said()).toContain('1 not known');
  expect(said()).not.toContain('Checking');
});

it('names the environment with its cluster where the host draws no headings above columns', async () => {
  host.held['identities.v1'] = { version: 1, entries: { eu: { environment: 'production' } } };
  const had = Reflect.getOwnPropertyDescriptor(Matrix, 'supportsColumnGroups')!;
  Reflect.deleteProperty(Matrix, 'supportsColumnGroups');
  try {
    open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
    await answers();
    expect(screen.getByRole('columnheader', { name: 'Production / eu' })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'No environment' })).toBeNull();
  } finally { Reflect.defineProperty(Matrix, 'supportsColumnGroups', had); }
});

it('stands the clusters in the way of their environments, and folds them into those', async () => {
  host.held['identities.v1'] = { version: 1, entries: { eu: { environment: 'production' }, us: { environment: 'staging' } } };
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  // A header also holds an unseen sample of its longest cell, which is no part of its name.
  const heads = (...names: string[]) => names.map(name => screen.getAllByRole('columnheader').indexOf(screen.getByRole('columnheader', { name })));
  const page = open('helm-versions', connections.handle, { by: 'apps' });
  await answers();
  // The environments stand above their clusters.
  const [staging, production, us, eu] = heads('Staging', 'Production', 'us', 'eu');
  expect([staging! < production!, production! < us!, us! < eu!, staging! >= 0]).toEqual([true, true, true, true]);
  page.with({ by: 'apps', place: '1' });
  expect(heads('Staging 1', 'Production 1')).toEqual([1, 2]);
});

it('offers nothing for a release that is held, marks it nowhere as behind, and lets it go again', async () => {
  host.sources = [both];
  const handle = connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle;
  const versions = (by?: string) => { const page = open('helm-versions', handle, by ? { by } : {}); return page; };
  let page = versions('apps');
  await answers();
  expect(screen.getByLabelText('eu: shop/checkout 1.0.0, behind 1.1.0')).toBeTruthy();
  page.unmount();
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  host.stores = {};
  for (const by of ['apps', undefined]) {
    page = versions(by);
    await answers();
    expect(screen.queryByLabelText(/behind/)).toBeNull();
    expect(screen.getByLabelText(/^eu: .* 1\.0\.0, held$/)).toBeTruthy();
    page.unmount();
  }
  open('helm-updates', handle);
  await answers();
  expect(said()).toContain('0 updates');
  expect(said()).toContain('Held');
  unfold('web');
  expect(screen.queryByRole('link', { name: /Review upgrade/ })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('holds a release from the menu of its line, and offers it again when it is let go', async () => {
  host.rows = { eu: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  host.held['helm-holds.v1'] = undefined;
  open('helm-updates', connectionsOf(connection('eu', 'connected')).handle);
  await answers();
  const choose = async (label: string) => { fireEvent.contextMenu(screen.getByRole('row', { name: /1\.0\.0/ })); fireEvent.click(screen.getByRole('menuitem', { name: label })); await answers(); };
  expect(said()).toContain('1 update');
  await choose('Hold');
  expect(host.held['helm-holds.v1']).toEqual(heldAt('1.0.0'));
  expect(said()).toContain('0 updates');
  expect(screen.queryByRole('link', { name: /Review upgrade/ })).toBeNull();
  await choose('Release hold');
  expect(host.held['helm-holds.v1']).toEqual({ version: 1, entries: {} });
  expect(said()).toContain('1 update');
});

it('ends a hold with the version that it is of', async () => {
  host.sources = [both];
  host.held['helm-holds.v1'] = heldAt('0.9.0', undefined, undefined, 2);
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await answers();
  expect(screen.queryByLabelText(/held/)).toBeNull();
  expect(screen.getByLabelText('eu: shop/checkout 1.0.0, behind 1.1.0')).toBeTruthy();
});

it('says of a cluster that hangs, first that it is checked, then that it does not answer, and counts it nowhere as well', async () => {
  host.health.eu = checked({ name: 'checkout', word: 'degraded' });
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await press();
  expect(said()).toContain('us · Checking');
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(said()).toContain('us · No answer');
  expect(said()).toContain('Not healthy 1 · 1 not known');
  expect(screen.queryByLabelText(/^us: .*(Ready|Unknown)/)).toBeNull();
});

it('does not call a cluster checked that kept something back', async () => {
  host.health = { eu: checked({ name: 'checkout', word: 'ready' }), us: { ...checked({ name: 'checkout', word: 'ready' }), silent: ['deployments.apps'] } };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await press();
  expect(said()).toContain('us · Partly checked');
});

it('calls an app not installed only in a cluster that was read whole', async () => {
  host.rows = { eu: [release('checkout'), release('other')], us: [release('checkout')], ap: [release('checkout')] };
  host.phase.us = { coverage: 'partial' };
  open('helm-versions', connectionsOf(connection('ap', 'connected'), connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await answers();
  const cells = within(screen.getByRole('row', { name: /shop\/other/ })).getAllByRole('cell');
  expect(cells.map(cell => cell.getAttribute('data-ov-state'))).toEqual([null, null, 'not-applicable']);
  expect(within(cells[0]).getByLabelText('shop/other, ap: none')).toBeTruthy();
});

it('says in the head of an environment how many of its clusters it is about', async () => {
  host.held['identities.v1'] = { version: 1, entries: { eu: { environment: 'production' }, us: { environment: 'production' } } };
  host.phase.us = { coverage: 'partial' };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps', place: '1' });
  expect(said()).toContain('Production 1 of 2');
  host.health.eu = checked({ name: 'checkout', word: 'ready' });
  host.health.us = { nonsense: true };
  await press();
  expect(said()).toContain('Production 1 of 2 · 1 not checked');
});

it('says when the holds cannot be read, shows the updates all the same, and reads again at a press', async () => {
  host.rows = { eu: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  host.storePhase['helm-holds.v1'] = 'error';
  open('helm-updates', connectionsOf(connection('eu', 'connected')).handle);
  await answers();
  expect(said()).toContain('Holds not read');
  expect(said()).toContain('1 update');
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await answers();
  expect(said()).not.toContain('Holds not read');
  expect(said()).toContain('0 updates');
});

it.each([['another cluster under the same name', { uid: 'uid-of-another' }], ['a later installation', { since: '2026-11-20T08:00:00.000Z' }]] as const)('takes no hold over to %s, and forgets one that is over', async (_, { uid, since }: { uid?: string; since?: string }) => {
  host.sources = [both];
  if (uid) host.uids.eu = uid;
  host.held['helm-holds.v1'] = heldAt('1.0.0', since);
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await answers();
  expect(screen.getByLabelText('eu: shop/checkout 1.0.0, behind 1.1.0')).toBeTruthy();
  // The hold in the cluster that is not reached now is nobody's to end.
  expect(host.held['helm-holds.v1']).toEqual(uid ? heldAt('1.0.0') : { version: 1, entries: {} });
});

it.each([
  ['an upgrade that goes on', [release('checkout', { revision: 4, status: 'pending-upgrade', chartVersion: '1.1.0' })], {}, true],
  ['an upgrade that failed', [release('checkout', { revision: 4, status: 'failed', chartVersion: '1.1.0' })], {}, true],
  ['a window that is behind', [release('checkout', { revision: 2, chartVersion: '0.9.0' })], {}, true],
  ['a list that was cut', [release('other')], { truncated: 'records' }, false],
  ['a part of an answer', [], { coverage: 'partial' }, false],
  ['a whole answer without the release', [], {}, false],
] as const)('ends no hold by %s', async (_, rows, phase, shown) => {
  host.rows = { eu: [...rows], us: [release('checkout')] };
  host.phase.eu = phase as Partial<DataState>;
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await answers();
  expect(host.held['helm-holds.v1']).toEqual(heldAt('1.0.0'));
  expect(screen.queryByLabelText(/^eu: shop\/checkout .*, held$/) !== null).toBe(shown);
});

it('makes room for a hold only of those whose release nobody saw for 90 days', async () => {
  host.rows = { eu: [release('checkout')] };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  const many = (seen: string) => Object.fromEntries(Array.from({ length: 2_000 }, (_, at) => [`shop/app-${at}`, { chart: 'web', at: '1.0.0', revision: 1, seen: at === 7 ? seen : '2026-12-01' }]));
  const names = () => Object.keys((host.held['helm-holds.v1'] as { entries: Record<string, object> }).entries['uid-of-gone'] ?? {});
  for (const [seen, kept] of [['2026-10-01', true], ['2026-08-01', false]] as const) {
    host.stores = {};
    host.held['helm-holds.v1'] = { version: 1, entries: { 'uid-of-gone': many(seen) } };
    const page = open('helm-updates', connectionsOf(connection('eu', 'connected')).handle);
    await answers();
    fireEvent.contextMenu(screen.getByRole('row', { name: /1\.0\.0/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hold' }));
    await answers();
    expect(names().includes('shop/app-7')).toBe(kept);
    expect(names()).toHaveLength(kept ? 2_000 : 1_999);
    expect(said().includes('Too many holds')).toBe(kept);
    page.unmount();
  }
});

it('hatches an app that a cut list can have left out, and says that there can be more', async () => {
  host.rows = { eu: [release('checkout'), release('other')], us: [release('checkout')] };
  host.phase.us = { truncated: 'records' } as Partial<DataState>;
  host.health = { eu: checked({ name: 'checkout', word: 'ready' }, { name: 'other', word: 'ready' }), us: checked({ name: 'checkout', word: 'ready' }) };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  expect(within(screen.getByRole('row', { name: /shop\/other/ })).getAllByRole('cell')[1].getAttribute('data-ov-state')).toBe('not-applicable');
  await press();
  expect(said()).toContain('Not healthy 0 · some not known');
});

it('counts each release whose health is not known, also in a cluster that answered', async () => {
  const unknown = { namespace: 'shop', name: 'checkout', revision: 3, health: { state: 'unknown', reason: 'Not followed' } };
  host.health = { eu: { ...checked(), releases: [unknown] }, us: checked({ name: 'checkout', revision: 2, word: 'ready' }) };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await press();
  expect(said()).toContain('Not healthy 0 · 2 not known');
  expect(said()).toContain('eu · Partly checked');
});

it('names the chart where an app has two', async () => {
  host.rows = { eu: [release('checkout')], us: [release('checkout', { chart: 'nginx' })] };
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  await answers();
  expect(cellAt('shop/checkout')).toEqual(['web 1.0.0', 'nginx 1.0.0']);
});

it('tells the page of a release and the list of nothing newer for one that is held', async () => {
  host.kube = { eu: 'v1.34.0' };
  host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  const one = [{ namespace: 'shop', name: 'checkout', chart: 'web', version: '1.0.0', app: '7', revision: 3, status: 'Deployed' as const, firstDeployed: '2026-12-01T08:00:00.000Z' }];
  const newerNow = async () => {
    host.stores = {};
    const { result, unmount } = renderHook(() => useNewer('kubernetes', 'eu', one).newerOf);
    await answers();
    const told = result.current(one[0])?.version;
    unmount();
    return told;
  };
  expect(await newerNow()).toBe('1.1.0');
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  expect(await newerNow()).toBeUndefined();
  // While that is not known, nobody is told to upgrade.
  host.storePhase['helm-holds.v1'] = 'loading';
  expect(await newerNow()).toBeUndefined();
  host.storePhase = {};
  host.held['helm-holds.v1'] = heldAt('1.0.0', undefined, 'uid-of-another');
  expect(await newerNow()).toBe('1.1.0');
});

it('keeps a hold through an upgrade that fails and is taken back while the page is open', async () => {
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { by: 'apps' });
  for (const [revision, status, chartVersion] of [[4, 'pending-upgrade', '1.1.0'], [4, 'failed', '1.1.0'], [5, 'pending-rollback', '1.0.0'], [5, 'deployed', '1.0.0']] as const) {
    host.rows = { ...host.rows, eu: [release('checkout', { revision, status, chartVersion })] };
    act(() => { for (const told of host.readers) told(); });
    settle();
    await answers();
    expect(screen.getByLabelText(`eu: shop/checkout ${chartVersion}, held`)).toBeTruthy();
    expect(host.held['helm-holds.v1']).toEqual(heldAt('1.0.0'));
  }
  host.rows = { ...host.rows, eu: [release('checkout', { revision: 6, chartVersion: '1.1.0' })] };
  act(() => { for (const told of host.readers) told(); });
  settle();
  await answers();
  expect(host.held['helm-holds.v1']).toEqual({ version: 1, entries: {} });
});

it('ends the reads of a check with the view that shows them', async () => {
  const page = open('helm-versions', connectionsOf(connection('eu', 'connected')).handle, { by: 'apps' });
  await press();
  page.with({});
  await answers();
  expect(host.runs).toEqual(['helm.releases.health eu', 'stopped eu']);
  page.with({ by: 'apps' });
  await answers();
  expect(host.runs.filter(run => run.startsWith('helm'))).toHaveLength(1);
});

it('counts a cluster that lets nobody in as not known', async () => {
  host.phase.us = { phase: 'denied' };
  host.health.eu = checked({ name: 'checkout', word: 'ready' });
  open('helm-versions', connectionsOf(connection('eu', 'connected'), connection('us', 'connected'), connection('ap', 'unauthorized')).handle, { by: 'apps' });
  await press();
  expect(said()).toContain('Not healthy 0 · some not known');
});

const ownOf = (more: Partial<Holdable> = {}) => ({ namespace: 'shop', name: 'checkout', chart: 'web', version: '1.0.0', app: '7', revision: 3, status: 'Deployed', firstDeployed: '2026-12-01T08:00:00.000Z', ...more }) as Holdable & { app: string };
async function ownHolds(release = ownOf(), deployed?: readonly ReturnType<typeof ownOf>[]) {
  host.stores = {};
  const { result, unmount } = renderHook(() => useOwnHolds('kubernetes', 'eu', deployed));
  await answers();
  const told = { free: result.current.isFree(release), line: result.current.holdLine(release) };
  unmount();
  return told;
}

it('says of one release that it is held, or that nobody can say so, and calls it free only where that is known', async () => {
  expect(await ownHolds()).toEqual({ free: true, line: undefined });
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  expect(await ownHolds()).toEqual({ free: false, line: 'Held at 1.0.0' });
  // This login may not see which cluster it reaches.
  host.uids.eu = null;
  expect(await ownHolds()).toEqual({ free: false, line: 'Hold not known' });
  expect(await ownHolds(ownOf({ name: 'orders' }))).toEqual({ free: true, line: undefined });
  host.uids = {};
  host.held['helm-holds.v1'] = 'not what was saved';
  expect(await ownHolds()).toEqual({ free: false, line: 'Holds not read' });
});

it('ends a hold by the newest revision that is deployed, also where a failed one stands over it', async () => {
  host.held['helm-holds.v1'] = heldAt('1.0.0');
  // r4 deployed 1.1.0 and r5 failed while nobody looked. The page reads the history and hands over r4.
  const r4 = [ownOf({ revision: 4, version: '1.1.0' })];
  await ownHolds(r4[0], r4);
  expect(host.held['helm-holds.v1']).toEqual({ version: 1, entries: {} });
});

const sides = { cluster: 'eu', namespace: 'shop', name: 'checkout', toCluster: 'us', toNamespace: 'shop', toName: 'checkout' };
const compared = (more: Row = {}) => ({
  metadata: { namespace: 'shop', name: 'checkout' }, with: { namespace: 'shop', name: 'checkout' }, ownNames: { count: 1, objects: [{ change: 'differs', hook: false, apiVersion: 'v1', kind: 'Service', namespace: '', name: 'prod-web', was: 'stg-web', fields: [{ path: 'metadata.name', change: 'differs', hidden: false, from: 'stg-web', to: 'prod-web' }], moreFields: 0 }] }, withheld: '',
  from: { revision: 3, status: 'deployed', chart: 'web', chartVersion: '1.0.0', appVersion: '7', updated: '2026-12-24T10:00:00Z' }, to: { revision: 2, status: 'deployed', chart: 'web', chartVersion: '0.9.0', appVersion: '6', updated: '2026-12-20T10:00:00Z' },
  values: { state: 'known', value: { fields: [{ path: 'replicaCount', change: 'differs', hidden: true }], moreFields: 0 } },
  manifest: { state: 'known', value: { added: 1, removed: 0, differs: 1, unidentified: false, moreObjects: 0, objects: [
    { change: 'added', hook: false, apiVersion: 'v1', kind: 'Service', namespace: '', name: 'only', fields: [], moreFields: 0 },
    { change: 'differs', hook: false, apiVersion: 'apps/v1', kind: 'Deployment', namespace: '', name: 'checkout', fields: [{ path: 'spec.replicas', change: 'differs', hidden: false, from: '2', to: '6' }], moreFields: 0 },
  ] } }, ...more,
});

it('puts two releases of two clusters side by side, by a ticket that the first one gives', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  host.rows.us = [release('checkout', { status: 'failed', revision: 3, chartVersion: '1.1.0' })];
  Object.assign(host.health, { 'helm.release.lend': { ticket: 'T' }, 'helm.release.compare-with': compared() });
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers();
  // The page hands on a ticket and nothing of the release.
  expect(host.runs.filter(run => !run.startsWith('helm.'))).toEqual(['lend eu {"connection":"us","namespace":"shop","name":"checkout"}', 'compare-with us {"ticket":"T"}']);
  // The versions are those of the revision that runs, and not of the one that failed.
  expect(lines().slice(0, 2)).toEqual(['Chartweb 1.0.0web 0.9.0', 'App76']);
  expect(said()).toMatch(/Service only.*Missing.*Present.*Deployment checkout.*spec\.replicas.*2.*6/);
  expect(said()).toContain('Values 1 · Objects 2');
  // What is only a name is out of the way, and there at a press.
  expect(said()).not.toContain('stg-web');
  fireEvent.click(screen.getByRole('button', { name: '1 own name' }));
  // One table and one head, with a quiet line between.
  expect(screen.getAllByRole('columnheader', { name: 'Object and field' })).toHaveLength(1);
  expect(lines().filter(line => line === 'Own names 1')).toHaveLength(1);
  expect(document.activeElement?.textContent).toBe('Own names 1');
  expect(said()).toMatch(/Own names 1.*Service.*stg-web.*prod-web.*metadata\.name.*stg-web.*prod-web/);
  expect(said()).not.toContain('Same');
  expect(connections.connected).toEqual([]);
});

it('says Same only where all of both was compared', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected')), same = { values: { state: 'known', value: { fields: [], moreFields: 0 } }, manifest: { state: 'known', value: { added: 0, removed: 0, differs: 0, unidentified: false, objects: [], moreObjects: 0 } } };
  const read = async (more: Row) => { cleanup(); Object.assign(host.health, { 'helm.release.lend': { ticket: 'T' }, 'helm.release.compare-with': compared({ to: { ...compared().to, revision: 3, chartVersion: '1.0.0', appVersion: '7' }, ...same, ...more }) }); open('helm-compare', connections.handle, sides); await answers(); settle(); await answers(); return said(); };
  expect(await read({})).toContain('Same');
  for (const more of [{ values: { state: 'unknown', reason: 'Too large.' } }, { manifest: { state: 'unknown', reason: 'Too large.' } }, { withheld: 'Part of it.' }, { manifest: { ...same.manifest, value: { ...same.manifest.value, unidentified: true } } }]) expect(await read(more)).not.toContain('Same');
  // An answer about another release is none.
  expect(await read({ with: { namespace: 'shop', name: 'other' } })).toContain('Answer not verified');
});

it('says that it reads until there is an answer or none will come', () => {
  // As the host tells a source before its first answer.
  host.phase = { eu: { phase: 'loading', freshness: 'stale', coverage: 'unknown', asOf: undefined }, us: { phase: 'loading', freshness: 'stale', coverage: 'unknown', asOf: undefined } };
  host.rows = { eu: [], us: [] };
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-compare', connections.handle, sides);
  expect(said()).not.toMatch(/No answer|Unknown|Not found|Lost contact/);
  expect(said()).toContain('Reading');
  host.phase = { eu: { phase: 'failed', freshness: 'stale', coverage: 'unknown', asOf: undefined } };
  act(() => { host.rows = { ...host.rows }; for (const told of host.readers) told(); });
  settle();
  expect(said()).toContain('No answer');
});

it('says of a cluster whose login expired that it needs one, and not that a right is missing', async () => {
  host.phase.us = { phase: 'denied', freshness: 'stale', error: { code: 'UNAUTHORIZED', class: 'denied', message: 'x' } };
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-all-releases', connections.handle);
  expect(said()).not.toContain('No access');
  fireEvent.click(screen.getByRole('button', { name: '1 needs sign-in' }));
  host.reread = [];
  // The connection itself still stands, so the host has nothing to connect: the cluster is read again.
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await answers();
  expect(connections.connected).toEqual(['us']);
  expect(new Set(host.reread)).toEqual(new Set(['us']));
});

it('says which side is not read, and compares nothing with a cluster that is away', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'disconnected'));
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers();
  expect(said()).toContain('us / shopNot connectedConnect');
  expect(host.runs.filter(run => !run.startsWith('helm.'))).toEqual([]);
  expect(connections.connected).toEqual([]);
});

it('asks for the other release, those of the same chart first', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  host.rows = { eu: [release('checkout'), release('zeta', { chart: 'other' })], us: [release('alpha', { chart: 'other' }), release('web')] };
  const page = open('helm-compare', connections.handle, { cluster: 'eu', namespace: 'shop', name: 'checkout' });
  await answers();
  expect(lines()).toHaveLength(3);
  expect(lines()[0]).toContain('web');
  fireEvent.click(screen.getByRole('button', { name: 'web' }));
  expect(page.setParams).toHaveBeenCalledWith({ cluster: 'eu', namespace: 'shop', name: 'checkout', toCluster: 'us', toNamespace: 'shop', toName: 'web', pair: 'checkout / web' }, { history: 'push' });
});

it('names the tab by its pair, and makes the swap a step for Back', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected')), page = open('helm-compare', connections.handle, sides);
  await answers();
  expect(fleetPages['helm-compare'].definition.identity.name).toBe('pair');
  expect(page.setParams.mock.calls).toEqual([[{ ...sides, pair: 'checkout: eu / us' }]]);
  page.with({ ...sides, pair: 'checkout: eu / us' });
  fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
  expect(page.setParams).toHaveBeenLastCalledWith({ cluster: 'us', namespace: 'shop', name: 'checkout', toCluster: 'eu', toNamespace: 'shop', toName: 'checkout', pair: 'checkout: us / eu' }, { history: 'push' });
});

it('says each reason why a release is not there by its own word', async () => {
  const read = async (more: Record<string, string>, rows?: Row[]) => { cleanup(); if (rows) host.rows.us = rows; open('helm-compare', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle, { ...sides, ...more }); await answers(); settle(); return said(); };
  expect(await read({ toCluster: 'gone' })).toContain('gone / shopUnknown connection');
  expect(await read({ toName: 'nobody' })).toContain('us / shopNot found');
  expect(host.runs.filter(run => !run.startsWith('helm.'))).toEqual([]);
  host.phase.us = { truncated: true } as never;
  expect(await read({ toName: 'nobody' })).toContain('us / shopNot read');
});

it('keeps the last result with its age when a cluster goes away, and says when a release was removed', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  Object.assign(host.health, { 'helm.release.lend': { ticket: 'T' }, 'helm.release.compare-with': compared() });
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers();
  expect(said()).toContain('Values 1 · Objects 2');
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  await answers(); settle();
  expect(said()).toContain('us / shopNot connectedConnect');
  expect(said()).toMatch(/ s ago · Values 1 · Objects 2/);
  expect(screen.queryByRole('button', { name: 'Compare again' })).toBeNull();
  expect(connections.connected).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await answers();
  expect(connections.connected).toEqual(['us']);
  expect(said()).toContain('No route to host');
  // It is back. Until it answers, the result is still the old one.
  delete host.health['helm.release.compare-with'];
  connections.tell(connection('eu', 'connected'), connection('us', 'connected'));
  await answers(); settle(); await answers();
  expect(said()).toMatch(/Comparing.* ago · Values 1|ago · Values 1.*Comparing/);
  connections.tell(connection('eu', 'connected'), connection('us', 'disconnected'));
  // It is back, and the release is not.
  host.rows.us = [release('other')];
  connections.tell(connection('eu', 'connected'), connection('us', 'connected'));
  await answers(); settle(); await answers();
  expect(said()).toContain('us / shopRemoved');
  expect(said()).toContain('Values 1 · Objects 2');
  // The login is gone, and with it what it read.
  connections.tell(connection('eu', 'connected'), connection('us', 'unauthorized'));
  await answers(); settle();
  expect(said()).toContain('us / shopNeeds sign-in');
  expect(said()).not.toContain('Values 1');
});

it('waits for no comparison without an end, and keeps the last one', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  Object.assign(host.health, { 'helm.release.lend': { ticket: 'T' }, 'helm.release.compare-with': compared() });
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers();
  delete host.health['helm.release.compare-with'];
  fireEvent.click(screen.getByRole('button', { name: 'Compare again' }));
  await answers();
  expect(said()).toContain('Values 1 · Objects 2');
  act(() => { vi.advanceTimersByTime(61_000); });
  await answers();
  expect(said()).toContain('No answerRetry');
  expect(said()).toMatch(/(1 min|\d+ s) ago · Values 1 · Objects 2/);
});

it('asks for the health of the two releases, and of no other one', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  host.scopes = [];
  open('helm-compare', connections.handle, sides);
  await answers();
  // The two sides are resolved by their namespace alone, without a name dimension: they lend and compare.
  const asked = [...new Set(host.scopes)].filter(scope => scope.includes('"name"'));
  const only = JSON.stringify([{ dimension: 'namespace', match: 'oneOf', values: ['shop'] }, { dimension: 'name', match: 'oneOf', values: ['checkout'] }]);
  expect(asked).toEqual([`helm:releases eu ${only}`, `helm:releases us ${only}`]);
});

it('reads the health again for another revision', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected'));
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers();
  const checks = () => host.runs.filter(run => run === 'helm.releases.health us').length, before = checks();
  expect(before).toBe(1);
  host.rows = { ...host.rows, us: [release('checkout', { revision: 9 })] };
  act(() => { for (const reader of host.readers) reader(); });
  await answers(); settle(); await answers();
  expect(checks()).toBe(2);
});

it('looks again at an upgrade that goes on, and not for ever', async () => {
  const connections = connectionsOf(connection('eu', 'connected'), connection('us', 'connected')), healthy = (word: string, revision: number) => ({ at: now, silent: [], missed: '', releases: [{ namespace: 'shop', name: 'checkout', revision, health: { state: 'known', value: { word } } }] });
  host.rows.us = [release('checkout', { revision: 9 })];
  Object.assign(host.health, { eu: healthy('ready', 3), us: healthy('progressing', 9) });
  open('helm-compare', connections.handle, sides);
  await answers(); settle(); await answers(); settle(); await answers();
  const checks = () => host.runs.filter(run => run === 'helm.releases.health us').length;
  expect(said()).toContain('Progressing');
  for (let turn = 0; turn < 20; turn += 1) { act(() => { vi.advanceTimersByTime(10_000); }); await answers(); settle(); await answers(); settle(); }
  expect(checks()).toBe(13);
});

describe('a cluster that is not read', () => {
  const ways = {
    'was lost before it answered': { phase: { phase: 'stale' } }, 'gave no answer': { phase: { phase: 'failed' } }, 'refuses the read': { phase: { phase: 'denied' } },
    'answered in part': { phase: { coverage: 'partial', message: 'Part' } }, 'is still read': { phase: { phase: 'loading' } },
  };
  const pages = ['helm-all-releases', 'helm-versions', 'helm-updates', 'helm-compare'] as const;
  const none = /\b0 (releases|updates)|No (Helm )?releases|Up to date|Nothing/;
  it.each(Object.entries(ways).flatMap(([way, { phase }]) => pages.map(page => [page, way, phase] as const)))('is not told as an empty one: %s, where it %s', async (page, _, phase) => {
    host.rows.eu = [];
    host.phase.eu = phase;
    open(page, connectionsOf(connection('eu', 'connected')).handle);
    await answers();
    expect(said()).not.toMatch(none);
  });
  it.each([['are still read', { loaded: false, failed: false }], ['could not be read', { loaded: true, failed: true }], ['are not there', { loaded: true, failed: false }]])('counts nothing where the connections %s', (_, stands) => {
    for (const page of ['helm-all-releases', 'helm-versions'] as const) {
      const { handle } = connectionsOf(), view = { ...handle.getSnapshot(), ...stands };
      open(page, { ...handle, getSnapshot: () => view } as ConnectionsHostV1);
      expect(said()).not.toMatch(/0 releases(?! loaded)/);
      expect(said()).toContain(!stands.loaded ? 'Loading…' : stands.failed ? 'Connections not read' : page === 'helm-versions' ? 'Not known' : 'No clusters');
      cleanup();
    }
    open('helm-all-releases', connectionsOf(connection('dev', 'disconnected')).handle);
    expect(said()).not.toMatch(/0 releases(?! loaded)/);
  });
  it('leaves the number of the others as what is known', () => {
    host.phase.us = { phase: 'stale' };
    host.rows.us = [];
    open('helm-all-releases', connectionsOf(connection('eu', 'connected'), connection('us', 'connected')).handle);
    expect(said()).toContain('1 release loaded');
  });
});

describe('the tile of a cluster', () => {
  const both = () => connectionsOf(connection('Quorrum', 'connected'), connection('Quorrum-away', 'disconnected')).handle;
  beforeEach(() => {
    host.rows = { Quorrum: [release('checkout'), release('orders')] };
    host.sources = [{ ...lab, installed: found('1.1.0', 'minor') }];
  });

  it('stands beside its name in the list of all releases, and in the sheet that connects one', () => {
    open('helm-all-releases', both());
    expect(untiled('Quorrum')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '1 not connected' }));
    expect(untiled('Quorrum', screen.getByRole('dialog'))).toEqual([]);
  });

  it('stands beside its name in the updates, and in the reviews that are opened together', async () => {
    open('helm-updates', both());
    await answers();
    unfold('web');
    expect(untiled('Quorrum')).toEqual([]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select 2 releases of web' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open 2 reviews…' }));
    expect(untiled('Quorrum')).toEqual([]);
  });

  it('stands beside its name where a release is chosen to compare, and where two are', async () => {
    const page = open('helm-compare', both());
    expect(untiled('Quorrum')).toEqual([]);
    page.with({ cluster: 'Quorrum', namespace: 'shop', name: 'checkout', toCluster: 'Quorrum-away', toNamespace: 'shop', toName: 'checkout' });
    await answers();
    expect(untiled('Quorrum')).toEqual([]);
  });
});
