import type * as kit from '@omniviewdev/kit';
import { LinkProvider, Markdown, MenuHost, PageTileProvider } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { untiled } from '../tiles.testing';

import { chartPages as pagesOf } from '.';

const chartPages = pagesOf(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }));

// What a person reads and can do on the two pages about charts. The host is a double: it keeps what it was asked, and a test tells it what to answer.

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), useWatchedVisual: (key?: string) => { if (key && looked.at(-1) !== key) looked.push(key); },
  useBinding: (binding: unknown) => { if (binding) place.read.push(binding as never); return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined }; }, useConnections: () => ({ connections: { data: [], isPending: false } }),
  useResolvedResourceTarget: ({ enabled, route: { connection } }: { readonly enabled: boolean; readonly route: { readonly connection: string } }) => !enabled || place.slow ? nothing : place.silent ? unreached : resolved[connection],
  // The plugin's own saved data, as one window holds it.
  pluginData: () => saved.store,
}));
/** The visuals that a page asked the window to follow. */
const looked = vi.hoisted((): string[] => []);
const saved = vi.hoisted(() => {
  const listeners = new Set<() => void>(), held = {
    snapshot: { phase: 'ready', value: undefined as unknown, revision: '0' },
    set(value: unknown) { held.snapshot = { phase: 'ready', value, revision: String(Number(held.snapshot.revision) + 1) }; for (const listener of listeners) listener(); },
    store: { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => held.snapshot, refresh: async () => undefined, swap: async (_: string, value: unknown) => { held.set(value); return { kind: 'swapped' }; } },
  };
  return held;
});
const place = vi.hoisted(() => ({ silent: false, slow: false, kube: 'v1.35.0' as string | undefined, read: [] as { readonly connection: string; readonly type: string }[] }));
const nothing = vi.hoisted(() => ({ data: undefined, error: null }));
const unreached = vi.hoisted(() => ({ data: undefined, error: new Error('silent') }));
const resolved = vi.hoisted((): Record<string, unknown> => Object.fromEntries(['work', 'other'].map(connection => [connection, { data: { targetId: 'one', target: { route: { connection }, provider: 'kubernetes', authority: 'a', type: 'helm:charts', scope: [], representation: '' } }, error: null }])));
vi.mock('@omniviewdev/kit', async original => ({
  ...await original<typeof kit>(),
  CodeEditor: ({ value, accessibleLabel, select }: kit.CodeEditorProps) => <textarea aria-label={accessibleLabel} readOnly value={value} data-select={select && value.slice(select.start, select.end)} />,
  DiffEditor: ({ original: before, modified, accessibleLabel }: kit.DiffEditorProps) => <div aria-label={accessibleLabel}>{`${before} => ${modified}`}</div>,
}));
vi.mock('../host', async original => ({ ...await original<typeof import('../host')>(), useServerVersion: (_: string, connection?: string) => connection && place.kube }));

const call = vi.mocked(callAction);
type Asked = { readonly action: string; readonly input: Record<string, unknown> };
let asked: Asked[] = [], routes: string[] = [];
const connection = (key: string, state = 'connected') => ({ key, name: key, identity: { visual: `conn:kubernetes/${key}`, name: key }, labels: {}, state, word: state === 'connected' ? 'Connected' : 'Disconnected', role: state === 'connected' ? 'healthy' : 'stopped' });
/** The connections of the plugin. One that a person connects is connected. */
let clusters = [connection('work')], refusing = '';
const listeners = new Set<() => void>(), connect = vi.fn(async (key: string) => {
  if (refusing) return { ok: false, reason: refusing };
  clusters = clusters.map(item => item.key === key ? connection(key) : item);
  view = { ...view, connections: clusters };
  for (const listener of listeners) listener();
  return { ok: true };
});
let view = { loaded: true, failed: false, connections: clusters };
const connections = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => view, connect, refresh: async () => undefined };
const among = (...list: typeof clusters) => { clusters = list; view = { loaded: true, failed: false, connections: list }; };
/** What a link to a page in a cluster says of it. */
const inCluster = (cluster: string, type: string, id: string, scope: Record<string, string>) => ({ plugin: 'kubernetes', connection: cluster, reference: { address: { provider: 'kubernetes', type, id, scope: Object.entries(scope).map(([dimension, value]) => ({ dimension, value })) } } });
/** Answers by the action. An error is thrown, as the host does it. */
function answer(answers: Readonly<Record<string, unknown>>) {
  call.mockImplementation(async ({ request: { action, input, route } }) => {
    routes.push(route.connection);
    const question = { action, input: valueToJSON(input!) as Record<string, unknown> };
    asked.push(question);
    const found: unknown = answers[action], value: unknown = typeof found === 'function' ? (found as (input: Asked['input']) => unknown)(question.input) : found;
    if (value instanceof Error) throw value;
    return jsonToValue(JSON.parse(JSON.stringify(value)) as Parameters<typeof jsonToValue>[0]);
  });
}
const refusal = (code: string, field?: string) => Object.assign(new Error('Refused'), { code, title: 'Refused', message: 'Refused', detail: 'Refused', status: 409, type: 'omniview:x', ...(field ? { fields: { [field]: 'Refused' } } : {}) });
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });

/** What the page says to tell its tab from another of the same title. */
let tabSays: string | undefined;
/** The addresses that the host was asked to open. */
const external = vi.fn(async (_address: string) => ({ ok: true as const }));
async function show(page: keyof typeof chartPages, given: Record<string, string>) {
  const opened: unknown[] = [], { Body } = chartPages[page];
  let params: Readonly<Record<string, string>> = given;
  const view = () => <LinkProvider handler={{ hrefOf: ({ page: to, params: more }) => `#${to}?${new URLSearchParams(more).toString()}`, onOpen: target => { opened.push(target); }, resources: { hrefOf: () => '#', onOpen: target => { opened.push(target); } }, external }}><MenuHost><PageTileProvider tile={undefined} onQualifier={word => { tabSays = word; }}><Body context={{ plugin: 'kubernetes', connections, route: { page, params }, openPage: (target: unknown) => { opened.push(target); }, setParams: (next: typeof params) => { params = next; drawn.rerender(view()); } } as unknown as CustomPageContextV1} /></PageTileProvider></MenuHost></LinkProvider>;
  const drawn = render(view());
  await settle();
  return { opened, params: () => params, go: (next: Record<string, string>) => { params = next; drawn.rerender(view()); } };
}
const said = () => { const copy = document.body.cloneNode(true) as Element; for (const item of copy.querySelectorAll('[hidden], style')) item.remove(); return copy.textContent.replaceAll('\u00a0', ' '); };
const button = (name: string) => [...document.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === name || item.textContent.startsWith(name))!;
const press = async (name: string) => { fireEvent.click(button(name)); await settle(); };
const search = () => document.querySelector<HTMLInputElement>('input[type="search"]')!;

const chart = (name: string, more: object = {}) => ({ source: 'repo:lab', name, version: '1.0.0', appVersion: '3', description: `About ${name}`, type: 'application', deprecated: false, created: '2026-12-20T00:00:00Z', versions: 2, installed: 0, update: false, ...more });
const catalog = (charts: readonly object[], more: object = {}) => ({ charts, matched: charts.length, total: 10_000, snapshot: 's', installs: 'known', sources: [{ id: 'repo:lab', kind: 'repository', label: 'lab', state: 'ready', charts: 9, matched: charts.length, fetched: '2026-12-23T00:00:00Z' }], ...more });
const versions = (more: object = {}) => ({ state: 'ready', mark: 'm', total: 2, cluster: 'v1.35.0', installs: 'known', releases: [], versions: ['1.1.0', '1.0.0'].map(version => ({ version, appVersion: '3', created: '2026-12-20T00:00:00Z', deprecated: false, kubeVersion: '', fits: 'unstated', installed: 0 })), ...more });
const contents = (more: object = {}) => ({
  name: 'web', version: '1.1.0', appVersion: '3', description: 'Serves', type: 'application', deprecated: false, kubeVersion: '>=1.30.0', fits: 'yes', cluster: 'v1.35.0', home: 'https://web.test', sources: [], maintainers: [{ name: 'Ann' }], licence: { text: 'MIT' },
  dependencies: [{ name: 'db', version: '1.x', locked: '1.4.0', repository: 'https://db.test', condition: 'db.on', included: true }], crds: [{ name: 'ws.x.test', kind: 'W', versions: ['v1'], path: 'crds/w.yaml' }], images: [{ image: 'org/web:1', path: 'image' }], imagesFrom: 'defaults',
  fields: [{ path: 'image.tag', type: 'string', description: 'The tag', default: '"1"', required: true, line: 2, from: 'schema' }, { path: 'other', type: 'integer', line: 3, from: 'values' }], remoteSchema: false,
  files: [{ path: 'README.md', kind: 'readme', size: 9, state: 'text' }, { path: 'templates/a.yaml', kind: 'template', size: 9, state: 'text' }, { path: 'values.yaml', kind: 'values', size: 9, state: 'text' }], more: {},
  trust: { digest: `sha256:${'a'.repeat(64)}`, stated: 'matches', manifestDigest: '', provenance: 'unsigned' }, ...more,
});
const texts: Readonly<Record<string, string>> = { 'README.md': '# Web\n\n<script>alert(1)</script>\n\n![badge](https://spy.test/a.png) [docs](https://docs.test)', 'values.yaml': 'image:\n  tag: "1"\nother: 1\n', 'templates/a.yaml': 'kind: {{ .Values.kind }}' };
/** What the sources have of the charts that run: each by its id with the versions that it lists. */
const newer = (sources: Readonly<Record<string, readonly string[]>>) => ({ charts }: Asked['input']) => ({ sources: Object.entries(sources).map(([id, listed]) => ({ id, label: id.replace(/^\w+:/, ''), mark: 'm', address: id === 'repo:lab' ? '' : 'oci://ghcr.test/org', state: id.startsWith('oci:') ? 'notListed' : 'ready',
  installed: (charts as readonly { readonly name: string; readonly version: string }[]).map(({ name, version }, at) => ({ at, name, version, newest: '1.1.0', step: 'minor', deprecated: false, has: listed.includes(version), listed: !id.startsWith('oci:') && listed.includes(version) })) })) });
const outline = (more: object = {}) => ({
  state: 'ready', where: '', needs: [], kube: 'v1.35.0', appVersion: '3', kubeVersion: '', objects: 5, kinds: [{ kind: 'Service', group: '', count: 2, cluster: false, file: 'templates/a.yaml' }, { kind: 'StatefulSet', group: 'apps', count: 1, cluster: false, file: 'templates/b.yaml' }],
  data: { places: ['claims', 'temporary'], claims: 2, bytes: 9 * 1024 ** 3, unsized: 0, kept: 1 }, requests: { cpu: 250, memory: 512 * 1024 ** 2, nodeCpu: 0, nodeMemory: 0, containers: 3, bare: 1, jobs: false }, images: ['org/web:1'], cluster: 0, others: [], strange: [], grants: [], unknown: false, ...more,
});
const chartAnswers = { 'helm.charts.render': outline(), 'helm.charts.versions': versions(), 'helm.charts.read': contents(), 'helm.charts.file': ({ path }: Asked['input']) => ({ path, state: 'text', text: texts[path as string] }) };
const web = { source: 'repo:lab', name: 'web' };
/** The registries that are sources of this computer. */
const listing = (...ids: readonly string[]) => ({ 'helm.charts.search': catalog([], { sources: ids.map(id => ({ id, label: id.slice(4), state: 'notListed', charts: 0, matched: 0 })) }) });

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get(this: HTMLElement) { return this.hasAttribute('data-ov-item') ? 80 : 1200; } }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
// The kit loads the code that draws Markdown when the first text is there. On a busy machine that takes seconds, so it is here before a test begins.
beforeAll(async () => {
  render(<Markdown source="# Here" />);
  while (!document.querySelector('h1')) await act(async () => { await new Promise(done => { setTimeout(done); }); });
  cleanup();
}, 60_000);
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-25T00:00:00Z') }); asked = []; routes = []; refusing = ''; place.silent = false; place.slow = false; place.kube = 'v1.35.0'; place.read = []; connect.mockClear(); among(connection('work')); });
// The kit gives its turns with a timer. One that is left behind here would never come, and nothing more would be drawn in the next test.
afterEach(() => { cleanup(); vi.runOnlyPendingTimers(); vi.useRealTimers(); });

it('searches with each key, and keeps the charts in sight until the next answer', async () => {
  answer({ 'helm.charts.search': ({ query }: Asked['input']) => catalog(query === 'red' ? [chart('redis', { installed: 2, update: true })] : [chart('web', { installed: 1 }), chart('old', { deprecated: true })]) });
  const page = await show('helm-charts', {});
  expect(said()).toContain('2 charts');
  expect(said()).toMatch(/web.*Installed.*old.*Deprecated/);
  act(() => { fireEvent.change(search(), { target: { value: 'red' } }); });
  expect(said()).toContain('About web');
  await settle();
  expect(asked.at(-1)?.input).toMatchObject({ query: 'red', offset: 0, sources: [], installed: false });
  expect(said()).toContain('Update');
  expect(said()).not.toContain('About web');
  fireEvent.keyDown(search(), { key: 'Enter' });
  await settle();
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'repo:lab', name: 'redis' } }]);
  expect(document.querySelectorAll('img')).toHaveLength(0);
});

it('counts what matches a search, and says of how many', async () => {
  answer({ 'helm.charts.search': ({ query }: Asked['input']) => catalog([chart('redis')], query ? { matched: 300, next: 200 } : {}) });
  await show('helm-charts', {});
  expect(said()).not.toContain('in your sources');
  act(() => { fireEvent.change(search(), { target: { value: 'red' } }); });
  await settle();
  expect(said()).toContain('300 charts');
  expect(said()).toContain('10,000 charts in your sources');
});

it('goes from the search into the results and back with the arrow keys', async () => {
  answer({ 'helm.charts.search': catalog([chart('a'), chart('b')]) });
  await show('helm-charts', { view: 'list' });
  search().focus();
  const down = () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); };
  down();
  expect(document.activeElement?.textContent).toBe('a');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(search());
});

it('reads further pages, and begins again when an index changed between two of them', async () => {
  let snapshot = 'one';
  answer({ 'helm.charts.search': ({ offset }: Asked['input']) => {
    if (offset === 100 && asked.length === 2) snapshot = 'two';
    return catalog(Array.from({ length: 100 }, (_, at) => chart(`${snapshot}-${Number(offset) + at}`)), { snapshot, matched: 300, ...(Number(offset) < 200 ? { next: Number(offset) + 100 } : {}) });
  } });
  await show('helm-charts', {});
  await settle();
  await settle();
  expect(asked.map(({ input }) => input.offset)).toEqual([0, 100, 0, 100]);
  expect(said()).not.toContain('one-0');
  await press('Show more');
  expect(asked.at(-1)?.input.offset).toBe(200);
  expect(button('Show more')).toBeUndefined();
});

it('takes no chart out of sight while it asks again for the releases, or when a person comes back', async () => {
  answer({ 'helm.charts.search': ({ offset }: Asked['input']) => catalog(Array.from({ length: 10 }, (_, at) => chart(`c-${Number(offset) + at}`)), { matched: 30, installs: 'unknown', ...(Number(offset) < 20 ? { next: Number(offset) + 10 } : {}) }) });
  await show('helm-charts', { cluster: 'work' });
  await settle();
  await settle();
  const shown = () => said().match(/About c-/g)?.length;
  expect(shown()).toBe(30);
  const soon = call.getMockImplementation()!, seen = new Set<number | undefined>();
  call.mockImplementation(async options => { await new Promise(done => { setTimeout(done, 50); }); return soon(options); });
  const before = asked.length;
  for (let time = 0; time < 40; time += 1) { if (time === 20) window.dispatchEvent(new Event('focus')); await act(async () => { await vi.advanceTimersByTimeAsync(50); }); seen.add(shown()); }
  expect(asked.length).toBeGreaterThan(before);
  expect([...seen]).toEqual([30]);
});

it('shows as many charts as a person asked for after the cluster is gone', async () => {
  answer({ 'helm.charts.search': ({ offset }: Asked['input']) => catalog(Array.from({ length: 100 }, (_, at) => chart(`c-${Number(offset) + at}`, { installed: 1 })), { matched: 300, ...(Number(offset) < 200 ? { next: Number(offset) + 100 } : {}) }) });
  await show('helm-charts', {});
  await settle();
  await press('Show more');
  await settle();
  const shown = () => said().match(/About c-/g)?.length;
  expect(shown()).toBe(300);
  among(connection('work', 'disconnected'));
  act(() => { for (const listener of listeners) listener(); });
  expect(shown()).toBe(300);
  expect(document.querySelector('[data-results]')?.textContent).not.toContain('Installed');
  for (let look = 0; look < 4; look += 1) await settle();
  expect(shown()).toBe(300);
}, 30_000);

it('shows the charts of the sources that are read, and asks again for the others', async () => {
  const sources = (state: string) => [{ id: 'repo:lab', label: 'lab', state: 'ready', charts: 1, matched: 1 }, { id: 'repo:bitnami', label: 'bitnami', state, charts: 0, matched: 0 }];
  let state = 'reading';
  answer({ 'helm.charts.search': () => catalog(state === 'ready' ? [chart('web'), chart('late')] : [chart('web')], { sources: sources(state), snapshot: state }) });
  await show('helm-charts', {});
  expect(said()).toContain('Reading bitnami');
  expect(said()).toContain('About web');
  state = 'ready';
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  expect(said()).toContain('About late');
  expect(said()).not.toContain('Reading bitnami');
  const before = asked.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(asked).toHaveLength(before);
});

it('says of each source by its state why it has no charts, and opens a chart of a registry by its name', async () => {
  const sources = [{ id: 'repo:lab', label: 'lab', state: 'notFetched', charts: 0, matched: 0 }, { id: 'oci:ghcr.test/org', label: 'ghcr.test/org', state: 'notListed', charts: 0, matched: 0 }];
  answer({ 'helm.charts.search': catalog([], { sources, total: 0, installs: 'unknown' }) });
  await show('helm-charts', {});
  expect(said()).toContain('labNot fetched');
  expect(said()).not.toContain('No listing');
  cleanup();
  const { opened } = await show('helm-charts', { source: 'repo:lab' });
  await press('Open source');
  expect(opened).toEqual([{ page: 'helm-sources', params: { source: 'repo:lab' } }]);
  cleanup();
  await show('helm-charts', { show: 'installed' });
  expect(said()).toContain('Releases not read');
  cleanup();
  const page = await show('helm-charts', { source: 'oci:ghcr.test/org' });
  const field = document.querySelector<HTMLInputElement>('input[type="text"]')!;
  fireEvent.change(field, { target: { value: 'web' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await settle();
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'oci:ghcr.test/org', name: 'web' } }]);
});

it('draws a readme without its HTML and pictures, and what is known of the package without a verdict', async () => {
  answer(chartAnswers);
  const page = await show('helm-chart', web);
  expect(asked.map(({ action, input }) => `${action} ${String(input.version ?? '')}`)).toEqual(['helm.charts.versions ', 'helm.charts.read 1.1.0', 'helm.charts.render 1.1.0', 'helm.charts.file 1.1.0']);
  expect(document.querySelectorAll('img, script')).toHaveLength(0);
  for (const text of ['Kubernetes: >=1.30.0', 'Source digestMatches', 'Not signed', 'Not installed', 'MIT', 'Ann']) expect(said()).toContain(text);
  await press('Install…');
  fireEvent.click(document.querySelector('ul[aria-label="Connected"] a')!);
  expect(page.opened).toEqual([inCluster('work', 'helm:install-review', 'web', { repository: 'lab', mark: 'm', chart: 'web', version: '1.1.0', digest: `sha256:${'a'.repeat(64)}` })]);
});

it.each([['unsigned', 'Not signed'], ['notVerified', 'Not verified'], ['notChecked', 'Not checked'], ['later', 'Not checked']])('says of a signature only what somebody looked at: %s', async (provenance, word) => {
  answer({ ...chartAnswers, 'helm.charts.read': contents({ trust: { digest: `sha256:${'a'.repeat(64)}`, stated: 'matches', manifestDigest: '', provenance } }) });
  await show('helm-chart', web);
  expect(['Not signed', 'Not verified', 'Not checked'].filter(text => said().includes(`Signature${text}`))).toEqual([word]);
});

it('shows where a link of a readme leads, whatever its author says, and opens that through the host', async () => {
  answer({ ...chartAnswers, 'helm.charts.file': { path: 'README.md', state: 'text', text: '[https://good.test](https://bad.test/x "https://good.test")' } });
  external.mockClear();
  await show('helm-chart', web);
  const link = document.querySelector<HTMLElement>('section[aria-label="Readme of web"] [role="link"]')!;
  expect(link.textContent).toContain('bad.test');
  expect(link.dataset.ovTip).toBe('https://bad.test/x');
  expect(document.querySelector('a[href="https://bad.test/x"]')).toBeNull();
  fireEvent.click(link);
  expect(external.mock.calls).toEqual([['https://bad.test/x']]);
});

it('lists the headings of the readme beside it, and none while it is shown as text', async () => {
  answer({ ...chartAnswers, 'helm.charts.file': { path: 'README.md', state: 'text', text: `# Web\n\n## Install\n\n## Upgrade\n\n${`${'a'.repeat(1000)}\n\n`.repeat(250)}` } });
  await show('helm-chart', web);
  const listed = () => [...document.querySelectorAll('nav[aria-label="Outline"] [role="link"]')].map(link => link.textContent);
  expect(listed()).toEqual(['Install', 'Upgrade']);
  await press('Show all as text');
  expect(listed()).toEqual([]);
});

it.each([
  ['with one release', versions({ releases: [{ namespace: 'shop', name: 'front', version: '1.0.0' }] }), '1.0.0 · shop'],
  ['with five releases', versions({ releases: ['e', 'd', 'c', 'b', 'a'].map(name => ({ namespace: 'shop', name, version: '1.0.0' })) }), '+4 · All clusters'],
  ['with none', versions({ releases: [] }), 'Not installed'],
  ['with no cluster to ask', versions({ installs: 'unknown', cluster: '' }), 'Unknown'],
  ['with a failure', refusal('UNAVAILABLE'), 'Unknown'],
])('keeps the place of what is installed from the first frame, where the versions answer after the chart: %s', async (_, late, word) => {
  answer({ ...chartAnswers, 'helm.charts.versions': late });
  const given = call.getMockImplementation()!;
  let release = () => {};
  const gate = new Promise<void>(done => { release = done; });
  call.mockImplementation(async asking => { if (asking.request.action === 'helm.charts.versions') await gate; return given(asking); });
  await show('helm-chart', { ...web, version: '1.1.0' });
  const card = () => [...document.querySelectorAll('[data-ov-part="section-card"]')].find(item => item.querySelector('h2')?.textContent.startsWith('Installed in'));
  // One release of two lines.
  const lines = () => [...card()!.querySelectorAll('li')].map(item => item.children.length);
  expect(said()).toContain('Source digestMatches');
  expect(card()?.textContent).toContain('Reading releases');
  expect(lines()).toEqual([2]);
  release();
  await settle();
  expect(card()?.textContent).toContain(word);
  expect(lines()).toEqual([2]);
});

it('keeps the line of the description while another version is read, and before the first one is', async () => {
  const about = () => document.querySelector('[class*=summary]')?.textContent;
  answer({ ...chartAnswers, 'helm.charts.read': ({ version }: Asked['input']) => contents({ version, description: `What ${String(version)} is` }) });
  const given = call.getMockImplementation()!;
  let release = () => {}, gate = new Promise<void>(done => { release = done; });
  call.mockImplementation(async asking => { if (asking.request.action === 'helm.charts.read') await gate; return given(asking); });
  const page = await show('helm-chart', { ...web, version: '1.0.0' });
  expect(about()).toBe('\u00a0');
  release();
  await settle();
  expect(about()).toBe('What 1.0.0 is');
  gate = new Promise<void>(done => { release = done; });
  page.go({ ...web, version: '1.1.0' });
  await settle();
  expect(about()).toBe('What 1.0.0 is');
  release();
  await settle();
  expect(about()).toBe('What 1.1.0 is');
});

it('says that there is no readme where the file is empty', async () => {
  answer({ ...chartAnswers, 'helm.charts.file': { path: 'README.md', state: 'text', text: ' \n' } });
  await show('helm-chart', web);
  expect(said()).toContain('No readme');
});

it('shows a readme as text where the page holds only a part of it, and keeps the focus on the button', async () => {
  answer({ ...chartAnswers, 'helm.charts.file': { path: 'README.md', state: 'text', text: `# Web\n\n${`${'a'.repeat(1000)}\n\n`.repeat(250)}` } });
  await show('helm-chart', web);
  expect(said()).not.toContain('Cut here');
  for (const [name, next] of [['Show all as text', 'Show formatted'], ['Show formatted', 'Show all as text']] as const) {
    button(name).focus();
    await press(name);
    expect(document.activeElement?.textContent).toBe(next);
  }
});

it('cuts a long readme at the end of a line, says so, and shows all of it as text', async () => {
  const lines = `${'a'.repeat(1000)}\n\n`.repeat(420);
  answer({ ...chartAnswers, 'helm.charts.file': { path: 'README.md', state: 'text', text: `# Web\n\n${lines}The end` } });
  await show('helm-chart', web);
  expect(said()).toContain('Cut here');
  expect(document.querySelectorAll('section[aria-label="Readme of web"]')).toHaveLength(1);
  await press('Show all as text');
  expect((document.querySelector('[aria-label="Readme of web"]') as HTMLTextAreaElement).value).toMatch(/The end$/);
  await press('Show formatted');
  expect(document.querySelectorAll('section[aria-label="Readme of web"]')).toHaveLength(1);
  expect(said()).toContain('Cut here');
});

it('asks for each file of the package on screen, and reads the chart again when there is another one', async () => {
  answer({ ...chartAnswers, 'helm.charts.file': refusal('CONFLICT', '/digest') });
  await show('helm-chart', web);
  expect(asked.at(-1)?.input).toMatchObject({ path: 'README.md', digest: `sha256:${'a'.repeat(64)}` });
  asked = [];
  await press('Retry');
  expect(asked[0]?.action).toBe('helm.charts.read');
});

it('says where a chart is installed, and where nobody knows whether the release is from here', async () => {
  answer({ ...chartAnswers, 'helm.charts.versions': versions({ releases: [{ namespace: 'b', name: 'stranger', version: '9.9.9' }, { namespace: 'shop', name: 'front', version: '1.0.0' }] }), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }) });
  const page = await show('helm-chart', web);
  const rows = () => [...document.querySelectorAll('ul[aria-label="Installed in"] > li')], [first] = rows();
  expect(rows().map(row => row.textContent)).toEqual([expect.stringMatching(/front.*\+1 · All clusters/)]);
  fireEvent.click(first.querySelector('a')!);
  fireEvent.click([...first.querySelectorAll('a')].find(link => link.textContent === '+1')!);
  expect(page.opened).toEqual([inCluster('work', 'helm:releases', 'front', { namespace: 'shop' }), { page: 'helm-all-releases', params: { chart: 'web', cluster: 'work' } }]);
  cleanup();
  answer({ ...chartAnswers, 'helm.charts.versions': versions({ releases: [{ namespace: 'b', name: 'stranger', version: '9.9.9' }] }), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }) });
  await show('helm-chart', web);
  expect(rows()[0].querySelector('[aria-label^="Source?"]')).not.toBeNull();
  cleanup();
  answer({ ...chartAnswers, 'helm.charts.versions': versions({ installs: 'unknown' }) });
  await show('helm-chart', web);
  expect(said()).not.toContain('Not installed');
});

it('shows the default values with what the schema says beside, and the line of a value', async () => {
  answer(chartAnswers);
  await show('helm-chart', { ...web, tab: 'values', field: 'image.tag' });
  expect(said()).toContain('The tag');
  expect(document.querySelector('[aria-label="Default values"]')?.getAttribute('data-select')).toBe('  tag: "1"');
});

it('compares a version with the one on screen, down to the text of a template', async () => {
  const none = { items: [], more: 0 };
  answer({ ...chartAnswers, 'helm.charts.compare': { values: { items: [{ path: 'image.tag', change: 'changed', before: '"1"', after: '"2"' }], more: 4 }, schema: none, images: none, dependencies: none, templates: { items: [{ path: 'templates/a.yaml', change: 'changed' }], more: 0 } } });
  await show('helm-chart', { ...web, tab: 'versions' });
  await press('Compare 1.0.0 with 1.1.0');
  expect(asked.at(-1)).toEqual({ action: 'helm.charts.compare', input: { ...web, from: '1.0.0', to: '1.1.0' } });
  expect(said()).toContain('image.tag');
  expect(said()).not.toContain('Schema');
  await press('templates/a.yaml');
  expect(asked.slice(-2).map(({ input }) => input.version).sort()).toEqual(['1.0.0', '1.1.0']);
  expect(said()).toContain('kind: {{ .Values.kind }} => kind: {{ .Values.kind }}');
});

it('leads from a chart to its source, to its releases in all clusters, and from a comparison to the review of an upgrade', async () => {
  const none = { items: [], more: 0 }, front = { namespace: 'shop', name: 'front', version: '1.0.0' };
  answer({ ...chartAnswers, 'helm.charts.versions': versions({ releases: [front, { namespace: 'b', name: 'stranger', version: '0.9.0' }] }), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }), 'helm.charts.compare': { values: none, schema: none, images: none, dependencies: none, templates: none } });
  const page = await show('helm-chart', web), follow = (name: string) => { fireEvent.click([...document.querySelectorAll('a')].find(link => link.textContent === name)!); };
  follow('lab');
  follow('All clusters');
  expect(page.opened).toEqual([{ page: 'helm-sources', params: { source: 'repo:lab' } }, { page: 'helm-all-releases', params: { chart: 'web' } }]);
  cleanup();
  const compared = await show('helm-chart', { ...web, tab: 'versions', from: '1.0.0' });
  // Another chart of the name is offered nothing.
  expect(button('Upgrade stranger…')).toBeUndefined();
  follow('Upgrade front…');
  expect(compared.opened).toEqual([inCluster('work', 'helm:upgrade-review', 'front', { namespace: 'shop', source: 'repo:lab', chart: 'web', version: '1.1.0', mark: 'm', digest: `sha256:${'a'.repeat(64)}` })]);
});

it('asks only for the source that its address meant, and leads to nothing of another one', async () => {
  const changed = refusal('CONFLICT', '/source');
  answer({ ...chartAnswers, 'helm.charts.versions': changed, 'helm.charts.read': changed });
  await show('helm-chart', { ...web, version: '1.1.0', mark: 'old' });
  expect(asked.map(({ input }) => input.mark)).toEqual(['old', 'old']);
  expect(said()).toContain('Source changed');
  expect(button('Install…')?.getAttribute('aria-disabled') ?? 'none').not.toBe('false');
});

it('lists every release that can be upgraded under one button', async () => {
  const releases = ['g', 'c', 'a', 'f', 'b', 'e', 'd'].map(name => ({ namespace: 'shop', name, version: '1.0.0' })), failed = new Error('none');
  answer({ ...chartAnswers, 'helm.charts.versions': versions({ releases }), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }), 'helm.charts.compare': failed });
  const compared = await show('helm-chart', { ...web, tab: 'versions', from: '1.0.0' });
  await press('Upgrade…');
  const items = [...document.querySelectorAll('ul[aria-label="Releases"] a')];
  expect(items.map(item => item.textContent.replace('shop', ''))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  fireEvent.click(items[6]);
  await settle();
  expect(document.querySelector('dialog')).toBeNull();
  expect(compared.opened).toMatchObject([{ connection: 'work', reference: { address: { type: 'helm:upgrade-review', id: 'g' } } }]);
});

it('offers an upgrade to a release that a registry can be the source of, and the choice for one that it cannot', async () => {
  saved.set(undefined);
  const source = 'oci:ghcr.test/org', address = 'oci://ghcr.test/org';
  const releases = [{ namespace: 'shop', name: 'front', version: '1.0.0' }, { namespace: 'shop', name: 'other', version: '0.9.0' }, { namespace: 'shop', name: 'newer', version: '2.0.0' }];
  // The page of a chart shows the first release of it.
  const open = (name: string) => { cleanup(); answer({ ...chartAnswers, ...listing(source), 'helm.charts.versions': versions({ address, releases: releases.filter(release => release.name === name) }), 'helm.charts.newer': newer({ [source]: ['1.0.0'] }) }); return show('helm-chart', { source, name: 'web' }); };
  const row = (name: string) => [...document.querySelectorAll('ul[aria-label="Installed in"] > li')].find(item => item.textContent.includes(name))!;
  const buttons = (name: string) => [...row(name).querySelectorAll('button, a')].map(item => item.textContent).filter(text => /…|Use|Forget/.test(text));
  await open('front');
  expect(buttons('front')).toEqual(['Upgrade…']);
  await open('newer');
  expect(buttons('newer')).toEqual([]);
  const page = await open('other');
  expect(buttons('other')).toEqual(['Use source']);
  fireEvent.click(row('other').querySelector('button')!);
  await settle();
  // The same choice as in the updates of all clusters.
  expect(saved.snapshot.value).toEqual({ version: 1, entries: { work: { 'shop/other': { chart: 'web', source, mark: 'm' } } } });
  expect(row('other').textContent).toContain('Chosen');
  fireEvent.click([...row('other').querySelectorAll('a')].find(item => item.textContent === 'Upgrade…')!);
  expect(page.opened).toEqual([inCluster('work', 'helm:upgrade-review', 'other', { namespace: 'shop', source, chart: 'web', version: '1.1.0', digest: `sha256:${'a'.repeat(64)}` })]);
  await press('Forget choice');
  expect(buttons('other')).toEqual(['Use source']);
  cleanup();
  // Who chose another source for a release is not offered this one's version.
  saved.set({ version: 1, entries: { work: { 'shop/front': { chart: 'web', source: 'repo:lab', mark: 'other' } } } });
  await open('front');
  expect(buttons('front')).toEqual(['Use source']);
  saved.set(undefined);
});

it('offers no upgrade while more than one source has the installed version, or the chosen one is gone', async () => {
  const releases = [{ namespace: 'shop', name: 'front', version: '1.0.0' }], given = { ...chartAnswers, 'helm.charts.versions': versions({ releases }) };
  const row = () => [...document.querySelectorAll('ul[aria-label="Installed in"] > li')].find(item => item.textContent.includes('front'))!, buttons = () => [...row().querySelectorAll('button, a')].map(item => item.textContent).filter(text => /…|Use/.test(text));
  saved.set(undefined);
  answer({ ...given, 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'], 'repo:other': ['1.0.0'] }) });
  await show('helm-chart', web);
  expect(buttons()).toEqual(['Use source']);
  expect(row().querySelector('[aria-label="Several sources"]')).not.toBeNull();
  cleanup();
  await show('helm-chart', { ...web, tab: 'versions', from: '1.0.0' });
  expect(button('Upgrade front…')).toBeUndefined();
  cleanup();
  saved.set({ version: 1, entries: { work: { 'shop/front': { chart: 'web', source: 'repo:gone', mark: 'other' } } } });
  answer({ ...given, 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }) });
  await show('helm-chart', web);
  expect(buttons()).toEqual(['Use source']);
  saved.set(undefined);
  cleanup();
  // Nobody knows yet, or the answer failed.
  answer({ ...given, 'helm.charts.newer': refusal('UNAVAILABLE') });
  await show('helm-chart', web);
  expect(buttons()).toEqual([]);
});

it('reads charts with no connected cluster, connects none, and says that nobody knows what is installed', async () => {
  answer({ ...chartAnswers, 'helm.charts.search': catalog([chart('web')], { installs: 'unknown' }), 'helm.charts.versions': versions({ installs: 'unknown', cluster: '' }) });
  for (const list of [[], [connection('work', 'disconnected')]]) {
    among(...list);
    await show('helm-charts', {});
    expect(said()).toContain('1 chart');
    expect(document.querySelector('[aria-label="Installed in"]')).toBeNull();
    cleanup();
    await show('helm-chart', web);
    expect(said()).toMatch(/Installed in\s*Unknown/);
    expect(said()).toContain('Source digestMatches');
    cleanup();
  }
  expect(new Set(routes)).toEqual(new Set(['']));
  expect(connect).not.toHaveBeenCalled();
});

it('asks through the cluster that the address names and never another, chooses none of several, and asks the plugin where that one is silent', async () => {
  answer({ 'helm.charts.search': catalog([chart('web', { installed: 1 })]) });
  among(connection('away', 'disconnected'), connection('other'), connection('work'));
  for (const params of [{}, { cluster: 'away' }, { cluster: 'gone' }] as Record<string, string>[]) {
    await show('helm-charts', params);
    expect(new Set(routes)).toEqual(new Set(['']));
    expect(said()).toContain('Choose cluster');
    cleanup();
    routes = [];
  }
  const page = await show('helm-charts', { cluster: 'work' });
  expect(new Set(routes)).toEqual(new Set(['work']));
  fireEvent.click(document.querySelector('[data-results] a')!);
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'repo:lab', name: 'web', cluster: 'work' } }]);
  cleanup();
  routes = [];
  place.silent = true;
  await show('helm-charts', { cluster: 'work' });
  expect(said()).toContain('1 chart');
  expect(new Set(routes)).toEqual(new Set(['']));
});

it('asks for the cluster of an install, connects one there, and says why one did not', async () => {
  answer(chartAnswers);
  among(connection('other', 'disconnected'));
  const { opened } = await show('helm-chart', web), digest = `sha256:${'a'.repeat(64)}`;
  await press('Install…');
  expect(opened).toEqual([]);
  expect(connect).not.toHaveBeenCalled();
  refusing = 'Login refused';
  await press('Connect');
  expect(document.querySelector('ul[aria-label="Not connected"]')?.textContent).toContain('Login refused');
  expect(said()).toContain('Login refused');
  refusing = '';
  await press('Connect');
  const row = document.querySelector('ul[aria-label="Connected"] a')!;
  expect(row.textContent).toContain('other');
  expect(row.closest('li')!.textContent).toContain('Install here');
  fireEvent.click(row);
  await settle();
  // The review stands in a tab of its own: a dialog that stayed in this one would hold the whole window.
  expect(document.querySelector('dialog')).toBeNull();
  expect(opened).toEqual([inCluster('other', 'helm:install-review', 'web', { repository: 'lab', mark: 'm', chart: 'web', version: '1.1.0', digest })]);
});

it('says in the row of a cluster why it is not connected, as the host tells it', async () => {
  answer(chartAnswers);
  among({ ...connection('down', 'unreachable'), reason: 'connection refused.' }, { ...connection('quiet', 'disconnected') });
  await show('helm-chart', web);
  await press('Install…');
  const rows = [...document.querySelectorAll('ul[aria-label="Not connected"] > li')].map(row => row.textContent);
  expect(rows[0]).toContain('connection refused');
  expect(rows[1]).toBe('Connect quietDisconnectedConnect');
  // Each has a name of its own for a screen reader.
  expect(document.querySelectorAll('ul[aria-label="Not connected"] > li > button')).toHaveLength(2);
});

it.each([[{ kubeVersion: '', fits: 'unstated' }, 'Kubernetes: any'], [{ kubeVersion: '>=1.99.0', fits: 'no' }, 'Needs Kubernetes >=1.99.0'], [{ kubeVersion: '>=1.30.0', fits: 'unknown' }, 'Kubernetes: >=1.30.0'], [{ kubeVersion: '', fits: 'unknown' }, 'Kubernetes: unknown']])('says which Kubernetes a chart asks for: %o', async (more, word) => {
  answer({ ...chartAnswers, 'helm.charts.read': contents(more) });
  await show('helm-chart', web);
  expect(said()).toContain(word);
});

it('says that the source of a chart was removed, and stops a slow one', async () => {
  answer({ ...chartAnswers, 'helm.charts.versions': refusal('NOT_FOUND', '/source'), 'helm.charts.read': refusal('NOT_FOUND', '/version') });
  await show('helm-chart', { ...web, version: '1.0.0' });
  expect(said()).toContain('Source removed');
  expect(said()).not.toContain('Version not found');
  cleanup();
  answer(chartAnswers);
  const { promise } = Promise.withResolvers<never>(), former = call.getMockImplementation()!;
  let signal: AbortSignal | undefined;
  call.mockImplementation(async options => { if (options.request.action !== 'helm.charts.read') return former(options); signal = options.signal; return promise; });
  await show('helm-chart', web);
  expect(button('Stop')).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(said()).toContain('Fetching web 1.1.0 from lab');
  await press('Stop');
  expect(signal?.aborted).toBe(true);
  expect(said()).toContain('Stopped');
});

it('refuses a package with another digest in words of its own, and offers no install', async () => {
  answer({ ...chartAnswers, 'helm.charts.read': refusal('CONFLICT', '/digest') });
  await show('helm-chart', web);
  expect(said()).toContain('Digest does not match');
  expect(button('Install…').getAttribute('aria-disabled')).toBe('true');
});

it('asks for an exact version where a registry lists none, and reads the chart then', async () => {
  answer({ ...chartAnswers, ...listing('oci:ghcr.test/org'), 'helm.charts.versions': versions({ state: 'notListed', versions: [], total: 0 }) });
  const page = await show('helm-chart', { source: 'oci:ghcr.test/org', name: 'web' });
  expect(said()).toContain('Enter a version');
  expect(asked.filter(({ action }) => action !== 'helm.charts.search')).toHaveLength(1);
  const field = document.querySelector<HTMLInputElement>('input[type="text"]')!;
  fireEvent.change(field, { target: { value: '1.1.0' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await settle();
  expect(page.params()).toMatchObject({ version: '1.1.0' });
  expect(said()).toContain('Source digestMatches');
});

describe('the logo in the header of a chart', () => {
  const byName = 'like:kubernetes/helm:releases?{"chart":"web"}', own = 'like:kubernetes/helm:releases?{"chart":"web","chartIcon":"https://icons.test/own.svg"}';
  beforeEach(() => { looked.length = 0; });

  it('is the one of the index, else the one of the package, and by the name once the chart said that it has none', async () => {
    answer({ ...chartAnswers, 'helm.charts.versions': versions({ icon: 'https://icons.test/own.svg' }) });
    await show('helm-chart', web);
    expect(looked).toEqual([own]);

    cleanup();
    looked.length = 0;
    answer(chartAnswers);
    await show('helm-chart', web);
    expect(looked).toEqual([byName]);
  });

  it('is asked for by nobody while a chart of a registry is read, and when it cannot be read', async () => {
    const registry = { source: 'oci:evil.test/charts', name: 'web', version: '1.1.0' };
    answer({ ...listing('oci:evil.test/charts'), 'helm.charts.versions': versions(), 'helm.charts.read': refusal('NOT_FOUND') });
    await show('helm-chart', registry);
    expect(looked).toEqual([]);

    cleanup();
    answer({ ...listing('oci:evil.test/charts'), 'helm.charts.versions': versions(), 'helm.charts.read': contents({ icon: 'https://icons.test/own.svg' }) });
    await show('helm-chart', registry);
    expect(looked).toEqual([own]);
  });

  it('is asked for by nobody when neither the index nor the package can be read', async () => {
    answer({ 'helm.charts.versions': refusal('UNAVAILABLE'), 'helm.charts.read': refusal('UNAVAILABLE') });
    await show('helm-chart', { ...web, version: '1.1.0' });
    expect(looked).toEqual([]);
  });
});

describe('what a chart makes', () => {
  /** What stands from the title of the card to the readme. */
  const card = () => said().split('What you get')[1]?.split('WebServes')[0] ?? '';
  it('stands above the readme, for the package on screen, and leads to the file of a kind', async () => {
    answer(chartAnswers);
    const page = await show('helm-chart', web);
    expect(asked.filter(({ action }) => action === 'helm.charts.render')).toEqual([{ action: 'helm.charts.render', input: { source: 'repo:lab', name: 'web', version: '1.1.0', digest: `sha256:${'a'.repeat(64)}`, kubeVersion: 'v1.35.0' } }]);
    for (const text of ['Kubernetes 1.35.0', '5 objects', 'Service2', '9 Gi', '1 deleted on uninstall', '250m CPU · 512 Mi', '1 of 3 not set', 'Own namespace', 'org/web:1']) expect(card()).toContain(text);
    fireEvent.click([...document.querySelectorAll('ul[aria-label="Kinds"] a')][1]);
    expect(page.opened).toEqual([{ page: 'helm-chart', params: { ...web, version: '1.1.0', tab: 'templates', file: 'templates/b.yaml' } }]);
  });
  it.each([
    ['the values that it needs', outline({ state: 'needsValues', needs: ['auth.password'] }), ['Needs values', 'auth.password']],
    ['the template that is wrong', outline({ state: 'failed', where: 'templates/a.yaml' }), ['Not rendered', 'templates/a.yaml']],
    ['that an operator decides over the data, and rights that nobody can judge', outline({ data: { places: ['unknown'] }, cluster: 3, grants: ['secrets', 'later'], unknown: true, requests: { containers: 2, bare: 2 } }), ['Unknown', 'Cluster-wide', 'Not set']],
    ['where objects and data are besides, and never that all is well', outline({ others: [{ name: 'kube-system', count: 2 }], strange: ['Application'], data: { places: ['node', 'later', 'temporary'] } }), ['+2 in kube-system', 'On the node', 'Unknown']],
    ['that a chart has only Jobs', outline({ requests: { containers: 0, jobs: true } }), ['Only Jobs']],
    ['that a chart is too large', outline({ state: 'failed', limit: 'size' }), ['Too large to render']],
    ['that it took too long, which can be another time', outline({ state: 'failed', limit: 'time' }), ['Took too long']],
    ['the first kinds of many', outline({ kinds: Array.from({ length: 30 }, (_, at) => ({ kind: `Kind${at}`, group: 'x', count: 1, file: 'a.yaml' })) }), ['+26 kinds']],
  ])('says %s', async (_, value, texts) => {
    answer({ ...chartAnswers, 'helm.charts.render': value });
    await show('helm-chart', web);
    for (const text of texts) expect(card()).toContain(text);
  });
  it('shows all images of what is rendered in place, as the tab has those of the default values alone', async () => {
    answer({ ...chartAnswers, 'helm.charts.render': outline({ images: ['org/web:1', 'org/side:2', 'org/job:3'] }) });
    const page = await show('helm-chart', web);
    expect(card()).not.toContain('org/side:2');
    await press('+2 images');
    for (const image of ['org/web:1', 'org/side:2', 'org/job:3']) expect(card()).toContain(image);
    expect(document.activeElement?.textContent).toBe('org/side:2');
    expect(page.opened).toEqual([]);
  });
  it('shows all kinds in place, and takes the focus to the first one that came', async () => {
    answer({ ...chartAnswers, 'helm.charts.render': outline({ kinds: Array.from({ length: 6 }, (_, at) => ({ kind: `Kind${at}`, group: 'x', count: 1, file: 'a.yaml' })) }) });
    await show('helm-chart', web);
    await press('+2 kinds');
    expect(document.activeElement?.textContent).toBe('Kind4');
  });
  it('has no card for a library, and the readme does not wait for one', async () => {
    answer({ ...chartAnswers, 'helm.charts.read': contents({ type: 'library' }) });
    await show('helm-chart', web);
    expect(card()).toBe('');
    expect(asked.map(({ action }) => action)).not.toContain('helm.charts.render');
    cleanup();
    answer({ ...chartAnswers, 'helm.charts.render': refusal('UNAVAILABLE') });
    await show('helm-chart', web);
    expect(card()).toContain('Retry');
    expect(said()).toContain('Web');
  });
});

describe('what changes from one version to another', () => {
  const none = { items: [], more: 0 }, compared = { values: none, schema: none, templates: none, images: none, dependencies: none };
  const row = (label: string) => { const found = [...document.querySelectorAll('table[aria-label="What changes"] tbody tr')].find(item => item.firstElementChild?.textContent === label); return found && [...found.children].slice(1).map(cell => cell.textContent.replaceAll('\u00a0', ' ')); };
  const open = async (before: unknown, after: unknown) => {
    answer({ ...chartAnswers, 'helm.charts.compare': compared, 'helm.charts.render': ({ version }: Asked['input']) => { const value = version === '1.0.0' ? before : after; if (value instanceof Error) throw value; return value; } });
    return show('helm-chart', { ...web, version: '1.1.0', tab: 'versions', from: '1.0.0' });
  };
  const no = { count: 0, items: [] }, facts = ['Objects', 'Data', 'Requests', 'Reach', 'Images'];
  const change = (more: object = {}) => ({ partial: false, changed: 0, kinds: [], same: facts, deleted: no, unknown: no, left: no, fixed: [], fixedCount: 0, rights: [], ...more });
  const losses = (...items: readonly (readonly [string, string, number?])[]) => ({ count: items.length, items: items.map(([kind, name, claims = 0]) => ({ kind, name, claims })) });
  /** Nothing here warns. */
  const quiet = { data: { places: ['claims'], claims: 1, bytes: 1024, unsized: 0, kept: 1 }, requests: { cpu: 250, memory: 1024, nodeCpu: 0, nodeMemory: 0, containers: 1, bare: 0, jobs: false } };
  const without = (...gone: readonly string[]) => facts.filter(fact => !gone.includes(fact));

  it('has a row only for what differs, and asks once for each version', async () => {
    await open(outline(quiet), outline({ ...quiet, appVersion: '4', cluster: 2, grants: ['secrets'], change: change({ same: without('Reach') }) }));
    expect(asked.filter(({ action }) => action === 'helm.charts.render').map(({ input }) => [input.version, input.from])).toEqual([['1.0.0', undefined], ['1.1.0', '1.0.0']]);
    expect(row('App')).toEqual(['3', '4']);
    expect(row('Reach')?.[0]).toBe('Own namespace');
    expect(row('Reach')?.[1]).toContain('Cluster-wide');
    for (const label of ['Objects', 'Data', 'Requests', 'Images', 'Kubernetes', 'Upgrade', 'Deleted', 'Left behind']) expect(row(label)).toBeUndefined();
    expect(said()).toContain('Same: Kubernetes, Objects, Data, Requests, Images');
  });
  it('says what an upgrade deletes, what nobody knows, and what stays', async () => {
    await open(outline(), outline({ change: change({ same: without('Objects', 'Data'), changed: 2, kinds: [{ kind: 'StatefulSet', group: 'apps', file: 'templates/b.yaml', added: 1, gone: 2, names: ['− release-name-db'] }],
      deleted: losses(['PersistentVolumeClaim', 'release-name-files'], ['CustomResourceDefinition', 'dbs.x.test'], ['StatefulSet', 'release-name-db', 2]), unknown: losses(['Cluster', 'pg']), left: losses(['StatefulSet', 'release-name-old']) }) }));
    expect(row('Objects')).toEqual(['5', '5+1 −2StatefulSet2 changed']);
    expect(row('Deleted')?.[1]).toMatch(/^Claim …-filesCRD dbs\.x\.testStatefulSet …-db · 2 claimsCluster pg.*Unknown$/);
    expect(row('Left behind')).toEqual(['', 'StatefulSet …-old']);
    expect(row('Data')?.[1]).toMatch(/Changed$/);
  });
  it('says what the cluster decides, and where nobody could compare', async () => {
    await open(outline(), outline({ change: change({ same: without('Objects', 'Data'), unknown: { count: 2, items: [{ kind: 'PersistentVolumeClaim', name: 'release-name-f', claims: 0, asks: true }, { kind: 'PersistentVolumeClaim', name: '', claims: 0, asks: true }] } }) }));
    expect(row('Deleted')).toBeUndefined();
    expect(row('Not known')?.[1]).toMatch(/^Claim …-f · Asks the cluster.*UnknownClaim · Asks the cluster.*Unknown$/);
    cleanup();
    await open(outline(), outline());
    for (const label of ['Objects', 'Deleted']) expect(row(label)?.[1]).toContain('Unknown');
    expect(said()).toContain('Same: App, Kubernetes');
    expect(said()).not.toContain('Same: App, Kubernetes,');
  });
  it('compares again where that did not work', async () => {
    await open(outline(), outline());
    expect(row('Objects')?.[1]).toContain('Unknown');
    answer({ ...chartAnswers, 'helm.charts.compare': compared, 'helm.charts.render': ({ version }: Asked['input']) => version === '1.0.0' ? outline() : outline({ change: change({ same: without('Objects'), changed: 2 }) }) });
    await press('Compare again');
    expect(row('Objects')?.[1]).toContain('2 changed');
    expect(button('Compare again')).toBeUndefined();
    cleanup();
    // There are too many objects, and that stays so.
    await open(outline(), outline({ change: change({ partial: true, same: without('Objects') }) }));
    expect(row('Objects')?.[1]).toContain('Unknown');
    expect(button('Compare again')).toBeUndefined();
  });
  it('blames only the version that is missing', async () => {
    const missing = Object.assign(refusal('NOT_FOUND'), { message: 'The chart has no such version.' });
    answer({ ...chartAnswers, 'helm.charts.compare': missing, 'helm.charts.render': ({ version, from }: Asked['input']) => { if (version === '9.9.9' || from === '9.9.9') throw missing; return outline(); } });
    await show('helm-chart', { ...web, version: '1.1.0', tab: 'versions', from: '9.9.9' });
    const [, before, after] = [...document.querySelector('table[aria-label="What changes"] tbody tr')!.children].map(cell => cell.textContent);
    expect(before).toContain('Version not found');
    expect(after).toBe('');
    expect(row('Objects')).toEqual(['', '5']);
  });
  it('says at which object an upgrade fails, and that its claims go with it', async () => {
    await open(outline(), outline({ change: change({ fixedCount: 2, fixed: [{ kind: 'StatefulSet', name: 'release-name-db', parts: ['serviceName'], loses: true }, { kind: 'PersistentVolumeClaim', name: 'f', parts: ['storageClassName'], loses: false }] }) }));
    expect(row('Upgrade')).toEqual(['', 'Needs a new StatefulSet …-dbDeletes its claimsNeeds a new Claim f']);
  });
  it('says what Helm does not take, does not install, and does to a release called like the chart', async () => {
    const crd = (name: string) => ({ kind: 'CustomResourceDefinition', name, parts: ['owner'], loses: false });
    await open(outline(), outline({ change: change({ asks: true, same: without('Objects'), fixedCount: 2, fixed: [crd('a.x.test'), crd('b.x.test')], notInstalled: 2, notUpdated: 1, own: { name: 'web', change: change({ left: losses(['PersistentVolumeClaim', 'a'], ['PersistentVolumeClaim', 'b']), deleted: losses(['PersistentVolumeClaim', 'c']), unknown: losses(['Secret', 'd'], ['Secret', 'e']) }) } }) }));
    expect(row('Upgrade')).toEqual(['', 'Upgrade fails · CRDs owned by nobodyNot installed · 2 CRDsNot updated · 1 CRD']);
    expect(row('Deleted')?.[1]).toMatch(/^Named web: 1 deletedNamed web: 2.*Unknown$/);
    expect(row('Left behind')).toEqual(['', 'Named web: 2 left behind']);
    expect(row('Objects')?.[1]).toContain('Asks the cluster');
  });
  it('compares for the release that has the version before, when it is the only one', async () => {
    const at = (...names: readonly string[]) => names.map(name => ({ namespace: 'shop', name, version: '1.0.0', appVersion: '3' }));
    const asks = async (...names: readonly string[]) => {
      asked.length = 0;
      answer({ ...chartAnswers, 'helm.charts.compare': compared, 'helm.charts.versions': versions({ releases: at(...names) }), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }), 'helm.charts.render': outline({ change: change() }) });
      await show('helm-chart', { ...web, version: '1.1.0', tab: 'versions', from: '1.0.0', cluster: 'work' });
      return asked.filter(({ action, input }) => action === 'helm.charts.render' && input.from).at(-1)?.input;
    };
    expect(await asks('front')).toMatchObject({ release: 'front', namespace: 'shop' });
    expect(said()).toContain('Release front');
    cleanup();
    expect(await asks('front', 'back')).not.toHaveProperty('release');
  });
  it('names a right that is the same word in another place', async () => {
    const reads = { grants: ['secrets'] };
    await open(outline(reads), outline({ ...reads, change: change({ same: without('Reach'), rights: [{ grant: 'secrets', where: '', who: 'ServiceAccount/web' }] }) }));
    expect(row('Reach')?.[1]).toContain('+ Reads secrets');
  });
  it('does not call the same what nobody knows', async () => {
    const unknown = { ...quiet, data: { places: ['unknown'] }, strange: ['Application'] };
    await open(outline(unknown), outline({ ...unknown, change: change({ same: without('Data', 'Reach') }) }));
    expect(row('Data')).toEqual(Array(2).fill('Data place unknownUnknown'));
    expect(row('Reach')).toHaveLength(2);
    expect(said()).toContain('Same: App, Kubernetes, Objects, Requests, Images');
    cleanup();
    await open(outline(), outline({ change: change({ partial: true, same: without('Objects') }) }));
    for (const label of ['Objects', 'Deleted']) expect(row(label)?.[1]).toContain('Unknown');
  });
  it('keeps a row for what warns, also when both versions say it', async () => {
    const both = { objects: 5, looks: true, kubeVersion: '>=9.0.0', grants: ['admin'] };
    answer({ ...chartAnswers, 'helm.charts.compare': compared, 'helm.charts.versions': versions({ versions: ['1.1.0', '1.0.0'].map(version => ({ version, kubeVersion: '>=9.0.0', fits: 'no' })) }), 'helm.charts.render': ({ version }: Asked['input']) => outline(version === '1.0.0' ? both : { ...both, change: change({ asks: true, left: losses(['PersistentVolumeClaim', 'f']) }) }) });
    await show('helm-chart', { ...web, version: '1.1.0', tab: 'versions', from: '1.0.0' });
    expect(row('Kubernetes')).toEqual(['>=9.0.0', '>=9.0.0']);
    expect(row('Data')?.every(cell => cell.includes('1 deleted on uninstall'))).toBe(true);
    expect(row('Requests')?.every(cell => cell.includes('1 of 3 not set'))).toBe(true);
    expect(row('Reach')?.[0]).toBe(row('Reach')?.[1]);
    expect(row('Objects')?.[1]).toContain('Asks the cluster');
    // The same warning twice is no change.
    expect(document.querySelector('table[aria-label="What changes"]')?.textContent).not.toContain('Changed');
    expect(said()).toContain('Same: App, Images');
    cleanup();
    const plain = { ...quiet, data: { places: ['temporary'], claims: 0, bytes: 0, unsized: 0, kept: 0 }, cluster: 2 };
    await open(outline(plain), outline({ ...plain, change: change() }));
    expect(row('Data')).toEqual(['Not kept', 'Not kept']);
    expect(row('Reach')).toEqual(['Cluster-wide', 'Cluster-wide']);
  });
  it('says in the column of a version why there is nothing to compare', async () => {
    await open(outline({ state: 'needsValues', needs: ['auth.password'] }), outline({ appVersion: '4' }));
    expect(row('Objects')).toEqual(['Needs valuesauth.password', '5']);
    expect(row('App')).toEqual(['3', '4']);
    expect(row('Data')).toBeUndefined();
    cleanup();
    // The host hands on the sentence of a read, and no field.
    for (const sentence of ['Login needed', 'Login not sent: other address']) {
      await open(Object.assign(refusal('UNAVAILABLE'), { message: sentence, detail: sentence }), outline());
      expect(said()).toContain(sentence);
      expect(said()).not.toContain('Source not responding');
      cleanup();
    }
    await open(refusal('UNAVAILABLE'), outline());
    expect(said()).toContain('Source not responding');
    expect(row('Objects')).toEqual(['', '5']);
    expect(said()).not.toContain('Same:');
  });
});

/** The releases are read bit by bit. Nothing but them is answered to the question for them, and the source may be away by then. */
const readLater = () => {
  const at = { installs: 'unknown', releases: [] as readonly object[] };
  let failed = false;
  // The first question for them fails, and the next one is asked all the same.
  return { at, 'helm.charts.versions': ({ releasesOnly }: Asked['input']) => { if (!releasesOnly) return versions({ ...at }); if (!failed) { failed = true; throw refusal('TIMEOUT'); } return { ...at }; } };
};
const passes = async (seconds: number) => { for (let at = 0; at < seconds; at += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); };
const released = () => asked.filter(({ input }) => input.releasesOnly), sourced = () => asked.filter(({ input }) => !input.releasesOnly);

it('says on the page of a chart what is installed once all releases are read, and asks its source nothing again', async () => {
  const { at, ...answers } = readLater();
  answer({ ...chartAnswers, ...answers, 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }) });
  await show('helm-chart', web);
  const before = sourced().length;
  Object.assign(at, { installs: 'partial', releases: [{ namespace: 'shop', name: 'front', version: '1.0.0' }] });
  await passes(9);
  expect(said()).toContain('front');
  expect(said()).toContain('Partial');
  // More of them are read, and still not all.
  Object.assign(at, { releases: [...at.releases, { namespace: 'shop', name: 'side', version: '1.0.0' }] });
  await passes(16);
  expect(said()).toMatch(/front.*\+1 · /);
  expect(said()).toContain('Partial');
  Object.assign(at, { installs: 'known', releases: [...at.releases, { namespace: 'shop', name: 'back', version: '1.0.0' }] });
  await passes(31);
  expect(said()).toContain('back');
  expect(said()).not.toContain('Partial');
  // The versions of before are still there.
  expect(document.querySelector('button[role="combobox"], select, [aria-haspopup="listbox"]')?.textContent).toContain('1.1.0');
  // And what is newer is asked for once, because the versions that run are the same all along.
  expect(sourced().slice(before).map(({ action }) => action)).toEqual(['helm.charts.newer']);
  const all = released().length;
  await passes(100);
  expect(released()).toHaveLength(all);
});

it('says that a chart is not installed only by the newest answer, and by one that is full', async () => {
  const { at, ...answers } = readLater();
  let state = 'unreachable';
  answer({ ...chartAnswers, ...answers, 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'] }), 'helm.charts.versions': (input: Asked['input']) => ({ ...answers['helm.charts.versions'](input), ...(input.releasesOnly ? {} : { state }) }) });
  const page = await show('helm-chart', { ...web, version: '1.1.0' });
  at.installs = 'partial';
  await passes(9);
  expect(said()).not.toContain('Not installed');
  at.installs = 'known';
  await passes(9);
  expect(said()).toContain('Not installed');
  Object.assign(at, { installs: 'partial', releases: [{ namespace: 'shop', name: 'front', version: '1.0.0' }] });
  state = 'ready';
  page.go({ ...web, version: '1.1.0', tab: 'versions' });
  await settle();
  await press('Retry');
  page.go({ ...web, version: '1.1.0' });
  await settle();
  expect(said()).toContain('front');
  expect(said()).toContain('Partial');
  expect(said()).not.toContain('Not installed');
});

describe('charts beside each other', () => {
  const box = (name: string) => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(item => item.getAttribute('aria-label') === name || item.closest('label')?.textContent === name || item.labels?.[0]?.textContent === name)!;
  const two = { charts: 'repo%3Alab/web/1.1.0,repo%3Aother/web' };
  const row = (label: string) => [...document.querySelectorAll('tbody tr')].find(item => item.querySelector('th')?.textContent === label)?.textContent;

  it('are chosen in the catalog by whose they are, and stay in its address', async () => {
    const names = ['a', 'b', 'c', 'd'];
    answer({ 'helm.charts.search': catalog([chart('web'), chart('web', { source: 'repo:other' }), ...names.map(name => chart(name))], { sources: ['lab', 'other'].map(label => ({ id: `repo:${label}`, label, state: 'ready', charts: 9, matched: 3 })) }) });
    const page = await show('helm-charts', { q: 'x' });
    expect(button('Compare')).toBeUndefined();
    fireEvent.click(box('Compare web, lab'));
    await settle();
    expect(page.params()).toEqual({ q: 'x', pick: 'repo%3Alab/web/1.0.0' });
    expect(box('Compare web, other').checked).toBe(false);
    // Space on a chart is a press on its box.
    const [, second] = [...document.querySelectorAll<HTMLElement>('article a')];
    second.focus();
    fireEvent.keyDown(second, { key: ' ' });
    await settle();
    expect(box('Compare web, other').checked).toBe(true);
    await press('Compare');
    expect(page.opened).toEqual([{ page: 'helm-chart-comparison', params: { charts: 'repo%3Alab/web/1.0.0,repo%3Aother/web/1.0.0' } }]);
    for (const name of ['a', 'b']) { fireEvent.click(box(`Compare ${name}, lab`)); await settle(); }
    fireEvent.click(box('Compare c, lab'));
    await settle();
    expect(page.params().pick?.split(',')).toHaveLength(4);
    await press('Clear');
    expect(page.params()).toEqual({ q: 'x' });
  });

  it('have a row only for what differs, and call nothing the same that nobody knows', async () => {
    answer({ ...chartAnswers, 'helm.charts.read': ({ source }: Asked['input']) => contents(source === 'repo:other' ? { licence: { text: 'Apache-2.0' } } : {}),
      'helm.charts.render': ({ source }: Asked['input']) => outline(source === 'repo:other' ? { objects: 22, kinds: [{ kind: 'CustomResourceDefinition', group: 'apiextensions.k8s.io', count: 10, cluster: true, file: 'crds/a.yaml' }], unknown: true } : { unknown: true }) });
    await show('helm-chart-comparison', two);
    expect(row('Objects')).toBe('Objects52210 CRDs');
    expect(row('Licence')).toBe('LicenceMITApache-2.0');
    expect(row('Reach')).toBeDefined();
    expect(row('App')).toBeUndefined();
    for (const label of ['Data', 'Requests']) expect(row(label)).toBeDefined();
    expect(said()).toContain('Same: Version, App, Published, Images, Kubernetes');
    // Default versions are the newest ones, and the package on screen is the one that is rendered.
    expect(asked.filter(({ action }) => action === 'helm.charts.render').map(({ input }) => [input.source, input.version, input.digest])).toEqual([['repo:lab', '1.1.0', `sha256:${'a'.repeat(64)}`], ['repo:other', '1.1.0', `sha256:${'a'.repeat(64)}`]]);
  });

  it('do not keep the host of another address of the same name on their tab', async () => {
    answer({ ...chartAnswers, 'helm.charts.versions': ({ mark }: Asked['input']) => { if (mark === 'new') throw refusal('UNAVAILABLE'); return versions({ mark: 'old', label: 'lab', address: 'https://old.test' }); } });
    const page = await show('helm-chart', { ...web, version: '1.1.0', mark: 'old' });
    expect(tabSays).toBe('lab · old.test');
    page.go({ ...web, version: '1.1.0', mark: 'new' });
    await settle();
    expect(tabSays).toBeUndefined();
  });

  it('tell their tab from another comparison by the charts and whose they are', async () => {
    answer(chartAnswers);
    await show('helm-chart-comparison', two);
    expect(tabSays).toBe('web · lab, web · other');
  });

  it('are asked of one source one after the other, and one that fails leaves the others', async () => {
    const waiting: (() => void)[] = [];
    let open = 0, most = 0;
    call.mockImplementation(async ({ request: { action, input } }) => {
      const given = valueToJSON(input!) as { readonly name: string };
      if (action === 'helm.charts.read') { open += 1; most = Math.max(most, open); await new Promise<void>(go => { waiting.push(go); }); open -= 1; if (given.name === 'bad') throw refusal('UNAVAILABLE'); }
      return jsonToValue(JSON.parse(JSON.stringify(action === 'helm.charts.versions' ? versions() : action === 'helm.charts.read' ? contents() : outline({ objects: given.name === 'web' ? 5 : 6 }))) as Parameters<typeof jsonToValue>[0]);
    });
    const page = await show('helm-chart-comparison', { charts: 'repo%3Alab/web,repo%3Alab/bad,repo%3Alab/last' });
    expect(waiting).toHaveLength(1);
    for (let at = 0; at < 3; at += 1) { waiting[at](); await settle(); }
    expect(most).toBe(1);
    expect(row('Objects')).toBe('Objects56');
    expect(said()).not.toMatch(/Same:.*Images/);
    expect(button('Try again') ?? button('Retry')).toBeDefined();
    // Without the one that failed nothing is read again.
    const before = waiting.length;
    await press('Remove bad, lab');
    expect(page.params().charts).toBe('repo%3Alab/web,repo%3Alab/last');
    expect(waiting).toHaveLength(before);
    expect(said()).toMatch(/Same:.*Images/);
  });

  it('keep a row for what warns, also when every chart says it, and compare the images themselves', async () => {
    const warns = { looks: true, grants: ['admin', 'secrets'], cluster: 2 };
    answer({ ...chartAnswers, 'helm.charts.read': contents({ fits: 'no', kubeVersion: '>=9.0.0' }), 'helm.charts.render': ({ source }: Asked['input']) => outline({ ...warns, images: [source === 'repo:other' ? 'evil/miner:1' : 'org/web:1'] }) });
    await show('helm-chart-comparison', two);
    for (const label of ['Data', 'Requests', 'Reach']) expect(row(label)).toBeDefined();
    expect(row('Objects')).toBe('Objects5Asks the cluster5Asks the cluster');
    expect(row('Kubernetes')).toBe('Kubernetes>=9.0.0>=9.0.0');
    expect(row('Images')).toBe('Images11 only here11 only here');
  });

  it('say of a source that does not answer what the page of the chart says, and that none is installed', async () => {
    const none = { versions: [], total: 0 }, by = (away: object) => ({ ...chartAnswers, 'helm.charts.versions': ({ source }: Asked['input']) => versions(source === 'repo:other' ? { ...none, ...away } : {}) });
    answer(by({ state: 'unreachable' }));
    await show('helm-chart-comparison', two);
    expect(said()).toContain('Not responding');
    expect(said()).not.toContain('Version not found');
    expect(button('Retry')).toBeDefined();
    // Nothing was read of it, so nothing is said of it.
    expect(row('Published')).not.toContain('Not stated');
    cleanup();
    answer(by({ state: 'notFound' }));
    await show('helm-chart-comparison', two);
    expect(said()).toContain('Chart not found');
    cleanup();
    answer(chartAnswers);
    await show('helm-chart-comparison', two);
    expect(row('Installed')).toBe('InstalledNoNo');
  });

  it('say what is installed once the releases are read, and ask for nothing else again', async () => {
    const { at, ...answers } = readLater();
    answer({ ...chartAnswers, ...answers });
    await show('helm-chart-comparison', two);
    expect(row('Installed')).toBeUndefined();
    const before = sourced().length;
    at.installs = 'partial';
    await passes(9);
    expect(row('Installed')?.match(/Unknown/g)).toHaveLength(2);
    at.installs = 'known';
    await passes(9);
    expect(row('Installed')).toBe('InstalledNoNo');
    expect(said()).toContain('Same: Version, App, Published');
    expect(sourced()).toHaveLength(before);
    const all = asked.length;
    await passes(100);
    expect(asked).toHaveLength(all);
  });

  it('forget what was told of the releases before a person tried again', async () => {
    const { at, ...answers } = readLater();
    let away = true;
    answer({ ...chartAnswers, ...answers, 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'], 'repo:other': [] }), 'helm.charts.read': () => away ? refusal('UNAVAILABLE') : contents() });
    await show('helm-chart-comparison', { charts: 'repo%3Alab/web/1.1.0' });
    at.installs = 'known';
    await passes(9);
    expect(row('Installed')).toBe('InstalledNo');
    away = false;
    Object.assign(at, { installs: 'partial', releases: [{ namespace: 'shop', name: 'front', version: '1.0.0' }] });
    await press('Retry');
    expect(row('Installed')).toMatch(/^Installedfront.*Unknown$/);
    at.installs = 'known';
    await passes(9);
    expect(row('Installed')).toBe('Installedfront');
  });

  it('wait for releases that nobody reads with a few questions, and with none where there is no cluster', async () => {
    answer({ ...chartAnswers, ...readLater() });
    await show('helm-chart-comparison', two);
    const before = sourced().length;
    await passes(200);
    expect(released()).toHaveLength(14);
    expect(sourced()).toHaveLength(before);
    window.dispatchEvent(new Event('focus'));
    await passes(1);
    expect(released()).toHaveLength(16);
    cleanup();
    among();
    asked = [];
    await show('helm-chart-comparison', two);
    await passes(60);
    expect(released()).toEqual([]);
  });

  it('have no empty row for what no chart could be rendered for', async () => {
    answer({ ...chartAnswers, 'helm.charts.render': outline({ state: 'needsValues', needs: ['auth.password'] }) });
    await show('helm-chart-comparison', two);
    expect(row('Objects')).toContain('Needs values');
    for (const label of ['Data', 'Requests', 'Reach', 'Images']) expect(row(label)).toBeUndefined();
  });

  it('count a release only for the source that it is known to be from', async () => {
    saved.set(undefined);
    const releases = [{ namespace: 'shop', name: 'front', version: '1.0.0' }], installed = (more: object = {}) => ({ ...chartAnswers, 'helm.charts.versions': versions({ releases, ...more }) });
    answer({ ...installed(), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'], 'repo:other': [] }) });
    await show('helm-chart-comparison', two);
    expect(row('Installed')).toBe('InstalledfrontNo');
    cleanup();
    // Both have the version, and nobody said which one it is from.
    answer({ ...installed(), 'helm.charts.newer': newer({ 'repo:lab': ['1.0.0'], 'repo:other': ['1.0.0'] }) });
    await show('helm-chart-comparison', two);
    expect(row('Installed')).not.toMatch(/front|No$/);
    expect(row('Installed')?.match(/Unknown/g)).toHaveLength(2);
    cleanup();
    answer({ ...chartAnswers, 'helm.charts.versions': versions({ installs: 'partial' }) });
    await show('helm-chart-comparison', two);
    expect(row('Installed')?.match(/Unknown/g)).toHaveLength(2);
  });

  it('read a chart anew when the address has another version of it', async () => {
    answer({ ...chartAnswers, 'helm.charts.render': ({ version }: Asked['input']) => outline({ objects: version === '1.0.0' ? 7 : 5 }) });
    const page = await show('helm-chart-comparison', two);
    expect(row('Objects')).toBeUndefined();
    page.go({ charts: 'repo%3Alab/web/1.0.0,repo%3Aother/web' });
    await settle();
    expect(row('Objects')).toBe('Objects75');
    expect(asked.filter(({ action, input }) => action === 'helm.charts.render' && input.source === 'repo:other')).toHaveLength(1);
  });

  it.each([['helm-chart-comparison', { charts: 'oci%3Aevil.test%2Fx/away/1.0.0,oci%3Aghcr.test%2Forg/web' }], ['helm-chart', { source: 'oci:evil.test/x', name: 'alone', version: '1.0.0' }]] as const)('ask no registry that is no source and that only an address names: %s', async (page, params) => {
    answer({ ...chartAnswers, ...listing('oci:ghcr.test/org') });
    await show(page, params);
    const evil = () => asked.filter(({ input }) => input.source === 'oci:evil.test/x').length;
    expect(evil()).toBe(0);
    if (page === 'helm-chart-comparison') expect(asked.some(({ input }) => input.source === 'oci:ghcr.test/org')).toBe(true);
    await press('Load');
    expect(evil()).toBeGreaterThan(0);
  });

  it('are named beside the button, also when an address chose them, and go one by one', async () => {
    answer({ 'helm.charts.search': catalog([chart('web')]) });
    const page = await show('helm-charts', { pick: 'hub%3Astranger/miner/1.0.0,repo%3Alab/web/1.0.0' });
    expect(document.querySelector('[aria-label="Chosen charts"]')?.textContent).toMatch(/miner · stranger.*web · lab/);
    await press('Remove miner · stranger');
    expect(page.params()).toEqual({ pick: 'repo%3Alab/web/1.0.0' });
  });

  it('ask Artifact Hub for nothing that only an address names', async () => {
    answer(chartAnswers);
    await show('helm-chart-comparison', { charts: 'repo%3Alab/web,hub%3Asomebody/from-a-link' });
    expect(asked.every(({ input }) => input.source === 'repo:lab')).toBe(true);
    await press('Load');
    expect(asked.some(({ input }) => input.source === 'hub:somebody')).toBe(true);
  });

  it('say that none is chosen, whatever the address holds', async () => {
    answer(chartAnswers);
    await show('helm-chart-comparison', { charts: ',/,%zz/x,repo%3Alab' });
    expect(said()).toContain('No charts chosen');
    expect(asked).toEqual([]);
  });
});

/** Answers no more: whoever is asked now stays silent. */
const silence = () => { call.mockImplementation(({ request: { action, input } }) => { asked.push({ action, input: valueToJSON(input!) as Asked['input'] }); return new Promise(() => undefined); }); };

describe('a chart without its cluster', () => {
  it('stays when the connection is given up, and says nothing of that cluster any more', async () => {
    answer({ ...chartAnswers, 'helm.charts.versions': versions({ releases: [{ namespace: 'shop', name: 'front', version: '1.0.0' }] }) });
    await show('helm-chart', web);
    await settle();
    expect(said()).toContain('front');
    silence();
    among(connection('work', 'disconnected'));
    act(() => { for (const listener of listeners) listener(); });
    for (let look = 0; look < 2; look += 1) {
      expect(said()).toContain('Serves');
      expect(said()).toContain('What you get');
      expect(said()).not.toContain('front');
      await settle();
    }
  });
  it('goes to a version that is new in the source, where no cluster ever judged one', async () => {
    const list = (...names: readonly string[]) => versions({ versions: names.map(version => ({ version, appVersion: '3', created: '2026-12-20T00:00:00Z', deprecated: false, kubeVersion: '', fits: 'unknown', installed: 0 })) });
    let names = ['1.0.0'];
    place.kube = undefined;
    among(connection('work', 'disconnected'));
    answer({ ...chartAnswers, 'helm.charts.versions': () => list(...names), 'helm.charts.read': ({ version }: Asked['input']) => contents({ version }) });
    await show('helm-chart', web);
    names = ['1.1.0', '1.0.0'];
    asked = [];
    among(connection('work'));
    act(() => { for (const listener of listeners) listener(); });
    await settle();
    await settle();
    expect(asked.filter(({ action }) => action === 'helm.charts.read').at(-1)?.input.version).toBe('1.1.0');
  });
  it('stays with the version in sight when the connection is given up', async () => {
    // Without its Kubernetes nobody knows of any version whether it fits.
    const list = (known: boolean) => versions({ versions: ['1.1.0', '1.0.0'].map(version => ({ version, appVersion: '3', created: '2026-12-20T00:00:00Z', deprecated: false, kubeVersion: '', fits: !known ? 'unknown' : version === '1.1.0' ? 'no' : 'yes', installed: 0 })) });
    answer({ ...chartAnswers, 'helm.charts.versions': ({ kubeVersion }: Asked['input']) => list(kubeVersion !== undefined), 'helm.charts.read': ({ version }: Asked['input']) => contents({ version }) });
    await show('helm-chart', web);
    await settle();
    const read = () => asked.filter(({ action }) => action === 'helm.charts.read').map(({ input }) => input.version);
    expect(new Set(read())).toEqual(new Set(['1.0.0']));
    asked = [];
    among(connection('work', 'disconnected'));
    act(() => { for (const listener of listeners) listener(); });
    await settle();
    await settle();
    expect(new Set(read())).toEqual(new Set(['1.0.0']));
    // It comes back, and says nothing for a while.
    asked = [];
    place.slow = true;
    place.kube = undefined;
    among(connection('work'));
    act(() => { for (const listener of listeners) listener(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    place.slow = false;
    place.kube = 'v1.35.0';
    act(() => { view = { ...view }; for (const listener of listeners) listener(); });
    await settle();
    await settle();
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(read())).toEqual(new Set(['1.0.0']));
  });
  it.each([['helm-charts', 'About web', { cluster: 'work' }], ['helm-chart', 'Serves', { ...web, cluster: 'work' }], ['helm-chart-comparison', 'Same: ', { charts: 'repo%3Alab/web/1.1.0,repo%3Aother/web', cluster: 'work' }]] as const)('is shown by %s while the cluster gives no answer, and stays when it does', async (name, text, params) => {
    place.slow = true;
    answer({ ...chartAnswers, 'helm.charts.search': catalog([chart('web')], { installs: 'unknown' }) });
    const page = await show(name, params);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await settle();
    expect(said()).toContain(text);
    expect(new Set(routes)).toEqual(new Set(['']));
    silence();
    routes = [];
    asked = [];
    place.slow = false;
    page.go({ ...params });
    await settle();
    expect(asked.length).toBeGreaterThan(0);
    expect(said()).toContain(text);
  });
  it('is shown before the Kubernetes of the cluster is known, and stays while it is asked again with it', async () => {
    place.kube = undefined;
    answer(chartAnswers);
    const page = await show('helm-chart', web);
    await settle();
    expect(said()).toContain('Serves');
    expect(asked.some(({ input }) => 'kubeVersion' in input)).toBe(false);
    silence();
    asked = [];
    place.kube = 'v1.35.0';
    page.go({ ...web });
    await settle();
    expect(asked.map(({ action, input }) => [action.split('.').at(-1), input.kubeVersion]).sort()).toEqual([['read', 'v1.35.0'], ['render', 'v1.35.0'], ['versions', 'v1.35.0']]);
    expect(said()).toContain('Serves');
  });
  it.each([['nothing', silence], ['with an error', () => { answer({}); }]])('is not emptied by a connection that comes up and answers %s', async (_, becomes) => {
    among(connection('work', 'disconnected'));
    answer(chartAnswers);
    await show('helm-chart', web);
    await settle();
    expect(said()).toContain('Serves');
    becomes();
    asked = [];
    among(connection('work'));
    act(() => { for (const listener of listeners) listener(); });
    await settle();
    expect(asked.map(({ action }) => action)).toContain('helm.charts.read');
    expect(said()).toContain('Serves');
  });
});

it('keeps charts beside each other in sight when the cluster says its Kubernetes', async () => {
  place.kube = undefined;
  answer(chartAnswers);
  const params = { charts: 'repo%3Alab/web/1.1.0,repo%3Aother/web' }, page = await show('helm-chart-comparison', params);
  await settle();
  const before = said();
  expect(before).toContain('Same: ');
  silence();
  asked = [];
  place.kube = 'v1.35.0';
  page.go({ ...params });
  await settle();
  expect(asked.length).toBeGreaterThan(0);
  expect(said()).toBe(before);
});

describe('what is not read in the catalog', () => {
  it('is not told as not installed: the releases are read, and it says so until they are', async () => {
    answer({ 'helm.charts.search': catalog([chart('web')], { installs: 'unknown' }) });
    await show('helm-charts', { cluster: 'work' });
    expect(place.read.map(({ connection: of, type }) => `${of} ${type}`)).toContain('work helm:releases');
    expect(said()).toContain('Installed: not read');
    answer({ 'helm.charts.search': catalog([chart('web', { installed: 1, update: true })]) });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(said()).not.toContain('Installed: not read');
    expect(said()).toContain('Update');
    const before = asked.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(asked).toHaveLength(before);
  });
  it('makes no number and no empty catalog of a source that failed', async () => {
    const failed = { id: 'repo:lab', kind: 'repository', label: 'lab', state: 'unreadable', charts: 0, matched: 0 };
    answer({ 'helm.charts.search': catalog([], { total: 0, sources: [failed] }) });
    await show('helm-charts', {});
    expect(said()).toContain('Sources not read');
    expect(said()).not.toMatch(/No (matching )?charts|\b0 charts/);
    cleanup();
    answer({ 'helm.charts.search': catalog([chart('web')], { matched: 12, sources: [failed] }) });
    await show('helm-charts', {});
    expect(said()).not.toContain('of 12');
    cleanup();
    answer({ 'helm.charts.search': catalog([], { total: 0, installs: 'partial' }) });
    await show('helm-charts', { cluster: 'work', show: 'updates' });
    expect(said()).toContain('Incomplete answer');
    expect(said()).not.toContain('No updates');
  });
});

const named = (key: string, name: string, state?: string) => ({ ...connection(key, state), name });
it('draws the tile of a cluster beside its name: in the choice of a cluster and where one is installed in', async () => {
  answer({ ...chartAnswers, 'helm.charts.search': catalog([chart('web')]) });
  among(named('work', 'Quorrum'), named('away', 'Quorrum-away', 'disconnected'));
  await show('helm-charts', { cluster: 'work' });
  fireEvent.click(button('Installed in'), { detail: 1 });
  expect(untiled('Quorrum')).toEqual([]);
  cleanup();
  await show('helm-chart', web);
  await press('Install…');
  expect(untiled('Quorrum', document.querySelector('dialog')!)).toEqual([]);
});
