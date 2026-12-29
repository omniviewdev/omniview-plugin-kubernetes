import type * as kit from '@omniviewdev/kit';
import { LinkProvider, MenuHost, PageTileProvider, ThemeProvider, type LinkTarget } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { callAction, jsonToValue, runAction, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import installed from './answers/installs.json';
import * as answers from './answers/rollback';
import upgraded from './answers/upgrades.json';
import { helmPages } from './contribution';
import { reviewTarget } from './fleet/links';

// The whole way of a chart of Artifact Hub, over every page that it leads through: found, looked at, installed, run, and upgraded later from the source that the install kept.
// The double keeps two rules that a test of one page does not see. A repository is in no list before the install starts, and only a page of the plugin asks the plugin without a connection.

const fake = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, version: 1, listeners: new Set<() => void>(), scope: '' as string | undefined, chosen: { chosen: { id: 'work' }, named: 'work', pending: false } as object }));
const none = vi.hoisted((): readonly HostRecord[] => []);
const store = vi.hoisted(() => { const snapshot = { phase: 'ready', value: undefined, revision: '0' }; return { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh: async () => undefined, swap: async () => ({ kind: 'swapped' }) }; });
vi.mock('@omniviewdev/runtime/ui/v2', async original => {
  const { useMemo, useSyncExternalStore } = await import('react');
  const follow = (listener: () => void) => { fake.listeners.add(listener); return () => { fake.listeners.delete(listener); }; };
  return {
    ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), runAction: vi.fn(), pluginData: () => store,
    useResolvedResourceTarget: ({ enabled, type, scope }: { readonly enabled?: boolean; readonly type: string; readonly scope?: unknown }) => {
      const key = JSON.stringify(scope);
      return { data: useMemo(() => enabled ? { targetId: 'one', target: { route: { connection: 'work' }, provider: 'kubernetes', authority: 'a', type, scope: JSON.parse(key) as unknown, representation: '' } } : undefined, [enabled, type, key]), error: null };
    },
    useBinding(binding: { readonly type: string; readonly representation?: string } | undefined) {
      useSyncExternalStore(follow, () => fake.version);
      if (!binding) return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined };
      const key = binding.type === 'helm:charts' ? 'charts' : binding.representation ?? '';
      return { data: fake.rows[key] ?? none, generation: fake.version, refresh: async () => undefined, state: { phase: 'ready', coverage: 'complete', freshness: 'live', source: { owner: 'kubernetes', key }, asOf: Date.now() } };
    },
    useConnectionReadiness: () => ({ phase: 'connected', connect: async () => undefined, connection: { name: 'work', data: { namespace: 'shop' } }, retry: async () => undefined }),
  };
});
vi.mock('@omniviewdev/kit', async original => ({ ...await original<typeof kit>(), CodeEditor: ({ value, onChange, accessibleLabel, readOnly }: kit.CodeEditorProps) => <textarea aria-label={accessibleLabel} readOnly={readOnly} value={value} onChange={({ target }) => { onChange?.(target.value); }} /> }));
vi.mock('./host', async original => ({ ...await original<typeof import('./host')>(), useServerVersion: () => undefined, useChosenConnection: () => fake.chosen, useRecordOpen: () => undefined }));

const encoded = (value: unknown) => jsonToValue(JSON.parse(JSON.stringify(value)) as Parameters<typeof jsonToValue>[0]);
const refused = (code: string) => Object.assign(new Error('Refused'), { code, title: 'Refused', message: 'Refused', detail: 'Refused', status: 409, type: 'omniview:x' });
/** What the page says to tell its tab from another of the same title. */
const tabSays: (string | undefined)[] = [];
const settle = (time = 600) => act(async () => { await vi.advanceTimersByTimeAsync(time); });
const said = () => document.body.textContent.replaceAll('\u00a0', ' ');
const named = (selector: string, name: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.getAttribute('aria-label') === name || item.textContent === name || item.textContent.startsWith(name));
async function press(name: string, selector = 'button') {
  const item = named(selector, name);
  if (!item) throw new Error(`There is no ${name} in: ${said()}`);
  if (item.getAttribute('aria-disabled') === 'true' || (item as HTMLButtonElement).disabled) throw new Error(`${name} is off: ${said()}`);
  fireEvent.click(item);
  await settle();
}
const row = (type: string, id: string, body: object, namespace?: string): HostRecord => ({ key: `row:${type}/${id}`, addressKey: `address:${type}/${id}`, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: 'a', type, id, scope: namespace ? [{ dimension: 'namespace', value: namespace }] : [] } }, coverage: { kind: 'complete', paths: [] }, representation: { id: type, revision: '1' }, ...tellBody(encoded(body) ) } }) as unknown as HostRecord;
const tell = (key: string, ...rows: readonly HostRecord[]) => act(async () => { fake.rows[key] = rows; fake.version += 1; for (const listener of fake.listeners) listener(); });

type Place = { readonly page: string; readonly params: Readonly<Record<string, string>> };
const pages = helmPages(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), () => null) as Readonly<Record<string, { readonly scope?: string; readonly Body: React.ComponentType<{ readonly context: CustomPageContextV1 }> }>>;
/** One tab of the host: a link and a page that is asked for take the place of the page that is there. */
function openTab(first: Place) {
  let at = first;
  const connections = { subscribe: () => () => undefined, getSnapshot: () => view, connect: async () => ({ ok: true }), refresh: async () => undefined };
  const view = { loaded: true, failed: false, connections: [{ key: 'work', name: 'work', labels: {}, state: 'connected', word: 'Connected', role: 'healthy' }] };
  const go = (target: LinkTarget | Place) => {
    const address = 'resource' in target ? target.resource.reference.address : undefined, to = address ? reviewTarget(address) : target as Place;
    if (!to) throw new Error(`No page shows ${JSON.stringify(target)}`);
    at = { page: to.page, params: { ...to.params as Place['params'] } };
    drawn.rerender(draw());
  };
  const draw = () => {
    const { page, params } = at, { Body, scope } = pages[page], ofPlugin = scope === 'plugin';
    fake.scope = scope;
    return <ThemeProvider themeId="void"><LinkProvider handler={{ hrefOf: () => '#', onOpen: go, resources: { hrefOf: () => '#', onOpen: resource => { go({ resource } as unknown as LinkTarget); } } }}><MenuHost><PageTileProvider tile={undefined} onQualifier={word => { tabSays.push(word); }}><Body key={page} context={{ plugin: 'kubernetes', connections, route: { page, params, ...(ofPlugin ? {} : { connection: 'work' }) }, openPage: go, setParams: (next: Place['params']) => { at = { page, params: next }; drawn.rerender(draw()); } } as unknown as CustomPageContextV1} /></PageTileProvider></MenuHost></LinkProvider></ThemeProvider>;
  };
  const drawn = render(draw());
  return { go: async (next: Place) => { act(() => { go(next); }); await settle(); }, at: () => at };
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-24T20:14:00Z') }); fake.rows = {}; fake.chosen = { chosen: { id: 'work' }, named: 'work', pending: false }; });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const NEW = '2.1.0', OLD = '2.0.0', digest = `sha256:${'b'.repeat(64)}`;
it.each(([
  ['a repository', 'https://charts.org.test', { id: 'repo:org~hub0123456789ab', kind: 'repository', label: 'org', mark: 'mark-of-org' }, { source: 'repository', repository: 'org~hub0123456789ab', mark: 'mark-of-org', chart: 'web', version: NEW, digest }],
  ['a registry', 'oci://ghcr.test/org', { id: 'oci:ghcr.test/org', kind: 'registry', label: 'ghcr.test/org', mark: '' }, { source: 'oci', reference: 'oci://ghcr.test/org/web', version: NEW, digest }],
] as const).flatMap(([from, ...rest]) => [[from, 'in no cluster', ...rest], [from, 'in the open cluster', ...rest]] as const))('goes from the search to an upgrade of what it installed from %s, %s', async (_, where, address, home, taken) => {
  const here = where === 'in the open cluster', own = here ? { catalog: 'helm-cluster-charts', chart: 'helm-cluster-chart' } : { catalog: 'helm-charts', chart: 'helm-chart' };
  const plans: Record<string, unknown>[] = [], hub = { publisher: 'Org Inc', repository: 'org', host: new URL(address).host, verified: true, official: false, stars: 4, signed: false, icon: '' };
  let kept = false;
  const release = { ...installed.plan.release }, versions = [NEW, OLD].map(version => ({ version, appVersion: '3', created: '2026-12-20T00:00:00Z', deprecated: false, kubeVersion: '', fits: 'yes', installed: 0 }));
  const reply: Record<string, (input: Record<string, unknown>) => unknown> = {
    'helm.charts.search': () => ({ hub: true, charts: [], matched: 0, total: 1, snapshot: 's', installs: 'known', sources: kept ? [{ ...home, state: 'ready', charts: 1, matched: 0 }] : [] }),
    'helm.charts.hub': () => ({ state: 'ready', total: 1, charts: [{ source: 'hub:org', name: 'web', version: NEW, description: 'A web', deprecated: false, ...hub }] }),
    'helm.charts.versions': ({ source }) => {
      const ofHub = source === 'hub:org';
      if (!ofHub && !(kept && source === home.id)) throw refused('NOT_FOUND');
      return { state: 'ready', address, mark: ofHub ? '' : home.mark, label: ofHub ? 'Artifact Hub' : home.label, total: 2, installs: 'known', versions, releases: kept ? [{ ...release, version: OLD, appVersion: '3' }] : [], ...(ofHub ? { hub } : {}) };
    },
    'helm.charts.read': ({ version }) => ({ name: 'web', version, host: hub.host, fits: 'yes', files: [{ path: 'values.yaml', kind: 'values', size: 9, state: 'text' }], trust: { digest, stated: 'none', provenance: 'notChecked' } }),
    'helm.charts.file': ({ path }) => ({ path, state: 'text', text: 'replicas: 7\n' }),
    'helm.charts.newer': () => ({ sources: kept ? [{ ...home, state: 'ready', installed: [{ at: 0, name: 'web', version: OLD, newest: NEW, step: 'minor', has: true, listed: true }] }] : [] }),
    'helm.release.install.plan': input => { plans.push(input); return { ...installed.plan, plan: `P-${where}-${home.id}`, execute: { ...installed.plan.execute, input: { ...installed.plan.execute.input, plan: `P-${where}-${home.id}` } }, expires: '2026-12-24T20:40:00Z', chart: { ...installed.plan.chart, source: 'hub', origin: `org · ${hub.host}` } }; },
    'helm.release.upgrade.plan': input => { plans.push(input); return { ...upgraded.plan, plan: `U-${where}-${home.id}`, execute: { ...upgraded.plan.execute, input: { ...upgraded.plan.execute.input, plan: `U-${where}-${home.id}` } }, release, expires: '2026-12-24T20:40:00Z', chart: { ...upgraded.plan.chart, version: NEW, from: { ...upgraded.plan.chart.from, version: OLD } } }; },
  };
  vi.mocked(callAction).mockImplementation(async ({ request }) => {
    if (!('typeTarget' in request) && !('reference' in request) && fake.scope !== 'plugin') throw refused('FORBIDDEN');
    const answer = reply[request.action]?.(valueToJSON(request.input!) as Record<string, unknown>);
    if (answer === undefined) throw refused('UNSUPPORTED');
    return encoded(answer);
  });
  vi.mocked(runAction).mockResolvedValue({ status: 'ok', value: encoded({ run: installed.succeeded.run }) } as unknown as Awaited<ReturnType<typeof runAction>>);
  const another = row('helm:repositories', 'mine', { name: 'mine', url: 'https://mine.test', mark: 'mark-of-mine', type: 'default' });
  await tell('helm-native-v1', another);

  tabSays.length = 0;
  const tab = openTab({ page: own.catalog, params: {} });
  await settle();
  fireEvent.change(document.querySelector('input[type="search"]')!, { target: { value: 'web' } });
  await settle();
  await press('Search Artifact Hub');
  await press('web', '[aria-label="Artifact Hub"] a');
  expect(tab.at()).toEqual({ page: own.chart, params: { source: 'hub:org', name: 'web' } });
  expect(tabSays.at(-1)).toBe(`org · ${hub.host}`);
  await press('Versions', '[role="tab"]');
  await press(OLD, 'a');
  const chart = tab.at();
  // The way back to the catalog, and to the same chart, stays where it is.
  await press('Chart catalog', 'nav a, nav button');
  expect(tab.at().page).toBe(own.catalog);
  await tab.go(chart);
  // The host's chooser of the cluster forgets the chart, so the page has a way that keeps it.
  if (here) {
    await press('More actions for web');
    await press('Install in another cluster…', '[role="menuitem"]');
    await press('', 'ul[aria-label="Connected"] a');
    expect(tab.at()).toEqual({ page: 'helm-install', params: { hub: 'org', chart: 'web', version: OLD, digest } });
    await tab.go(chart);
  }
  await press('Install…');
  // Outside of a cluster a person is asked for one, and once.
  if (!here) await press('', 'ul[aria-label="Connected"] a');
  expect(tab.at()).toEqual({ page: 'helm-install', params: { hub: 'org', chart: 'web', version: OLD, digest } });

  // The chart is chosen, so the values are next.
  expect(tabSays.at(-1)).toBe(`org · ${hub.host}`);
  expect(said()).toContain(`org · ${hub.host}`);
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Chart defaults"]')?.value).toBe('replicas: 7\n');
  fireEvent.change([...document.querySelectorAll('label')].find(item => item.textContent.startsWith('Namespace'))!.control!, { target: { value: release.namespace } });
  await settle();
  await press('Review');
  expect(plans.at(-1)).toMatchObject({ source: 'hub', repository: 'org', chart: 'web', version: OLD, digest });
  expect(said()).toContain(`org · ${hub.host}`);
  await press('Install on');
  expect(vi.mocked(runAction).mock.calls.map(([{ request }]) => request.action)).toEqual(['helm.release.install']);

  // The run kept the source, and is over.
  kept = true;
  await tell('helm-native-v1', another, ...(home.kind === 'repository' ? [row('helm:repositories', 'org~hub0123456789ab', { name: 'org~hub0123456789ab', label: 'org', url: address, mark: home.mark, type: 'default' })] : []));
  if (home.kind === 'repository') await tell('charts', row('helm:charts', 'org~hub0123456789ab/web', {}));
  await tell('helm.release.detail', row('helm:releases', release.name, answers.detailOf(release, [1, 'deployed']), release.namespace));
  await tell('helm.run', row('helm:runs', release.name, { ...installed.succeeded, chart: { ...installed.succeeded.chart, origin: `org · ${hub.host}` }, metadata: release }, release.namespace));
  await tab.go({ page: 'helm-run', params: release });
  expect(said()).toContain('Installed web 2.0.0');
  expect(said()).toContain(`org · ${hub.host}`);
  await press('Open release');
  expect(tab.at()).toMatchObject({ page: 'helm-release', params: release });

  await tab.go({ page: own.chart, params: { source: home.id, name: 'web', ...(home.mark ? { mark: home.mark } : {}) } });
  if (named('button', 'Use source')) await press('Use source');
  expect(tabSays.at(-1)).toBe(home.kind === 'repository' ? `org · ${hub.host}` : home.label);
  // No page said half of its words while it was reading: a tab beside it would read as one of another source.
  expect(new Set(tabSays.filter(word => word !== undefined))).toEqual(new Set([`org · ${hub.host}`, ...(home.kind === 'repository' ? [] : [home.label])]));
  await press('Upgrade', '[aria-label="Installed in"] a');
  expect(tab.at()).toMatchObject({ page: 'helm-upgrade', params: { ...release, source: home.id, chart: 'web', version: NEW } });
  await press('Review');
  expect(plans.at(-1)).toMatchObject(taken);
  await press('Upgrade on');
  expect(vi.mocked(runAction).mock.lastCall?.[0].request.action).toBe('helm.release.upgrade');
});

it('says that the cluster of a catalog is gone, and leads to the one without', async () => {
  fake.chosen = { chosen: undefined, named: undefined, pending: false, unchosen: 'work is not in the kubeconfig any more.' };
  for (const page of ['helm-cluster-charts', 'helm-cluster-chart']) {
    const tab = openTab({ page, params: page === 'helm-cluster-chart' ? { source: 'repo:lab', name: 'web' } : {} });
    await settle();
    expect(said()).toContain('work is not in the kubeconfig any more.');
    await press('Chart catalog');
    expect(tab.at()).toEqual({ page: 'helm-charts', params: {} });
    cleanup();
  }
});
