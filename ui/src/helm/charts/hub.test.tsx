import type * as kit from '@omniviewdev/kit';
import { LinkProvider, MenuHost } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, runAction, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { reviewTarget } from '../fleet/links';
import { lacking } from '../views/choice';
import { sourceOf } from '../wizard';

import { OF_PLUGIN } from '../operate';
import { chartPages as pagesOf } from '.';

const chartPages = pagesOf(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }));
import { allowChart, useHub } from './hub';
import { choiceIn } from './model';

// What reaches Artifact Hub, and what a person sees of its answers. The host is a double that keeps what it was asked.

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), runAction: vi.fn(),
  useBinding: () => { return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined }; }, useConnections: () => ({ connections: { data: [], isPending: false } }),
  // The cluster is silent, so the plugin itself is asked.
  useResolvedResourceTarget: () => silent, pluginData: () => store,
}));
const silent = vi.hoisted(() => ({ data: undefined, error: new Error('silent') }));
const store = vi.hoisted(() => { const snapshot = { phase: 'ready', value: undefined, revision: '0' }; return { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh: async () => undefined, swap: async () => ({ kind: 'swapped' }) }; });
vi.mock('@omniviewdev/kit', async original => ({ ...await original<typeof kit>(), CodeEditor: () => null, DiffEditor: () => null }));
vi.mock('../host', async original => ({ ...await original<typeof import('../host')>(), useServerVersion: () => undefined }));

type Input = Record<string, unknown>;
type Asked = { readonly action: string; readonly input: Input; readonly signal: AbortSignal | undefined };
let asked: Asked[] = [];
const toHub = () => asked.filter(({ action }) => action === 'helm.charts.hub');
type Reply = (input: Input) => unknown;
const encoded = (value: unknown) => jsonToValue(JSON.parse(JSON.stringify(value)) as Parameters<typeof jsonToValue>[0]);
function answer(answers: Readonly<Record<string, Reply>>) {
  vi.mocked(callAction).mockImplementation(async ({ request: { action, input }, signal }) => {
    const question = { action, input: valueToJSON(input!) as Input, signal };
    asked.push(question);
    const value = await answers[action]?.(question.input);
    if (value === undefined) throw Object.assign(new Error('Refused'), { code: 'UNAVAILABLE' });
    return encoded(value);
  });
}
type LinkedTarget = { readonly reference: { readonly address: Parameters<typeof reviewTarget>[0] } };
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });
const connections = { subscribe: () => () => undefined, getSnapshot: () => view, connect: async () => ({ ok: true }), refresh: async () => undefined };
const view = { loaded: true, failed: false, connections: [{ key: 'work', name: 'work', labels: {}, state: 'connected', word: 'Connected', role: 'healthy' }] };
async function show(page: keyof typeof chartPages, given: Readonly<Record<string, string>> = {}) {
  const { Body } = chartPages[page], opened: unknown[] = [];
  let params = given;
  const draw = () => <LinkProvider handler={{ hrefOf: ({ page: to, params: more }) => `#${to}?${new URLSearchParams(more).toString()}`, onOpen: target => { opened.push(target); }, resources: { hrefOf: () => '#', onOpen: target => { opened.push(target); } } }}><MenuHost><Body context={{ plugin: 'kubernetes', connections, route: { page, params }, openPage: (target: unknown) => { opened.push(target); }, setParams: (next: typeof params) => { params = next; drawn.rerender(draw()); } } as unknown as CustomPageContextV1} /></MenuHost></LinkProvider>;
  const drawn = render(draw());
  await settle();
  return { opened, params: () => params, leave: drawn.unmount };
}
const said = () => document.body.textContent.replaceAll('\u00a0', ' ');
const button = (name: string) => [...document.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === name || item.textContent.startsWith(name))!;
const press = async (name: string) => { fireEvent.click(button(name)); await settle(); };
const field = () => document.querySelector<HTMLInputElement>('input[type="search"]')!;
const type = async (value: string) => { fireEvent.change(field(), { target: { value } }); await settle(); };
const enter = async () => { fireEvent.keyDown(field(), { key: 'Enter' }); await settle(); };
/** A choice of the Category picker of the toolbar. */
const category = async (name: string) => { fireEvent.click(screen.getByRole('combobox', { name: 'Category' })); fireEvent.click(screen.getByRole('option', { name })); await settle(); };
/** The entry of Artifact Hub in the results. */
const send = () => press('Search Artifact Hub');
const titles = (label: string) => [...document.querySelectorAll(`[aria-label="${label}"] a[href]`)].map(item => item.textContent);

const own = (name: string) => ({ source: 'repo:lab', name, version: '1.0.0', description: `About ${name}`, type: 'application', versions: 1, installed: 0 });
const catalog = (charts: readonly object[], more: object = {}) => ({ hub: true, wellKnown: [{ source: 'hub:argo', name: 'argo-cd', description: 'Delivery from Git' }], charts, matched: charts.length, total: 9, snapshot: 's', installs: 'known', sources: [{ id: 'repo:lab', kind: 'repository', label: 'lab', mark: 'm', state: 'ready', charts: 9, matched: charts.length }], ...more });
const theirs = (name: string, more: object = {}) => ({ source: 'hub:org', name, version: '2.0.0', description: `Public ${name}`, publisher: 'Org Inc', repository: 'org', host: 'charts.org.test', verified: true, official: false, stars: 40, signed: false, icon: '', deprecated: false, ...more });
const ready = (charts: readonly object[], more: object = {}) => ({ state: 'ready', charts, total: charts.length, ...more });

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-25T00:00:00Z') }); asked = []; });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('sends nothing to Artifact Hub on opening, on typing, on coming back to the window, or for an address that names a search', async () => {
  answer({ 'helm.charts.search': () => catalog([own('secret-chart')]), 'helm.charts.hub': () => ready([]) });
  await show('helm-charts');
  expect(said()).toContain('secret-chart');
  expect(titles('Well-known')).toEqual(['argo-cd']);
  await type('secret-chart');
  act(() => { window.dispatchEvent(new Event('focus')); });
  await settle();
  cleanup();
  for (const params of [{ q: 'opened', hub: 'opened' }, { cat: '7' }, { cat: 'all' }, { source: 'hub' }, { source: 'hub', q: 'opened' }] as Record<string, string>[]) { await show('helm-charts', params); cleanup(); }
  expect(toHub()).toEqual([]);
});

it('sends the words with its own entry, and shows one card for a chart that a source has too', async () => {
  answer({ 'helm.charts.search': ({ query }) => catalog(query ? [own('web')] : [own('web'), own('api')]), 'helm.charts.hub': () => ready([theirs('web', { own: { source: 'repo:lab', mark: 'm', label: 'lab' } }), theirs('web-two'), theirs('kept', { own: { source: 'repo:lab', mark: 'm', label: 'lab' } })], { total: 60 }) });
  const page = await show('helm-charts');
  await type('web');
  await send();
  expect(toHub().map(({ input }) => input)).toEqual([{ query: 'web', sort: 'match', offset: 0 }]);
  expect(titles('My sources')).toEqual(['web']);
  expect(titles('Artifact Hub')).toEqual(['web-two', 'kept']);
  expect(said()).toContain('Artifact Hub59');
  expect(said()).toContain('Org Inc');
  fireEvent.click([...document.querySelectorAll('[aria-label="Artifact Hub"] a')].find(item => item.textContent === 'kept')!);
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'repo:lab', mark: 'm', name: 'kept' } }]);
  // Another key is another search, and nobody sent that one.
  await type('web-');
  expect(toHub()).toHaveLength(1);
  expect(titles('Artifact Hub')).toEqual([]);
});

it('puts the charts that were given up last, with a mark', async () => {
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => ready([theirs('old', { deprecated: true }), theirs('new'), theirs('newer')]) });
  await show('helm-charts');
  await type('ne');
  await send();
  expect(titles('Artifact Hub')).toEqual(['new', 'newer', 'old']);
  expect([...document.querySelectorAll('[aria-label="Artifact Hub"] li')].map(card => card.textContent?.includes('Deprecated'))).toEqual([false, false, true]);
});

it('says the host of each chart, and its repository where neither the host nor the publisher does', async () => {
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => ready([theirs('one'), theirs('two', { publisher: 'Big Name', repository: 'someone-else', host: 'shop.elsewhere.test' }), theirs('three', { publisher: 'pirates', repository: 'pirates', host: 'registry.test' }), theirs('four', { publisher: 'Bitnami', repository: 'bit-nami-', host: 'registry.test' })]) });
  await show('helm-charts');
  await type('o');
  await send();
  const lines = () => [...document.querySelectorAll('bdi')].map(host => host.parentElement?.parentElement?.textContent);
  expect(lines()).toEqual(['charts.org.test', 'someone-elseshop.elsewhere.test', 'registry.test', 'bit-nami-registry.test']);
  fireEvent.click(document.querySelector('[aria-label="List"]')!);
  await settle();
  expect(lines()).toEqual(['charts.org.test', 'someone-elseshop.elsewhere.test', 'piratesregistry.test', 'bit-nami-registry.test']);
});

it('opens the first own chart on Enter, and sends the name of none', async () => {
  answer({ 'helm.charts.search': ({ query }) => catalog(String(query).startsWith('acme') ? [own('acme-payroll')] : []), 'helm.charts.hub': () => ready([]) });
  const page = await show('helm-charts');
  fireEvent.change(field(), { target: { value: 'acme-payroll' } });
  fireEvent.keyDown(field(), { key: 'Enter' }); // Before the sources answered to these words.
  await settle();
  expect([page.opened, toHub()]).toEqual([[], []]);
  await enter();
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'repo:lab', name: 'acme-payroll' } }]);
  expect(toHub()).toEqual([]);
  // The arrows lead through the own charts to the entry, and to it last.
  fireEvent.keyDown(field(), { key: 'ArrowDown' });
  expect(document.activeElement?.textContent).toBe('acme-payroll');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(button('Search Artifact Hub'));
});

it('sends the words on Enter only where the entry stands as the chosen one', async () => {
  let more: object = {};
  answer({ 'helm.charts.search': () => catalog([], more), 'helm.charts.hub': () => ready([theirs('found')]) });
  const source = { id: 'repo:lab', kind: 'repository', label: 'lab', state: 'ready', charts: 9, matched: 0 };
  // Nobody knows what an index that was not read has, and with another filter the own charts are out of sight.
  for (const [at, sources, params] of [[1, [{ ...source, state: 'reading' }], {}], [2, [{ ...source, state: 'unreadable' }], {}], [4, [{ ...source, id: 'oci://ghcr.test/org', kind: 'registry', state: 'notListed' }], {}], [3, [{ ...source, matched: 1 }], { source: 'hub' }]] as const) {
    more = { sources };
    await show('helm-charts', params);
    await type(`unsure-${at}`);
    expect(document.querySelector('[data-entry] kbd')).toBeNull();
    await enter();
    expect(toHub()).toEqual([]);
    cleanup();
  }
  more = {};
  await show('helm-charts');
  await type('nothing-own');
  expect(button('Search Artifact Hub').parentElement?.textContent).toMatch(/Search Artifact Hub.+/);
  await enter();
  expect(toHub().map(({ input }) => input.query)).toEqual(['nothing-own']);
  expect(titles('Artifact Hub')).toEqual(['found']);
});

it('tells two publishers with one name apart on the card, in the list and on the page', async () => {
  const two = [theirs('redis', { source: 'hub:bitnami', publisher: 'Bitnami', repository: 'bitnami', host: 'charts.bitnami.test' }), theirs('redis', { source: 'hub:zz', publisher: 'Bitnami', repository: 'zz-attacker', host: 'evil.test' })];
  answer({ ...chartOf, 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => ready(two) });
  for (const view of ['cards', 'list']) {
    await show('helm-charts', { view });
    await type('redis'); await enter();
    // The mark stands with the repository and its host, and never with the name alone.
    const marks = [...document.querySelectorAll('[aria-label="Verified publisher"]')];
    expect(marks.map(mark => mark.parentElement?.textContent)).toEqual(['charts.bitnami.test', 'zz-attackerevil.test']);
    cleanup();
  }
  allowChart('hub:org', 'told-apart');
  await show('helm-chart', { source: 'hub:org', name: 'told-apart' });
  expect(said()).toContain('org · charts.org.test · Verified publisher');
});

it('drops an answer that comes after that of a newer search, and ends what a page asked when it closes', async () => {
  const slow: Record<string, (value: unknown) => void> = {};
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': ({ query }) => new Promise(resolve => { slow[String(query)] = resolve; }) });
  const page = await show('helm-charts');
  await type('older'); await enter();
  await type('newer'); await enter();
  expect(toHub().map(({ signal }) => signal?.aborted)).toEqual([true, false]);
  slow.newer(ready([theirs('new-one')]));
  await settle();
  slow.older(ready([theirs('old-one')]));
  await settle();
  expect(titles('Artifact Hub')).toEqual(['new-one']);
  await type('left'); await enter();
  page.leave();
  expect(toHub().at(-1)?.signal?.aborted).toBe(true);
});

it('keeps the own charts when Artifact Hub is paused, silent or answers nonsense, and asks again only on a press', async () => {
  const answers: unknown[] = [{ state: 'paused', seconds: 30 }, { state: 'unreachable' }, { nonsense: true }, undefined, ready([theirs('at-last')])];
  answer({ 'helm.charts.search': () => catalog([own('mine')]), 'helm.charts.hub': () => answers.shift() });
  await show('helm-charts');
  await type('fault'); await send();
  expect(said()).toMatch(/Artifact Hub paused.*Retry in 30 s/);
  expect(said()).toContain('About mine');
  await press('Retry');
  expect(toHub()).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(toHub()).toHaveLength(1);
  for (const word of ['not reachable', 'not readable', 'not reachable']) {
    await press('Retry');
    expect(said()).toContain(`Artifact Hub ${word}`);
    expect(said()).toContain('About mine');
  }
  await press('Retry');
  expect(titles('Artifact Hub')).toEqual(['at-last']);
});

it('browses a category page by page, in the orders that Artifact Hub has, and keeps it for the way back', async () => {
  answer({ 'helm.charts.search': () => catalog([own('mine')]), 'helm.charts.hub': ({ offset, sort }) => ready([theirs(`${String(sort)}-${String(offset)}`), theirs('twice')], { total: 120, ...(offset ? {} : { next: 60 }) }) });
  const page = await show('helm-charts');
  expect(said()).not.toContain('Databases');
  await category('Databases');
  expect(toHub().map(({ input }) => input)).toEqual([{ category: 2, sort: 'stars', offset: 0 }]);
  expect(page.params().cat).toBe('2');
  expect(said()).toContain('120 charts');
  expect(said()).not.toContain('About mine');
  await press('Show more');
  expect(titles('Artifact Hub')).toEqual(['stars-0', 'twice', 'stars-60']);
  const { params } = page;
  page.leave();
  await show('helm-charts', params());
  expect(titles('Artifact Hub')).toEqual(['stars-0', 'twice', 'stars-60']);
  expect(toHub()).toHaveLength(2);
});

it('names Artifact Hub as the source of a category, searches within the category, and lets nothing take the category away unasked', async () => {
  answer({ 'helm.charts.search': () => catalog([own('mine')]), 'helm.charts.hub': ({ query }) => ready([theirs(typeof query === 'string' ? `found-${query}` : 'any')]) });
  const page = await show('helm-charts');
  const picked = (label: string) => screen.getByRole('combobox', { name: label }).textContent;
  await category('Messaging');
  expect(picked('Source')).toBe('Artifact Hub');
  await type('redis');
  expect([page.params().cat, picked('Category'), toHub().length]).toEqual(['8', 'Messaging', 1]);
  await send();
  expect(toHub().at(-1)!.input).toEqual({ category: 8, query: 'redis', sort: 'stars', offset: 0 });
  expect([page.params().cat, titles('Artifact Hub')]).toEqual(['8', ['found-redis']]);
  fireEvent.click(screen.getByRole('combobox', { name: 'Show' }));
  expect(screen.getByRole('option', { name: /^Installed/ }).getAttribute('aria-disabled')).toBe('true');
});

it('keeps a category and its search where the value that is shown is chosen again, and Enter asks again after a search that failed', async () => {
  let down = false;
  answer({ 'helm.charts.search': () => catalog([own('mine')]), 'helm.charts.hub': ({ query }) => down ? undefined : ready([theirs(typeof query === 'string' ? `found-${query}` : 'any')]) });
  const page = await show('helm-charts');
  await category('Analytics');
  down = true;
  await type('queue'); await send();
  down = false;
  await enter();
  expect(toHub()).toHaveLength(3);
  expect(titles('Artifact Hub')).toEqual(['found-queue']);
  fireEvent.click(screen.getByRole('combobox', { name: 'Source' })); fireEvent.click(screen.getByRole('option', { name: 'Artifact Hub' })); await settle();
  await category('Analytics');
  expect([page.params().cat, page.params().hub, titles('Artifact Hub')]).toEqual(['9', 'queue', ['found-queue']]);
});

it('sends nothing for a letter typed on the closed Category picker, and offers the question to be pressed', async () => {
  answer({ 'helm.charts.search': () => catalog([own('web')]), 'helm.charts.hub': () => ready([theirs('postgres')]) });
  await show('helm-charts');
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Category' }), { key: 'm' });
  await settle();
  expect(screen.getByRole('combobox', { name: 'Category' }).textContent).toBe('Monitoring');
  expect(toHub()).toEqual([]);
  await press('Browse Artifact Hub');
  expect(toHub()).toHaveLength(1);
});

it('browses all of Artifact Hub from the Category picker, leaves what narrows to the sources of this computer behind, and comes back with All categories', async () => {
  answer({ 'helm.charts.search': () => catalog([own('mine')]), 'helm.charts.hub': () => ready([theirs('any')]) });
  const page = await show('helm-charts', { show: 'installed', source: 'repo:lab' });
  await category('All Artifact Hub');
  expect(page.params()).toEqual({ cat: 'all' });
  expect(titles('Artifact Hub')).toEqual(['any']);
  await category('All categories');
  expect(page.params()).toEqual({});
});

it('ends what it keeps after five minutes, asks for nothing by itself then, and always asks on Read again', async () => {
  let turn = 0;
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => turn++ === 2 ? { state: 'paused', seconds: 1200 } : ready([theirs(`turn-${turn}`)]) });
  const page = await show('helm-charts');
  await type('old'); await enter();
  expect(titles('Artifact Hub')).toEqual(['turn-1']);
  // It renews nothing under the eyes of a person, and nothing while nobody looks.
  await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
  expect(titles('Artifact Hub')).toEqual(['turn-1']);
  const { params } = page;
  page.leave();
  const back = await show('helm-charts', params());
  expect([titles('Artifact Hub'), toHub().length]).toEqual([[], 1]);
  await send();
  expect(titles('Artifact Hub')).toEqual(['turn-2']);
  // What is there stays when it cannot be renewed.
  const again = async () => { fireEvent.click(document.querySelector('[aria-label="Read again"]')!); await settle(); };
  await again();
  expect(toHub().at(-1)?.input).toMatchObject({ query: 'old', fresh: true });
  expect(titles('Artifact Hub')).toEqual(['turn-2']);
  expect(said()).toContain('Artifact Hub pausedRetry in 20 min');
  await again();
  expect(titles('Artifact Hub')).toEqual(['turn-4']);
  back.leave();
});

it('joins its results anew when the sources changed, and asks Artifact Hub nothing for it', async () => {
  let kept = false;
  const source = (id: string) => ({ id, kind: 'repository', label: 'lab', mark: 'm', state: 'ready', charts: 9, matched: 1 });
  answer({
    'helm.charts.search': () => kept ? catalog([own('web')], { sources: [source('repo:lab')] }) : catalog([], { sources: [] }),
    'helm.charts.hub': ({ held }) => held && !kept ? { state: 'stale' } : ready([theirs('web', kept ? { own: { source: 'repo:lab', mark: 'm', label: 'lab' } } : {}), theirs('other')]),
  });
  const page = await show('helm-charts');
  await type('joined'); await enter();
  expect(titles('Artifact Hub')).toEqual(['web', 'other']);
  const { params } = page;
  page.leave();
  kept = true;
  await show('helm-charts', params());
  expect([titles('My sources'), titles('Artifact Hub')]).toEqual([['web'], ['other']]);
  expect(toHub().map(({ input }) => input.held ?? false)).toEqual([false, true]);
});

it('joins the results of one search for each pane with its own sources, once', async () => {
  answer({ 'helm.charts.hub': ({ held }) => ready([theirs(held ? 'joined' : 'asked')]) });
  const of = { subject: OF_PLUGIN }, question = { query: 'panes' }, one = renderHook(() => useHub('kubernetes', of, question, 'match', 'one'));
  act(() => { one.result.current.send(question); });
  await settle();
  const two = renderHook(() => useHub('kubernetes', of, question, 'match', 'two'));
  for (let turn = 0; turn < 10; turn++) await settle();
  expect(toHub().map(({ input }) => input.held ?? false)).toEqual([false, true]);
  expect([one, two].map(({ result }) => result.current.rows?.charts.map(({ name }) => name))).toEqual([['asked'], ['joined']]);
});

it('reads its sources again when another window changed them', async () => {
  let kept = true;
  answer({ 'helm.charts.search': () => kept ? catalog([own('web')]) : catalog([], { sources: [] }) });
  await show('helm-charts');
  expect(said()).toContain('About web');
  kept = false;
  const other = new BroadcastChannel('omniview-kubernetes-helm-sources');
  other.postMessage('changed');
  vi.useRealTimers();
  await vi.waitFor(() => { expect(said()).not.toContain('About web'); });
  other.close();
});

it('says only how Artifact Hub is where it gave no answer, and Enter asks it again', async () => {
  const answers: unknown[] = [{ state: 'unreachable' }, ready([theirs('at-last')])];
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => answers.shift() });
  await show('helm-charts');
  await type('silent'); await enter();
  expect(said()).toContain('Artifact Hub not reachable');
  expect(said()).not.toContain('No matching charts');
  await enter();
  expect(titles('Artifact Hub')).toEqual(['at-last']);
});

it('says on the page of a chart that Artifact Hub was removed', async () => {
  answer({ ...chartOf, 'helm.charts.versions': () => { throw Object.assign(new Error('Refused'), { code: 'NOT_FOUND', title: 'Not found', message: 'This source is not configured.', detail: 'This source is not configured.', status: 409, type: 'omniview:x' }); } });
  allowChart('hub:org', 'gone');
  await show('helm-chart', { source: 'hub:org', name: 'gone' });
  expect(said()).toContain('Artifact Hub removed');
  expect(document.querySelector('[aria-label="Version"]')).toBeNull();
});

it('is the catalog of before when Artifact Hub was removed', async () => {
  answer({ 'helm.charts.search': () => catalog([own('mine')], { hub: false, wellKnown: undefined }) });
  const page = await show('helm-charts');
  expect(said()).not.toMatch(/Artifact Hub|Databases|Well-known/);
  await type('mine'); await enter();
  expect(page.opened).toEqual([{ page: 'helm-chart', params: { source: 'repo:lab', name: 'mine' } }]);
});

const version = { version: '2.0.0', appVersion: '3', created: '2026-12-20T00:00:00Z', deprecated: false, kubeVersion: '', fits: 'unknown', installed: 0 };
const chartOf = {
  'helm.charts.versions': () => ({ state: 'ready', address: 'https://charts.org.test', mark: '', label: 'Artifact Hub', total: 1, installs: 'unknown', releases: [], versions: [version], hub: { publisher: 'Org Inc', repository: 'org', host: 'charts.org.test', verified: true, official: true, stars: 40 } }),
  'helm.charts.read': () => ({ name: 'web', version: '2.0.0', files: [], trust: { digest: `sha256:${'b'.repeat(64)}`, stated: 'matches', provenance: 'unsigned' } }),
};
const hubChart = { source: 'hub:org', name: 'web' };
it('asks nothing for a chart in a tab that is opened again, until Load is pressed', async () => {
  answer(chartOf);
  const page = await show('helm-chart', { ...hubChart, version: '2.0.0' });
  act(() => { window.dispatchEvent(new Event('focus')); });
  await settle();
  expect(asked).toEqual([]);
  expect(said()).toContain('web 2.0.0');
  await press('Load');
  expect(asked.map(({ action }) => action)).toEqual(['helm.charts.versions', 'helm.charts.read', 'helm.charts.render']);
  expect(said()).toContain('Org Inc · Official');
  // The way back to it in the same window is no second press, for five minutes.
  page.leave();
  const back = await show('helm-chart', hubChart);
  expect(button('Load')).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
  expect(button('Load')).toBeUndefined();
  back.leave();
  asked = [];
  await show('helm-chart', hubChart);
  expect(button('Load')).toBeDefined();
  expect(asked).toEqual([]);
});

it('takes the press on a chart in the catalog as the yes for its page', async () => {
  answer({ ...chartOf, 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => ready([theirs('pressed'), theirs('other')]) });
  const page = await show('helm-charts');
  await type('press'); await enter();
  fireEvent.click([...document.querySelectorAll('[aria-label="Artifact Hub"] a')].find(item => item.textContent === 'pressed')!);
  page.leave();
  asked = [];
  await show('helm-chart', { source: 'hub:org', name: 'other' });
  expect(asked).toEqual([]);
  cleanup();
  await show('helm-chart', { source: 'hub:org', name: 'pressed' });
  expect(asked[0]?.input).toEqual({ source: 'hub:org', name: 'pressed' });
});

it('leads to an install that carries the name on Artifact Hub, and keeps nothing', async () => {
  answer(chartOf);
  allowChart('hub:org', 'web');
  const page = await show('helm-chart', hubChart);
  await press('Install…');
  fireEvent.click(document.querySelector('ul[aria-label="Connected"] a')!);
  const [{ resource }] = page.opened as [{ resource?: LinkedTarget } & LinkedTarget], { address } = (resource ?? page.opened[0] as LinkedTarget).reference;
  const to = reviewTarget(address);
  expect(to).toEqual({ page: 'helm-install', params: { hub: 'org', chart: 'web', version: '2.0.0', digest: `sha256:${'b'.repeat(64)}` } });
  const choice = choiceIn(to!.params as Record<string, string>, {});
  expect([lacking(choice), sourceOf(choice)]).toEqual([undefined, { source: 'hub', repository: 'org', chart: 'web', version: '2.0.0', digest: `sha256:${'b'.repeat(64)}` }]);
  expect(runAction).not.toHaveBeenCalled();
});

it('shows no pre-release as the version of a chart', async () => {
  answer({ 'helm.charts.search': () => catalog([]), 'helm.charts.hub': () => ready([theirs('early', { version: '' })]) });
  await show('helm-charts', { view: 'list' });
  await type('early'); await enter();
  expect(document.querySelector('[aria-label="Only a pre-release"]')).not.toBeNull();
});
