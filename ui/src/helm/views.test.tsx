import { LinkProvider, MenuHost, ThemeProvider, VisualSourceProvider } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { jsonToValue, valueToJSON, type DataState, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


import checkoutAnswer from './answers/checkout.json';
import mixedAnswer from './answers/mixed';
import brokenAnswer from './answers/pull-broken.json';
import storefrontAnswer from './answers/storefront.json';
import { helmPages } from './contribution';
import type { ObjectTaskProps } from './host';
import { factsOf, rowOf } from './record';
import type { ReleaseBinding } from './releases';
import { snapshotOf, useNow } from './source';
import { act, endLast, textIn } from './testing';
import { absent, denied, known, noPods, text, unknown, type ChangeSet, type ChangedObject, type Known, type Member, type Neighbour, type ReleaseAct, type ReleaseFacts } from './views/facts';
import { History } from './views/history';
import { ManifestSheet } from './views/manifest';
import { Overview } from './views/overview';
import { reviewTarget } from './fleet/links';
import { COMPARE_LIVE } from './operations';
import { countReleases } from './views/listing';
import { ClusterName } from './views/parts';
import { MissingRelease, ReleaseFrame } from './views/release';
import { Resources } from './views/resources';
import { Topology } from './views/topology';
import { clock, helmFace, helmStatuses } from './views/words';

// What a person reads in each state. The answers are the ones that the plugin's own backend gave in a cluster.

type Answer = { readonly state: Partial<DataState> & Pick<DataState, 'phase'>; readonly data?: readonly HostRecord[]; readonly generation?: number };
const host = vi.hoisted(() => ({ marks: false, pressed: 0, gaps: undefined as unknown, answer: undefined as unknown as (binding: unknown) => Answer | undefined, asked: [] as unknown[], refreshed: [] as unknown[], called: [] as unknown[], newer: undefined as unknown, refused: '', targets: {} as Record<string, unknown>, connection: 'connected', why: undefined as string | undefined, started: 0,
  told: { by: undefined as unknown, answers: new Map<string, Answer | undefined>() } }));
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({
  ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
  useBinding(binding: unknown) {
    if (binding) host.asked.push(binding);
    // As in a window, the data is one object until the host answers again.
    if (host.told.by !== host.answer) host.told = { by: host.answer, answers: new Map() };
    const key = JSON.stringify(binding), { answers } = host.told;
    if (binding && !answers.has(key)) answers.set(key, host.answer(binding));
    const { state, data, generation = 1 } = answers.get(key) ?? { state: { phase: 'idle' } };
    return { data, generation, state: { coverage: 'complete', freshness: 'live', source: { owner: 'kubernetes', key: 'read' }, asOf: Date.parse(now), ...state }, refresh: async () => { host.refreshed.push(binding); } };
  },
  // One answer for each connection, as the host keeps it.
  useResolvedResourceTarget: ({ route, type }: { route: { connection: string }; type: string }) => host.targets[route.connection] ??= { data: { target: { route, type, provider: 'kubernetes', authority: 'a', scope: [] } } },
  // The plugin gives no answer to a question here, so a page that asks one is as it is while it waits.
  callAction: ({ request }: { request: { readonly action: string } }) => { host.called.push(request); if (host.refused === request.action) return Promise.reject(new Error('refused')); if (host.gaps && request.action === 'helm.releases.gaps') return Promise.resolve(jsonToValue({ gaps: host.gaps } as never)); return host.newer && request.action === 'helm.charts.newer' ? Promise.resolve(host.newer) : new Promise(() => undefined); },
  useConnectionReadiness: () => ({ phase: host.connection, message: host.why, connect: async () => { host.started += 1; }, ...(host.marks && { retryByPress: async () => { host.pressed += 1; } }), connection: { name: 'work', data: { namespace: 'shop' } }, retry: async () => undefined }),
}));

// The plugin's own answers to which connection a page reads. The rest of the plugin is not needed for it.
vi.mock('./host', async original => ({
  ...await original<typeof import('./host')>(),
  useChosenConnection: () => ({ chosen: { id: 'work' }, named: 'work', pending: false, unambiguous: true }),
  useRecordOpen: () => undefined, useServerVersion: () => 'v1.34.0',
}));
const tasks: ObjectTaskProps[] = [];
const { 'helm-releases': releases, 'helm-release': release } = helmPages(() => ({ objectTarget: ({ kind, name, namespace }) => kind === 'Deployment' || kind === 'Pod' ? { page: kind.toLowerCase(), params: { namespace: namespace!, name } } : undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), () => null, task => { tasks.push(task); return null; });

const failed = checkoutAnswer.detail, storefront = storefrontAnswer.detail;
const now = '2026-12-23T19:10:00.000Z';
let root: Root | undefined, box: HTMLElement;
const { navigator: navigatorOfWindow } = globalThis;
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  // The table draws the rows that fit, and in a document without a layout none would.
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
const leave = () => { act(() => { root?.unmount(); }); root = undefined; document.body.replaceChildren(); };
// All that a test can leave behind goes before the next one, and not at its own end: one that is cut off never comes there.
beforeEach(async () => {
  await endLast();
  leave();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal('navigator', navigatorOfWindow);
  vi.stubGlobal('ClipboardItem', undefined);
  box = document.body.appendChild(document.createElement('div')); root = createRoot(box);
  Object.assign(host, { gaps: undefined, asked: [], refreshed: [], called: [], newer: undefined, refused: '', connection: 'connected', why: undefined, started: 0, marks: false, pressed: 0 });
  tasks.length = 0; opened.length = 0;
});
afterEach(leave);
const links = { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined, resources: { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined } };
function show(view: ReactNode): string {
  act(() => { root!.render(<ThemeProvider themeId="void"><LinkProvider handler={links}><MenuHost>{view}</MenuHost></LinkProvider></ThemeProvider>); });
  return said();
}
const said = () => textIn(document.body);
/** What a page draws no word for: names, tips and descriptions. */
const heard = () => document.body.innerHTML;
const times = (whole: string, part: string) => whole.split(part).length - 1;
const press = (name: string) => { act(() => { [...document.querySelectorAll<HTMLElement>('button, a, [role="radio"]')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)!.click(); }); };

const connection = { id: 'work', label: 'work', releaseVisual: 'type:release' };
const way: ReleaseAct = { copy: async () => undefined, openReleases() {}, openTab() {}, setParams() {}, link: { tab: () => ({ page: 'helm-release' }) } };
function factsFrom(answer: Record<string, unknown>, more: Partial<ReleaseFacts> = {}): ReleaseFacts {
  return { ...factsOf(rowOf(answer, { key: 'a' })!, answer, { connection, now, reading: { state: 'read', at: now } }), ...more };
}
/** The same release after somebody looked at its objects. */
const lived = (facts: ReleaseFacts, live: Member['live']): ReleaseFacts => ({ ...facts, members: facts.members.map(item => ({ ...item, live })) });
const pod: Member = { id: 'pod', ref: { group: '', kind: 'Pod', name: 'checkout-1' }, relation: 'controller', owner: 'gone', live: known({ state: { role: 'healthy', label: 'Running' } }) };
const overview = (facts: ReleaseFacts) => show(<Overview facts={facts} act={way} params={{}} />);
const topology = (facts: ReleaseFacts, lens: string) => show(<Topology facts={facts} act={way} params={{ lens }} opened={{}} onOpened={() => undefined} />);

describe('words', () => {
  it('gives the green of a verdict to nothing that Helm stored', () => {
    expect(helmStatuses.filter(word => helmFace(word).role === 'healthy')).toEqual([]);
    expect(helmFace('Deployed').role).toBe('stopped');
    expect(helmFace('Failed').role).toBe('error');
  });
});

describe('a release', () => {
  it('says that the upgrade failed and what Helm reported, once', () => {
    const page = overview(factsFrom(failed));
    expect(page).toContain('r2 failed');
    expect(times(page, 'timed out')).toBe(1);
  });

  it('counts the Pod of a hook to no Pods of the release, and says that a test did not run', () => {
    const facts = factsFrom({ ...storefront, operation: 'upgrade', finished: true, hooks: [{ kind: 'Pod', name: 'web-test-x1', events: ['test'], stages: { test: 'notRun' } }, { kind: 'Job', name: 'load', events: ['post-upgrade'], stages: { 'post-upgrade': 'notRun' } }] });
    const page = overview({ ...facts, pods: known(noPods), members: [...facts.members, pod] });
    const listed = [...document.querySelectorAll('[aria-label="Pods"] tbody tr')].map(row => row.textContent);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toContain('checkout-1');
    expect(page).toContain('0 of 2 hooks ran');
    expect(page).toContain('1 not runtest');
    expect(topology({ ...facts, path: known([]) }, 'path')).not.toContain('web-test-x1');
  });

  it('has the upgrade of a healthy release in sight, also beside its last run', () => {
    const base = factsFrom(storefront), facts = { ...base, deployed: base.head, health: known({ word: 'Ready' as const, failing: [] }) } as ReleaseFacts;
    const shown = (act: ReleaseAct) => { show(<ReleaseFrame facts={facts} act={act} params={{}} tab="overview">{null}</ReleaseFrame>); return [...document.querySelectorAll('header button')].map(item => item.textContent); };
    const upgrade = () => undefined;
    expect(shown({ ...way, upgrade, openRun: upgrade })).toEqual(expect.arrayContaining(['View rollout', 'Upgrade…']));
    expect(shown({ ...way, upgrade })).toContain('Upgrade…');
  });

  it('opens the review of the newer chart that it names, and leaves the upgrade of a managed release to the menu', () => {
    const base = factsFrom(storefront), upgrade = vi.fn(), newer = { version: '9.9.9', name: 'store', source: 'repo:lab', mark: 'm' };
    const facts = { ...base, deployed: base.head, newer, health: known({ word: 'Ready' as const, failing: [] }) } as ReleaseFacts;
    const shown = (more: Partial<ReleaseFacts>) => show(<ReleaseFrame facts={{ ...facts, ...more }} act={{ ...way, upgrade }} params={{}} tab="overview">{null}</ReleaseFrame>);
    shown({});
    press('Upgrade to 9.9.9…');
    expect(upgrade).toHaveBeenCalledWith(newer);
    const flux = { kind: 'flux' as const, object: { kind: 'HelmRelease', namespace: 'apps', name: 'checkout' }, objects: 3 };
    const page = shown({ manager: known({ tools: [flux], stray: [], of: 3 }) });
    expect(page).toContain('Flux apps/checkout');
    expect(page).not.toContain('Upgrade to');
    // One stray label, or two tools at once, move nothing.
    expect(shown({ manager: known({ tools: [], stray: [flux], of: 500 }) })).toContain('Upgrade to 9.9.9…');
    expect(shown({ manager: known({ tools: [flux, { ...flux, kind: 'argo' }], stray: [], of: 3 }) })).toContain('Upgrade to 9.9.9…');
  });

  it('asks for the logs and the restart of one workload at once, and of several by name', () => {
    const logs = vi.fn(), restart = vi.fn(), base = lived(factsFrom(storefront), known({ state: { role: 'healthy', label: 'Ready' }, owned: true })), one = { ...base, deployed: base.head } as ReleaseFacts;
    const frame = (facts: ReleaseFacts, more: Partial<ReleaseAct> = {}) => show(<ReleaseFrame facts={facts} act={{ ...way, logs, restart, ...more }} params={{}} tab="overview">{null}</ReleaseFrame>);
    frame(one);
    press('Logs');
    const web = one.members.find(({ ref }) => ref.kind === 'Deployment')!;
    expect(logs).toHaveBeenCalledWith(web);
    // The manifest can name an object that another release has, or that lost its marks. Neither is this release's to ask or to restart, and nor is one that nobody could read.
    for (const live of [known({ state: { role: 'attention', label: 'Other release' }, owned: false }), known({ state: { role: 'info', label: 'Present' } }), denied('get deployments in shop'), unknown('No answer')] as Member['live'][]) {
      frame({ ...one, members: [{ ...web, id: 'bank', ref: { ...web.ref, name: 'payments' }, live }] });
      expect([...document.querySelectorAll('header button')].map(item => item.textContent)).not.toContain('Logs');
      frame({ ...one, members: [...one.members, { ...web, id: 'bank', ref: { ...web.ref, name: 'payments' }, live }] });
      press('Logs');
      expect(logs).toHaveBeenLastCalledWith(web);
    }
    logs.mockClear();
    const worker = { ...web, id: 'worker', ref: { ...web.ref, name: 'worker', namespace: 'edge' } };
    frame({ ...one, members: [...one.members, worker] });
    press('Logs');
    expect(logs).not.toHaveBeenCalled();
    expect(said()).toContain('Deployment worker in edge');
    // One that the cluster does not have has no logs.
    frame({ ...one, members: one.members.map(item => ({ ...item, live: absent })) });
    expect([...document.querySelectorAll('header button')].map(item => item.textContent)).not.toContain('Logs');
  });

  it('has the way back and then the upgrade of a failed release in sight, and an upgrade alone where nothing is to go back to', () => {
    const none = () => undefined, act: ReleaseAct = { ...way, upgrade: none, rollback: none, uninstall: none, recover: none };
    const shown = (facts: ReleaseFacts) => { show(<ReleaseFrame facts={facts} act={act} params={{}} tab="overview">{null}</ReleaseFrame>); return [...document.querySelectorAll('header button')].map(item => item.textContent).filter(label => /rollback|Upgrade|Uninstall/.test(label)); };
    const base = factsFrom(failed), rollback = { to: 1 } as ReleaseFacts['rollback'];
    expect(shown({ ...base, rollback })).toEqual(['Review rollback to r1…', 'Upgrade…']);
    expect(shown({ ...base, rollback, deployed: undefined })).toEqual(['Review rollback to r1…', 'Upgrade…']);
    expect(shown({ ...base, rollback: undefined, deployed: undefined })).toEqual(expect.arrayContaining(['Upgrade…', 'Uninstall…']));
    // A deployed revision that is not proven to be the cause: the way back waits in the menu.
    const sick = lived(factsFrom(storefront), known({ state: { role: 'error', label: 'Degraded 0/1' }, owned: true })), web = sick.members.find(({ ref }) => ref.kind === 'Deployment')!;
    const trouble = { ...sick, deployed: sick.head, rollback, health: known({ word: 'Degraded', title: 'It fails', cause: 'exit', failing: [web.id] }) } as unknown as ReleaseFacts;
    expect(shown(trouble)).not.toContain('Review rollback to r1…');
    // Without a result it is recovered first.
    expect(shown({ ...factsFrom({ ...failed, status: 'pending-upgrade', history: [] }), rollback })).not.toContain('Upgrade…');
  });

  it('says what a stored record tells of an attempt without an end, of an uninstall and of notes that were cut', () => {
    expect(overview(factsFrom({ ...failed, status: 'pending-upgrade', updated: '2026-12-23T18:50:00Z', history: [] }))).toContain('r2 has no result');
    const gone = factsFrom({ ...failed, status: 'uninstalled', history: [], deleted: '2026-12-23T19:05:00Z' });
    expect(overview(gone)).toContain(`Uninstalled · ${clock('2026-12-23T19:05:00Z')}`);
    const notes = factsFrom({ ...failed, notesTruncated: true });
    expect(notes.pending).toBeUndefined();
    expect(factsFrom({ ...failed, status: 'pending-upgrade', history: [] }).pending).toBeDefined();
    const sheet = show(<ReleaseFrame facts={notes} act={way} params={{ sheet: 'notes' }} tab="overview">{null}</ReleaseFrame>);
    expect(sheet).toContain('Truncated');
    expect(heard()).toContain('Values withheld: 3');
  });

  it("says once how many resources a release has", () => {
    const facts = factsFrom(storefront);
    const page = show(<ReleaseFrame facts={facts} act={way} params={{}} tab="resources"><Resources facts={facts} act={way} params={{}} /></ReleaseFrame>);
    expect(page.split(`${facts.members.length} resources`)).toHaveLength(2);
  });

  it('says the reason that was given, not one of its own', () => {
    expect(overview(factsFrom(storefront, { health: unknown('The cluster did not answer') }))).toContain('Unknown');
    expect(heard()).toContain('The cluster did not answer');
    expect(heard()).not.toContain('not read yet');
    show(<Resources facts={factsFrom(storefront, { health: unknown('The cluster did not answer') })} act={way} params={{}} />);
    expect(heard()).toContain('The cluster did not answer');
  });

  it.each<[string, Member['live'], string, string]>([
    ['refused', denied('get deployments in shop'), 'No access', 'Not found'],
    ['not there', absent, 'Not found', 'No access'],
    ['old', { state: 'stale', since: now, value: { state: { role: 'healthy', label: 'Ready 1/1' } } }, 'Was Ready 1/1', 'Not found'],
  ])('tells an object that is %s from every other', (_, live, word, never) => {
    const page = show(<Resources facts={lived(factsFrom(storefront), live)} act={way} params={{}} />);
    expect(page).toContain(word);
    expect(page).not.toContain(never);
  });

  it('calls no read live, and no old state current', () => {
    const facts = factsFrom(storefront);
    const old: Member['live'] = { state: 'stale', since: now, value: { state: { role: 'healthy', label: 'Running' } } };
    expect(overview({ ...facts, pods: known(noPods), members: [...facts.members, { ...pod, live: old }] })).toContain('Was Running');
    const frame = (more: Partial<ReleaseFacts>) => show(<ReleaseFrame facts={{ ...facts, ...more }} act={way} params={{}} tab="overview">{null}</ReleaseFrame>);
    expect(frame({})).toContain(clock('2026-12-23T19:10:00Z'));
    expect(said()).not.toContain('Live');
    expect(frame({ reading: { state: 'stale', since: '2026-12-23T18:58:00Z' }, health: { state: 'stale', since: '2026-12-23T18:58:00Z', value: { word: 'Ready', ready: 1, desired: 1, title: '1 replica is ready', failing: [] } } }))
      .toMatch(new RegExp(`Was Ready 1/1.*Stale · ${clock('2026-12-23T18:58:00Z')}`));
  });

  it.each<[string, Known<readonly never[]>, string]>([
    ['nobody looked', unknown('The path is not read yet'), 'Path unknownThe path is not read yet'],
    ['nobody may look', denied('list endpointslices in shop'), 'No access to pathNeeds list endpointslices in shop'],
    ['somebody looked and found none', known([]), 'No workloads'],
  ])('answers for the path when %s, beside a Pod that is known', (_, path, answer) => {
    const facts = factsFrom(storefront);
    const page = topology({ ...facts, members: [pod], pods: known(noPods), path }, 'path');
    expect(page).toContain(answer);
    expect(page).not.toContain('No Pods');
  });
  it('claims that there are no Pods only after somebody looked for them', () => {
    const facts = factsFrom(storefront);
    expect(topology(facts, 'placement')).toContain('The Pods are not read yet');
    expect(said()).not.toContain('No Pods');
    expect(topology({ ...facts, pods: denied('list pods in shop') }, 'placement')).toContain('Needs list pods in shop');
    expect(topology({ ...facts, pods: known(noPods) }, 'placement')).toContain('No Pods');
  });

  it('answers for the Pods, their causes and their places in every state that a reader can be in', () => {
    const facts = factsFrom(checkoutAnswer.detail, { health: known({ word: 'Degraded', ready: 0, desired: 1, title: '0 of 1 replica is ready', failing: ['pod'] }) });
    const bad: Member = { ...pod, live: known({ state: { role: 'error', label: 'ImagePullBackOff' }, problem: { title: 'Image not found', message: 'registry.invalid/missing:1' }, pod: { ready: false, node: 'worker-1' } }) };
    const seen: ReleaseFacts = { ...facts, members: [...facts.members, bad], pods: known(noPods) };
    expect(overview(seen)).toContain('ImagePullBackOff');
    expect(topology(seen, 'placement')).toMatch(/worker-1.*ImagePullBackOff/);
    expect(topology(seen, 'ownership')).toContain('Image not found');
    const since = '2026-12-23T18:58:00Z';
    const old: ReleaseFacts = { ...seen, pods: { state: 'stale', value: noPods, since }, members: [...facts.members, { ...bad, live: { state: 'stale', since, value: { state: { role: 'error', label: 'ImagePullBackOff' }, pod: { ready: false, node: 'worker-1' } } } as Member['live'] }] };
    expect(overview(old)).toContain('Was ImagePullBackOff');
    expect(topology(old, 'placement')).toContain('Was ImagePullBackOff');
    const refused = { ...facts, pods: denied('list pods in shop') };
    expect(overview(refused)).toMatch(/Pods.{0,40}UnknownCopy request/);
    expect(heard()).toContain('Needs list pods in shop');
    expect(topology(refused, 'placement')).toContain('Needs list pods in shop');
  });

  it('names the storage that Helm used', () => {
    expect(factsFrom({ ...storefront, storage: 'configmap' }).record.storage).toBe('ConfigMaps');
    expect(factsFrom(storefront).record.storage).toBe('Secrets');
  });
  it('says that another release has the same name in the other storage', () => {
    const page = overview(factsFrom({ ...storefront, also: { storage: 'configmap', revision: 2, status: 'failed' } } as never));
    expect(page).toContain('Also in ConfigMapsr2 Failed');
    expect(overview(factsFrom(storefront))).not.toContain('Also in');
  });

  it('names a problem in the topology that the banner names, and what gave no answer', () => {
    const facts = (answer: { readonly detail: Record<string, unknown>; readonly live: unknown }) => factsOf(rowOf(answer.detail, { key: 'a' })!, answer.detail, { connection, now, reading: { state: 'live', at: now }, live: known(answer.live) });
    expect(topology(facts(checkoutAnswer), 'ownership')).toContain('Problems 1');
    const page = topology(facts(mixedAnswer), 'ownership');
    for (const word of ['Missing', 'No access', 'Kind not served', 'No answer', 'Other release']) expect(page).toContain(word);
  });

  it('keeps a value that is masked out of a difference with the cluster', () => {
    const facts = factsFrom(storefront);
    const page = overview({ ...facts, drift: [{ object: facts.members[0]!.id, path: 'spec.replicas', stored: { masked: true }, live: text('5') }] });
    expect(page).toMatch(/replicas changed/);
  });

  it('gives the focus to the tab that a control in the page opened', () => {
    const facts = factsFrom(storefront);
    const frame = (tab: 'overview' | 'resources') => <ReleaseFrame facts={facts} act={way} params={{}} tab={tab}>{tab === 'overview' ? <button>All</button> : null}</ReleaseFrame>;
    show(frame('overview'));
    act(() => { [...document.querySelectorAll('button')].find(item => item.textContent === 'All')!.focus(); });
    show(frame('resources'));
    expect(document.activeElement?.textContent).toBe('Resources');
  });

  it('says of a record that was not read that it was not read', () => {
    const bare = { metadata: failed.metadata, revision: 2, status: 'deployed', payload: 'pending', history: [{ revision: 2, status: 'deployed', payload: 'pending' }, { revision: 1, status: 'superseded', payload: 'failed', problem: 'It took too long.' }] };
    expect(overview(factsFrom(bare))).toMatch(/Resources.{0,40}Unknown/);
    expect(heard()).toContain('The record is not read yet');
    const page = show(<History facts={factsFrom(bare)} act={way} params={{}} />);
    expect(heard()).toContain('It took too long');
    expect(page).not.toContain('No changes');
  });

  it.each([
    [denied('list secrets in shop'), 'No access to checkout', 'Needs list secrets in shop'],
    [unknown('The answer was not complete'), 'checkout could not be read', 'The answer was not complete'],
    [absent, 'Release checkout not found', 'In shop'],
  ] as const)('explains why there is no release: %o', (state, title, hint) => {
    const page = show(<MissingRelease release={{ namespace: 'shop', name: 'checkout' }} state={state} openReleases={() => undefined} />);
    expect(page).toContain(title);
    expect(page).toContain(hint);
  });
});

// ---- The pages, on what the host answers ----

const stored = (namespace: string, name: string, fields: Record<string, unknown> = {}): HostRecord => ({
  key: `${namespace}/${name}`, addressKey: `${namespace}/${name}`, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: 'fixture', type: 'helm:releases', id: name, scope: [{ dimension: 'namespace', value: namespace }] } },
    coverage: { kind: 'complete', paths: [] }, representation: { id: 'helm.release', revision: '1' }, ...tellBody(jsonToValue({ ...storefront, metadata: { name, namespace }, ...fields } as never)) },
});
const opened: { page: string; params?: Record<string, string> }[] = [];
let address: Record<string, string> = {};
function pageOf(page: typeof releases, params: Record<string, string>) {
  const { Body } = page, { read, ...rest } = params;
  const context = { plugin: 'kubernetes', route: { connection: 'work', params: rest }, ...(read ? { scope: [{ dimension: 'namespace', match: 'oneOf', values: read.split(',') }] } : {}), setParams: (next: Record<string, string>) => { address = next; }, openPage: (to: { page: string }) => { opened.push(to); } } as unknown as CustomPageContextV1;
  return show(<Body context={context} />);
}
const isRead = (binding: unknown) => (binding as { source: string }).source === 'read';
type Recorded = { readonly detail: { readonly metadata: { readonly namespace: string; readonly name: string } }; readonly live: unknown; readonly compare: readonly unknown[]; readonly manifests: readonly unknown[] };
/** A host with one release in it, which answers each question as the backend did. */
const answering = ({ detail, live, compare, manifests }: Recorded) => (binding: unknown): Answer => {
  if (!isRead(binding)) return { state: { phase: 'ready' }, data: [stored(detail.metadata.namespace, detail.metadata.name, (binding as ReleaseBinding).representation === 'helm.release.live' ? live as Record<string, unknown> : detail)] };
  const { action, params } = binding as ReadBinding;
  const input = valueToJSON(params!) as Record<string, unknown>;
  const found = action === 'helm.release.compare' ? compare.find(item => { const { from, to } = item as { from: { revision: number }; to: { revision: number } }; return from.revision === input.from && to.revision === input.to; })
    : manifests.find(item => { const text = item as Record<string, unknown>; return text.revision === input.revision && text.kind === input.kind && text.name === input.name; });
  return found ? { state: { phase: 'ready' }, data: jsonToValue(found as never) as never } : { state: { phase: 'not-found' } };
};
const namespacesIn = (binding: unknown) => { const [scope] = (binding as ReleaseBinding).scope; return scope.match === 'oneOf' ? scope.values : 'any'; };
const answers = (by: (namespaces: readonly string[] | 'any') => Answer) => { host.answer = binding => isRead(binding) ? { state: { phase: 'loading' } } : by(namespacesIn(binding)); };

describe('the list', () => {
  const rows = [stored('shop', 'storefront'), stored('shop', 'checkout', failed)];

  it('reads one namespace where all are refused, says so, and goes on to the namespaces that a person chose in the lane', () => {
    answers(asked => asked === 'any' ? { state: { phase: 'denied' } } : { state: { phase: 'ready' }, data: asked[0] === 'shop' ? rows : [] });
    const page = pageOf(releases, {});
    expect(page).toContain('storefront');
    expect(page).toContain('shop only');
    host.asked = [];
    // The binding that stood in for all of them ends here.
    expect(pageOf(releases, { read: 'payments' })).toContain('No releases in payments');
    expect(host.asked.map(namespacesIn)).toContainEqual(['payments']);
    expect(host.asked.map(namespacesIn)).not.toContain('any');
  });

  it('says of nothing found where it looked, however it came to look there', () => {
    const only = (...allowed: string[]) => { answers(asked => asked === 'any' || asked.some(name => !allowed.includes(name)) ? { state: { phase: 'denied' } } : { state: { phase: 'ready' }, data: [] }); };
    const look = (params: Params) => { const page = pageOf(releases, params); expect(page).not.toContain('No Helm releases'); return page; };
    // `shop` is the namespace of the context. Nobody chose it, and the rest is refused.
    only('shop');
    const page = look({});
    expect(page).toContain('No releases in shop');
    expect(page).toContain('shop only');
    expect(page).toContain('Partial coverage');
    expect(page).toContain('Not known');
    only('payments');
    expect(look({ read: 'payments' })).toContain('No releases in payments');
    only('shop', 'payments');
    expect(look({ read: 'shop,payments' })).toContain('No releases in 2 namespaces');
    // A new login brings the page back to the same question.
    host.connection = 'connecting';
    look({});
    host.connection = 'connected';
    only('shop');
    expect(look({})).toContain('No releases in shop');
    // The right to all of them came back, and the cluster answered anew.
    answers(() => ({ state: { phase: 'ready' }, data: [], generation: 2 }));
    expect(pageOf(releases, {})).toContain('No Helm releases');
  });

  it('does not say of a cluster that went quiet that it has no release', () => {
    answers(() => ({ state: { phase: 'ready', coverage: 'unknown' }, data: [] }));
    for (const params of [{}, { read: 'shop' }]) {
      const page = pageOf(releases, params);
      expect(page).not.toContain('No Helm releases');
      expect(page).not.toContain('No releases');
      expect(page).toContain('Not known');
    }
  });

  it('offers to read an incomplete answer again, also where it is followed', () => {
    answers(() => ({ state: { phase: 'ready', coverage: 'partial' }, data: [] }));
    expect(pageOf(releases, { read: 'shop' })).toContain('Incomplete answer');
    press('Retry');
    expect(host.refreshed.map(namespacesIn)).toEqual([['shop']]);
  });

  it.each(['error', 'disconnected'])('starts a connection that is not there at Retry (%s)', connection => {
    answers(() => ({ state: { phase: 'idle' } }));
    host.connection = 'connecting';
    pageOf(releases, {});
    host.connection = connection;
    pageOf(releases, {});
    const before = host.started;
    press('Retry');
    expect(host.started).toBe(before + 1);
  });

  it('says in which storages the releases of the list are, and why there is none when Helm keeps them in a database', () => {
    const [first] = rows, inConfigMap = stored('shop', 'metrics', { storage: 'configmap' });
    answers(() => ({ state: { phase: 'ready' }, data: [first!] }));
    expect(pageOf(releases, {})).not.toContain('ConfigMaps');
    answers(() => ({ state: { phase: 'ready' }, data: [first!, inConfigMap] }));
    expect(pageOf(releases, {})).toContain('Secrets and ConfigMaps');
    answers(() => ({ state: { phase: 'failed', error: { code: 'UNSUPPORTED', class: 'unsupported' as never, message: 'Source session failed.' } }, data: [] }));
    const page = pageOf(releases, {});
    expect(page).toContain('Not supported: HELM_DRIVER=sql');
    expect(page).not.toContain('No Helm releases');
  });

  it('keeps the link of a count, and the focus on it, when the count changes', () => {
    const stuck = (...names: readonly string[]) => { answers(() => ({ state: { phase: 'ready' }, data: names.map(name => stored('shop', name, { status: 'pending-upgrade', updated: '2026-12-20T10:00:00Z' })) })); };
    stuck('up', 'back');
    pageOf(releases, {});
    const link = (text: string) => [...document.querySelectorAll('header a')].find(item => item.textContent === text) as HTMLAnchorElement;
    const first = link('2 stuck');
    first.focus();
    stuck('up');
    pageOf(releases, {});
    expect(link('1 stuck')).toBe(first);
    expect(document.activeElement).toBe(first);
  });

  it('still says what did not answer while the page is out of date', async () => {
    // One namespace can be read, and then the read of it fails: the rows stay, and are old.
    let failing = false;
    const oneNamespace = () => answers(asked => asked === 'any' ? { state: { phase: 'denied' } }
      : failing ? { state: { phase: 'failed', error: { code: 'UNAVAILABLE', class: 'transient' as never, message: 'gone' } }, data: rows } : { state: { phase: 'ready' }, data: rows });
    oneNamespace();
    pageOf(releases, {});
    failing = true;
    oneNamespace();
    pageOf(releases, {});
    press('Partial coverage');
    expect(said()).toContain('Needs list secrets');
  });

  it('names what did not answer, and the right that is missing', async () => {
    answers(() => ({ state: { phase: 'ready', coverage: 'partial' }, data: rows }));
    const page = pageOf(releases, { read: 'shop,payments' });
    expect(page).toContain('Incomplete');
    press('Partial coverage');
    expect(said()).not.toContain('Needs list');
    host.gaps = [{ namespace: 'shop', resource: 'configmaps', refused: true }, { namespace: 'payments', resource: 'configmaps', refused: true }, { namespace: 'payments', resource: 'secrets', refused: false }];
    leave();
    box = document.body.appendChild(document.createElement('div')); root = createRoot(box);
    pageOf(releases, { read: 'shop,payments' });
    press('Partial coverage');
    await vi.waitFor(() => { act(() => undefined); expect(said()).toContain('Needs list configmaps in shop, payments'); });
    expect(said()).toContain('Not answeredSecrets in payments');
    expect(said()).not.toContain('list secrets');
    answers(() => ({ state: { phase: 'ready', coverage: 'partial' }, data: [] }));
    pageOf(releases, { read: 'shop,payments' });
    expect(said()).toContain('Incomplete answer');
    expect(said()).not.toContain('No Helm releases');
  });

  it('counts what failed and what was not read, and says once that nobody looked at the workloads', () => {
    answers(() => ({ state: { phase: 'ready' }, data: [...rows, stored('shop', 'later', { payload: 'pending' })] }));
    const page = pageOf(releases, {});
    expect(page).toContain('1 failed');
    expect(times(page, '3 releases')).toBe(1);
    expect(page).toContain('1 loading');
    expect(times(page, 'Health unknown')).toBe(1);
    expect(page).toContain('Live');
    // Nobody has to ask a list that is live.
    expect(document.querySelector('[aria-label="Refresh releases"]')).toBeNull();
  });

  it('has a health that was refused asked for again at an opening and at a press, by one release alone', async () => {
    const reads = (asked: readonly unknown[]) => asked.filter(item => (item as ReleaseBinding).updates === 'none').map(item => (item as ReleaseBinding).scope.map(scope => scope.match === 'oneOf' ? scope.values : 'any'));
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    pageOf(releases, {});
    expect(reads(host.asked)).toEqual([]);
    expect(document.querySelector('[aria-label="Refresh releases"]')).toBeNull();
    const refused = ['storefront', 'checkout'].map(name => stored('shop', name, { health: { state: 'denied', needs: 'list deployments.apps', unobserved: [] } }));
    answers(() => ({ state: { phase: 'ready' }, data: refused }));
    pageOf(releases, { read: 'shop' });
    expect(new Set(reads(host.asked).map(item => JSON.stringify(item))).size).toBe(1);
    expect(reads(host.asked)[0]).toEqual([['shop'], [expect.stringMatching(/storefront|checkout/)]]);
    // Its Pods alone can be refused. The row has a health then.
    show(<i />);
    host.asked = [];
    answers(() => ({ state: { phase: 'ready' }, data: [stored('shop', 'storefront', { health: { state: 'known', value: { word: 'degraded' }, refused: true } })] }));
    pageOf(releases, { read: 'shop' });
    expect(reads(host.asked)[0]).toEqual([['shop'], ['storefront']]);
    host.refreshed = [];
    await act(async () => { document.querySelector<HTMLElement>('[aria-label="Refresh releases"]')!.click(); });
    expect(reads(host.refreshed)).toHaveLength(1);
    expect(host.refreshed).toHaveLength(1);
  });

  it('keeps the rows of a read that failed and says that they are old', () => {
    answers(() => ({ state: { phase: 'failed' }, data: rows }));
    const page = pageOf(releases, {});
    expect(page).toContain('Stale ·');
    expect(page).toContain('storefront');
    expect(page).toContain('Retry');
    expect(page).not.toContain('Live');
  });

  it('reads a source again by itself after it failed, with growing pauses, and not one that can only fail again', async () => {
    vi.useFakeTimers();
    // The page draws after each step, and a pause starts then.
    const wait = async (ms: number, step = 1000) => {
      for (let left = ms; left > 0; left -= step) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, step)); });
      return host.refreshed.length;
    };
    const long = (ms: number) => wait(ms, 10_000);
    answers(() => ({ state: { phase: 'failed', error: { code: 'INTERNAL', class: 'internal' as never, message: 'x' } }, data: rows }));
    pageOf(releases, {});
    expect(await wait(1900)).toBe(0);
    expect(await wait(200)).toBe(1);
    expect(await wait(3800)).toBe(1);
    expect(await wait(300)).toBe(2);
    // It never gives up, and asks once a minute then.
    const asked = await long(150_000);
    const more = await long(240_000) - asked;
    expect(more).toBeGreaterThanOrEqual(3);
    expect(more).toBeLessThanOrEqual(4);
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    pageOf(releases, {});
    const healthy = host.refreshed.length;
    expect(await long(150_000)).toBe(healthy);
    answers(() => ({ state: { phase: 'failed', error: { code: 'UNSUPPORTED', class: 'unsupported' as never, message: 'x' } }, data: rows }));
    pageOf(releases, {});
    expect(await long(150_000)).toBe(healthy);
  });

  it('keeps the last rows of a connection that went away, says so, and forgets them with the login', () => {
    const page = (phase: string, answer: Answer) => { host.connection = phase; answers(() => answer); return pageOf(releases, {}); };
    expect(page('connected', { state: { phase: 'ready' }, data: rows })).toContain('Live');
    // The host closes the views of such a connection, and they hold nothing then.
    for (const phase of ['error', 'disconnected']) {
      const text = page(phase, { state: { phase: 'idle' }, data: [] });
      expect(text).toContain(phase === 'error' ? 'Connection unavailable' : 'Disconnected');
      expect(text).toContain('Stale ·');
      expect(text).toContain('storefront');
      expect(text).not.toContain('Live');
    }
    expect(page('connected', { state: { phase: 'loading' }, data: [] })).toMatch(/Stale ·.*storefront/);
    expect(page('connected', { state: { phase: 'ready' }, data: rows, generation: 2 })).toContain('Live');
    expect(page('unauthorized', { state: { phase: 'idle' }, data: [], generation: 2 })).not.toContain('storefront');
    expect(page('connected', { state: { phase: 'loading' }, data: [], generation: 2 })).not.toContain('storefront');
  });

  it('keeps the rows of a cluster that went quiet, says since when, and is live again by itself', () => {
    answers(() => ({ state: { phase: 'ready', coverage: 'unknown' }, data: rows }));
    const page = pageOf(releases, {});
    expect(page).toContain('Stale ·');
    expect(page).toContain('storefront');
    expect(page).not.toMatch(/Live|Partial coverage/);
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    expect(pageOf(releases, {})).toContain('Live');
    expect(said()).not.toContain('Stale');
  });

  it('reads the same rows once where only following them is refused, and names what is missing for that', () => {
    host.answer = binding => (binding as ReleaseBinding).updates === 'none' ? { state: { phase: 'ready', freshness: 'stale' }, data: rows } : { state: { phase: 'denied' } };
    const page = pageOf(releases, {});
    expect(page).toContain('Live needs watch secrets in every namespace');
    expect(page).toContain(clock('2026-12-23T19:10:00Z'));
    expect(document.querySelector('[aria-label="Refresh releases"]')).not.toBeNull();
    expect(host.asked.map(namespacesIn)).not.toContainEqual(['shop']);
  });

  it('calls a namespace that was refused refused, names the permission and offers to ask for it', () => {
    answers(() => ({ state: { phase: 'denied' } }));
    const page = pageOf(releases, { read: 'payments' });
    expect(page).toContain('No accessNeeds list secrets in paymentsCopy request');
    expect(page).not.toContain('No Helm releases');
  });

  it('says in the coverage when the list was read, not what the clock says', () => {
    answers(() => ({ state: { phase: 'ready', coverage: 'partial', freshness: 'stale' }, data: rows }));
    pageOf(releases, { read: 'shop,payments' });
    press('Partial coverage');
    expect(said()).toContain(clock('2026-12-23T19:10:00Z', true));
  });

  it('is known up to the moment that it was no longer followed, and not only up to the read that began it', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-23T19:27:00Z'), toFake: ['Date'] });
    try {
      answers(() => ({ state: { phase: 'ready', freshness: 'live' }, data: rows }));
      pageOf(releases, {});
      expect(said()).toContain('Live');
      answers(() => ({ state: { phase: 'ready', freshness: 'stale' }, data: rows }));
      pageOf(releases, {});
      expect(said()).toContain(clock('2026-12-23T19:27:00Z'));
    } finally { vi.useRealTimers(); }
  });

  // What the host says of an answer 401, before and after it ended the connection.
  const expired: readonly [string, string, Answer][] = [
    ['while the connection still stands', 'connected', { state: { phase: 'denied', error: { code: 'UNAUTHORIZED', class: 'denied', message: 'x' } }, data: rows }],
    ['after the connection ended', 'unauthorized', { state: { phase: 'idle' }, data: [] }],
  ];
  it.each(expired)('says that the login expired and leads to a new one, %s', (_, phase, answer) => {
    host.connection = phase;
    host.answer = () => answer;
    const page = pageOf(releases, { read: 'shop' });
    expect(page).toContain('Login expiredSign in');
    expect(page).not.toMatch(/No access|Needs list|\d+ releases?|storefront/);
    press('Sign in');
    expect(host.started).toBe(1);
  });
  it.each(expired)('says it on the page of a release too, %s', (_, phase, answer) => {
    host.connection = phase;
    host.answer = () => answer;
    const page = pageOf(release, { namespace: 'shop', name: 'storefront' });
    expect(page).toContain('Login expired');
    expect(page).not.toMatch(/No access|Needs|not found/);
    press('Sign in');
    expect(host.started).toBe(1);
    // A login that is gone is gone for a narrower read too.
    expect(host.asked.filter(item => (item as ReleaseBinding).updates === 'none')).toEqual([]);
  });

  // The host begins a login that was refused again for a press alone, and has a word of its own for one.
  it('tells the host that a person pressed, and that nobody did where the page starts a stopped connection by itself', () => {
    host.marks = true;
    host.connection = 'unauthorized';
    host.answer = () => ({ state: { phase: 'idle' }, data: [] });
    for (const page of [() => pageOf(releases, { read: 'shop' }), () => pageOf(release, { namespace: 'shop', name: 'storefront' })]) {
      page();
      press('Sign in');
    }
    expect(host).toMatchObject({ pressed: 2, started: 0 });
    host.connection = 'disconnected';
    pageOf(releases, { read: 'payments' });
    expect(host.pressed).toBe(2);
  });

  it('says why a connection did not start again', () => {
    host.connection = 'error';
    host.why = 'The kubeconfig has another login now. Disconnect, then connect.';
    host.answer = () => ({ state: { phase: 'idle' }, data: [] });
    expect(pageOf(releases, {})).toContain('The kubeconfig has another login now. Disconnect, then connect');
    expect(pageOf(release, { namespace: 'shop', name: 'storefront' })).toContain('The kubeconfig has another login now. Disconnect, then connect');
  });

  it('cuts the long name of a cluster in its middle, because the end tells it from its sibling', () => {
    show(<ClusterName identity={undefined}>payments-production-blue</ClusterName>);
    expect(document.querySelector('[data-ov-full="payments-production-blue"]')).not.toBeNull();
    show(<ClusterName identity={undefined} whole>payments-production-green</ClusterName>);
    expect(document.querySelector('[data-ov-full="payments-production-green"], [data-ov-clip]:not([data-ov-full])')).toBeNull();
    expect(document.body.textContent).toContain('payments-production-green');
  });

  it('opens the history from the menu of a row, and shows no chart of a record that was not read', () => {
    answers(() => ({ state: { phase: 'ready' }, data: [stored('shop', 'later', { payload: 'pending' })] }));
    pageOf(releases, {});
    opened.length = 0;
    press('Actions for shop/later');
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('View history'))!.click(); });
    expect(opened).toEqual([{ page: 'helm-release', params: { namespace: 'shop', name: 'later', tab: 'history' } }]);
    press('Actions for shop/later');
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Preview'))!.click(); });
    const preview = document.querySelector('[aria-label="Release preview"]')!.textContent!;
    const cluster = document.querySelector('[aria-label="Release preview"] [data-ov-part="row"]')!;
    expect(cluster.textContent).toBe('Clusterwork');
    expect(cluster.querySelector('[data-ov-part="avatar"]')).not.toBeNull();
    expect(cluster.nextElementSibling?.textContent).toContain('Helm status');
    expect(preview).toContain('UnknownThe record is not read yet');
    expect(preview).not.toMatch(/web|1\.0\.0|Updated/);
  });

  it('moves no row under the pointer, and puts the order right when it leaves', () => {
    const names = () => [...document.querySelectorAll('tbody tr[data-ov-index]')].map(row => row.querySelector('a')?.textContent);
    const over = (type: string, target: Element, relatedTarget: Element | null = null) => { act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget })); }); };
    const [front, back, third] = ['front', 'back', 'third'].map((name, index) => (more: Record<string, unknown> = {}) => stored('shop', name, { status: 'deployed', updated: `2026-12-2${3 - index}T00:00:00Z`, ...more })) as [(more?: Record<string, unknown>) => HostRecord, (more?: Record<string, unknown>) => HostRecord, (more?: Record<string, unknown>) => HostRecord];
    for (const params of [{}, { sort: 'updated:descending' }]) {
      answers(() => ({ state: { phase: 'ready' }, data: [front(), back(), third()] }));
      pageOf(releases, params);
      expect(names()).toEqual(['front', 'back', 'third']);
      over('pointerover', document.querySelector('tbody td')!);
      // The last one fails and is the newest, the first one is uninstalled, and a new one comes.
      answers(() => ({ state: { phase: 'ready' }, data: [back(), third({ status: 'failed', updated: '2026-12-25T00:00:00Z' }), stored('shop', 'new', { status: 'failed', updated: '2026-12-26T00:00:00Z' })] }));
      const page = pageOf(releases, params);
      expect(names()).toEqual(['front', 'back', 'third', 'new']);
      expect(page).toContain('Removed');
      expect(page).toContain('2 failed');
      expect(times(page, '3 releases')).toBe(1);
      expect(page).toContain('1 new');
      over('pointerout', document.querySelector('tbody td')!, document.body);
      expect(names()).toEqual(['new', 'third', 'back']);
    }
  });

  it.each([
    ['a cluster that stopped answering', { phase: 'unavailable', error: { code: 'UNAVAILABLE', class: 'offline' } }, 'Cluster not responding'],
    ['a read that ran out of time', { phase: 'unavailable', error: { code: 'TIMEOUT', class: 'offline' } }, 'Cluster not responding'],
    ['a certificate that is not trusted', { phase: 'unavailable', error: { code: 'CERTIFICATE_ERROR', class: 'offline' } }, 'The server certificate could not be verified. Check the certificate and connection settings'],
    ['a plugin that does not run', { phase: 'unavailable', error: { code: 'OWNER_UNAVAILABLE', class: 'offline' } }, 'Plugin not running'],
    ['a failure with no reason', { phase: 'failed', error: { code: 'INTERNAL', class: 'internal' } }, 'The releases could not be read'],
  ])('says what failed of %s, and keeps the rows', (_, state, words) => {
    expect(snapshotOf(state as DataState, undefined, 'list secrets').state).toEqual({ kind: 'failed', message: words });
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    pageOf(releases, { read: 'shop' });
    answers(() => ({ state: state as Answer['state'], data: undefined }));
    expect(pageOf(releases, { read: 'shop' })).toContain('storefront');
  });

  it('withdraws every row of a denial, also under the pointer', () => {
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    pageOf(releases, { read: 'shop' });
    act(() => { document.querySelector('tbody td')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); });
    answers(() => ({ state: { phase: 'denied' }, data: rows }));
    expect(pageOf(releases, { read: 'shop' })).not.toContain('storefront');
  });

  it('forgets the rows of a denial, also while the host reads again', () => {
    answers(() => ({ state: { phase: 'ready' }, data: rows }));
    expect(pageOf(releases, { read: 'shop' })).toContain('storefront');
    answers(() => ({ state: { phase: 'denied' }, data: rows }));
    expect(pageOf(releases, { read: 'shop' })).toContain('No access');
    answers(() => ({ state: { phase: 'loading' }, data: rows }));
    expect(pageOf(releases, { read: 'shop' })).not.toContain('storefront');
    answers(() => ({ state: { phase: 'ready' }, data: rows, generation: 2 }));
    expect(pageOf(releases, { read: 'shop' })).toContain('storefront');
  });
});

describe('the page of a release', () => {
  const at = { namespace: 'shop', name: 'storefront' };
  it.each<[string, Answer, string]>([
    ['is refused', { state: { phase: 'denied' } }, 'No access to storefrontNeeds list secrets in shop'],
    ['came with gaps', { state: { phase: 'ready', coverage: 'partial' }, data: [] }, 'The answer was not complete'],
    ['is not there', { state: { phase: 'ready' }, data: [] }, 'Release storefront not found'],
    ['failed', { state: { phase: 'failed' } }, 'storefront could not be read'],
  ])('says what happened when the read %s', (_, answer, words) => {
    answers(() => answer);
    const page = pageOf(release, at);
    expect(page).toContain(words);
    if (!words.endsWith('not found')) expect(page).not.toContain('not found');
  });

  it('goes back to the list as it was left, and holds nothing of the list in its own address', () => {
    answers(() => ({ state: { phase: 'ready' }, data: [stored('shop', 'storefront')] }));
    pageOf(releases, { read: 'shop', q: 'front' });
    expect(document.querySelector('tbody a')!.getAttribute('href')).toBe(`#${JSON.stringify({ page: 'helm-release', params: { namespace: 'shop', name: 'storefront' } })}`);
    opened.length = 0;
    act(() => { document.querySelector<HTMLElement>('tbody td:nth-child(2)')!.click(); });
    // One release is one tab, so its address is the same from everywhere.
    expect(opened).toEqual([{ page: 'helm-release', params: { namespace: 'shop', name: 'storefront' } }]);
    pageOf(release, at);
    opened.length = 0;
    press('Helm releases');
    expect(opened).toEqual([{ page: 'helm-releases', params: { q: 'front' } }]);
  });

  it('names its tab by the release, and starts anew for another one', () => {
    expect(release).toMatchObject({ definition: { identity: { name: 'name', facets: ['namespace'] }, list: { page: 'helm-releases' } } });
    host.answer = binding => ({ state: { phase: 'ready' }, data: [stored('shop', (binding as ReleaseBinding).scope[1].match === 'oneOf' ? (binding as { scope: readonly { values: readonly string[] }[] }).scope[1]!.values[0]! : '')] });
    pageOf(release, { ...at, tab: 'topology' });
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="treegrid"] tbody tr')].find(item => item.textContent?.includes('Service'))!.focus(); });
    pageOf(release, address);
    const selected = () => document.querySelector('[aria-label="Selected resource"]')!.textContent;
    expect(selected()).toContain('Service');
    pageOf(release, { ...at, name: 'other', tab: 'topology' });
    expect(selected()).toContain('Deployment');
  });

  it('keeps the question of the map while a person goes through the tabs', () => {
    host.answer = answering(checkoutAnswer);
    pageOf(release, { namespace: 'shop', name: 'checkout', tab: 'topology', lens: 'path' });
    const go = (name: string) => { act(() => { [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent === name)!.click(); }); return address; };
    expect(go('Resources')).toMatchObject({ tab: 'resources', lens: 'path' });
    pageOf(release, address);
    expect(go('Topology')).toMatchObject({ tab: 'topology', lens: 'path' });
  });

  it('keeps the object that a person looks at when the cluster takes it away, until they look at another', () => {
    const { detail, live } = checkoutAnswer, objects = live.objects as { id: string; kind: string; name: string }[], web = objects.find(({ kind }) => kind === 'Deployment')!;
    const told = (change: Record<string, unknown>) => { host.answer = answering({ ...checkoutAnswer, live: { ...live, objects: objects.map(item => item === web ? { ...item, ...change } : item) } } as never); };
    const here = { namespace: detail.metadata.namespace, name: detail.metadata.name, tab: 'topology', on: web.id };
    const panel = () => { pageOf(release, here); return document.querySelector('[aria-label="Selected resource"]')!.textContent; };
    told({});
    expect(panel()).toMatch(new RegExp(`^${web.name}(?!Deleted)`));
    told({ state: 'absent' });
    expect(panel()).toMatch(new RegExp(`^${web.name}Deleted`));
    told({ uid: 'another' });
    expect(panel()).toMatch(new RegExp(`^${web.name}Deleted`));
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="treegrid"] tbody tr')].find(item => item.textContent?.startsWith(`Deployment${web.name}`))!.focus(); });
    expect(panel()).not.toContain('Deleted');
  });

  it('asks for a name when its address holds none', () => {
    answers(() => ({ state: { phase: 'idle' } }));
    expect(pageOf(release, {})).toContain('Choose a release');
  });

  it('shows the live state of the objects beside the record, and asks nobody to refresh what is followed', () => {
    host.answer = answering(brokenAnswer);
    const page = pageOf(release, { namespace: 'shop', name: 'pull-broken' });
    expect(page).toContain('Degraded 0/1');
    expect(page).toContain('Deployment pull-broken: ProgressDeadlineExceeded');
    expect(page).toContain('has timed out progressing.');
    // The host follows the objects too, so nothing is said to be older than the rest.
    expect(page).toContain('Live');
    expect(page).toMatch(/Pods.{0,40}Unknown/);
    expect(document.querySelector('[aria-label="Refresh release"]')).toBeNull();
  });

  it('does not call an answer about a missing right live, has it asked for again at an opening, and asks for it at a press', async () => {
    const { live } = brokenAnswer, objects = live.objects as Record<string, unknown>[], old = '2026-12-23T19:00:00Z';
    const refusedAs = (state: string) => { host.answer = answering({ ...brokenAnswer, live: { ...live, objects: [...objects.filter(({ kind }) => kind !== 'Service'), { apiVersion: 'v1', kind: 'Service', name: 'pull-broken', namespace: 'shop', id: '/Service//pull-broken', state, needs: 'get services/pull-broken in shop', reason: 'The cluster did not accept the login.', at: old }] } } as never); };
    const of = { namespace: 'shop', name: 'pull-broken' }, once = (asked: readonly unknown[]) => [...new Set(asked.filter(item => (item as ReleaseBinding).updates === 'none').map(item => (item as ReleaseBinding).representation))];
    refusedAs('denied');
    const page = pageOf(release, of);
    expect(page).not.toContain('Live');
    expect(page).toContain(clock(old));
    // What is followed beside it is still of now.
    expect(page).toContain('Degraded 0/1');
    expect(page).not.toContain('Was Degraded');
    // The record is what a page reads that opens. The live state is what a person asks for.
    expect(once(host.asked)).toEqual(['helm.release.detail']);
    const refresh = async () => { host.asked = []; host.refreshed = []; await act(async () => { document.querySelector<HTMLElement>('[aria-label="Refresh release"]')!.click(); }); };
    await refresh();
    expect(once(host.asked)).toContain('helm.release.live');
    await refresh();
    expect(once(host.refreshed)).toEqual(['helm.release.live']);
    // A right can be missing for the Pods of a workload alone. Every object is followed then, and still nobody tells when the right comes back.
    show(<i />);
    host.asked = [];
    host.answer = answering({ ...brokenAnswer, live: { ...live, refusedAt: old } } as never);
    const pods = pageOf(release, of);
    expect(once(host.asked)).toEqual(['helm.release.detail']);
    // What the page shows is of now. The part that is refused says so itself, and a moment alone in the header would tell nobody what is missing.
    expect(pods).toContain('Live');
    expect(pods).not.toContain(clock(old));
    await refresh();
    expect(once(host.asked)).toContain('helm.release.live');
    // A role that reads all of the release often lacks these two, and nothing else on the page is Unknown then.
    const lacks = (kind: string) => ({ state: 'denied', needs: `list and watch ${kind} in shop` });
    host.answer = answering({ ...brokenAnswer, live: { ...live, refusedAt: old, budgets: lacks('poddisruptionbudgets.policy'), autoscalers: lacks('horizontalpodautoscalers.autoscaling') } } as never);
    show(<i />);
    const map = pageOf(release, { ...of, tab: 'topology', lens: 'path' });
    expect(map).toContain('Disruption budgetsNeeds list and watch poddisruptionbudgets.policy in shop');
    expect(map).toContain('AutoscalersNeeds list and watch horizontalpodautoscalers.autoscaling in shop');
    // A question with a login that was refused can start a program, so no opening asks it.
    refusedAs('unauthenticated');
    host.asked = [];
    expect(pageOf(release, { ...of, tab: 'resources' })).toContain('Login not accepted');
    act(() => { root.unmount(); });
    root = createRoot(box);
    host.asked = [];
    pageOf(release, of);
    expect(once(host.asked)).toEqual([]);
    expect(document.querySelector('[aria-label="Refresh release"]')).not.toBeNull();
  });

  it('asks for the objects as it may ask for the record, and only for a release that is there', () => {
    host.answer = binding => (binding as ReleaseBinding).updates === 'none' ? answering(brokenAnswer)(binding) : { state: { phase: 'denied' } };
    expect(pageOf(release, { namespace: 'shop', name: 'pull-broken' })).toMatch(/web 1\.0\.0[^L]*\d\d:\d\d/);
    const live = host.asked.filter(item => (item as ReleaseBinding).representation === 'helm.release.live') as readonly ReleaseBinding[];
    expect(new Set(live.map(({ updates }) => updates))).toEqual(new Set(['none']));
    host.asked = [];
    answers(() => ({ state: { phase: 'ready' }, data: [] }));
    pageOf(release, { namespace: 'shop', name: 'nothing' });
    // The runs are what the plugin holds in memory, for every release at once.
    expect(new Set(host.asked.map(item => (item as ReleaseBinding).representation))).toEqual(new Set(['helm.release.detail', 'helm.run']));
  });

  it('keeps a release on screen while its connection is away, with its state as last seen', () => {
    host.answer = answering(brokenAnswer);
    const of = { namespace: 'shop', name: 'pull-broken' };
    pageOf(release, of);
    host.connection = 'error';
    answers(() => ({ state: { phase: 'idle' }, data: [] }));
    const page = pageOf(release, of);
    expect(page).toContain('Was Degraded 0/1');
    expect(page).toContain('Stale ·');
    expect(page).not.toContain('could not be read');
  });

  it('says that a release went away under the person, and not that it never was', () => {
    host.answer = answering(brokenAnswer);
    pageOf(release, { namespace: 'shop', name: 'pull-broken' });
    answers(() => ({ state: { phase: 'ready' }, data: [] }));
    expect(pageOf(release, { namespace: 'shop', name: 'pull-broken' })).toContain('Release pull-broken not foundLast seen r1 Deployed');
  });

  it('names on the overview the places that the newest revision changed, and compares any two on the history', () => {
    host.answer = answering(checkoutAnswer);
    const of = { namespace: 'shop', name: 'checkout' };
    expect(pageOf(release, of)).toContain('spec.template.spec.containers[web].image');
    expect(host.asked.filter(isRead).map(item => (item as { action: string }).action)).toEqual(expect.arrayContaining(['helm.release.compare']));
    expect(host.asked.filter(isRead).some(item => (item as { action: string }).action !== 'helm.release.compare')).toBe(false);
    const page = pageOf(release, { ...of, tab: 'history' });
    expect(page).toContain('containers[web].imageregistry.k8s.io/pause:3.10registry.invalid/missing:1');
    expect(page).toContain('Valueimage');
    expect(heard()).toContain('Value withheld');
    expect(host.asked.filter(isRead).every(item => ['helm.release.compare', 'helm.release.outside'].includes((item as { action: string }).action))).toBe(true);
  });

  it('keeps what the history says of two neighbours while the comparison is read, and says why there is none', () => {
    const of = { namespace: 'shop', name: 'checkout', tab: 'history' };
    host.answer = binding => isRead(binding) ? { state: { phase: 'loading' } } : answering(checkoutAnswer)(binding);
    expect(pageOf(release, of)).toContain('Loading…');
    expect(heard()).toContain('Changed: 1');
    host.answer = binding => isRead(binding) ? { state: { phase: 'failed', error: { code: 'UNSUPPORTED', class: 'unsupported' as never, message: 'x' } } } : answering(checkoutAnswer)(binding);
    expect(pageOf(release, of)).toContain('Not compared The stored record cannot be read');
    expect(heard()).toContain('Changed: 1');
  });

  it('goes to the next changed object with F7, wherever the focus is, and back with Shift', () => {
    host.answer = answering(storefrontAnswer);
    const chosen: unknown[] = [];
    const open = (object: string) => {
      const { Body } = release;
      show(<Body context={{ plugin: 'kubernetes', route: { connection: 'work', params: { ...at, tab: 'history', from: 'r4', to: 'r6', sheet: 'manifest', diff: '1', object } }, setParams: (next: Record<string, string>) => { chosen.push(next.object); } } as unknown as CustomPageContextV1} />);
    };
    const key = (init: KeyboardEventInit) => { act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F7', ...init })); }); };
    open('/ConfigMap//storefront-cfg');
    expect(said()).toContain('shop / storefront · r4 → r6');
    key({});
    open('apps/Deployment//storefront');
    expect(said()).toContain('spec.replicas1 → 2');
    key({ shiftKey: true });
    expect(chosen).toEqual(['apps/Deployment//storefront', '/ConfigMap//storefront-cfg']);
  });

  it('opens the stored text of one object, and says how much of it is covered', () => {
    host.answer = answering(storefrontAnswer);
    pageOf(release, { ...at, sheet: 'manifest', object: '/ConfigMap//storefront-cfg' });
    expect(heard()).toContain('Hidden values: 1');
    expect(host.asked.filter(isRead)).toContainEqual(expect.objectContaining({ action: 'helm.release.manifest' }));
  });
});

// ---- What a review found ----

const at = { namespace: 'shop', name: 'storefront' };
const base = () => factsFrom(storefront);
const settings = (places: number): ChangeSet => ({ against: 5, fields: [], values: known({ settings: places, names: [], places: [] }), objects: known({ added: 0, removed: 0, differs: 0, unidentified: false, listed: [] }), notes: false, withheld: undefined } as unknown as ChangeSet);
const compareIn = (change: ChangeSet) => { const facts = base(); return show(<History facts={facts} act={way} params={{}} compared={known(change)} />); };
describe('a comparison', () => {
  it('says that nothing differs only of two records that were compared whole', () => {
    const same = 'No changes';
    expect(compareIn(settings(0))).toContain(same);
    for (const less of [{ values: unknown('Helm did not store them') }, { objects: unknown('The manifest was not read') }, { objects: undefined }, { withheld: 'A part is withheld.' },
      { objects: known({ added: 0, removed: 0, differs: 0, unidentified: true, listed: [] }) }] as Partial<ChangeSet>[]) expect(compareIn({ ...settings(0), ...less })).not.toContain(same);
  });
  it('says that revisions between the two are not stored', () => {
    const facts = base(), { items } = facts.revisions;
    const change = known({ ...settings(1), against: 3 }), head = { ...facts.head, change };
    const pair = { ...facts, head, revisions: { ...facts.revisions, items: [head, ...items.filter(({ number }) => number === 3)] } };
    expect(show(<History facts={pair} act={way} params={{}} compared={change} />)).toContain('2 not stored between');
  });
  it('counts the values and the places that are not listed', () => {
    expect(compareIn(settings(37))).toContain('Values+37');
    const id = base().members[0]!.id, ref = base().members[0]!.ref;
    const object = { id, ref, hook: false, change: 'differs', places: [], more: 5 } as unknown as ChangedObject;
    expect(show(<ManifestSheet asked={{ objects: [object], chosen: object, changed: object, before: 5, after: 6 }} texts={{}} act={way} />)).toContain('+5');
    const place = (path: string, masked: boolean) => ({ path, change: 'differs', from: masked ? { masked: true } : text('a'), to: masked ? { masked: true } : text('b') });
    const many = { ...object, more: 0, places: [...['a', 'b', 'c', 'd', 'e'].map(path => place(path, false)), place('secret.key', true)] } as unknown as ChangedObject;
    const page = show(<ManifestSheet asked={{ objects: [many], chosen: many, changed: many, before: 5, after: 6 }} texts={{}} act={way} />);
    // A covered place shows nothing in the text below, so it is the first that is named.
    expect(page.indexOf('secret.key')).toBeLessThan(page.indexOf('a → b'));
    expect(heard()).toContain('Changed, value withheld');
    expect(page).toContain('+2');
  });
  it('says of an object how many of its places are not listed, beside the ones that are', () => {
    const { id, ref } = base().members[0]!;
    const listed = [{ id, ref, hook: false, change: 'differs' as const, places: [{ path: 'spec.replicas', change: 'differs' as const, from: text('1'), to: text('2') }], more: 7 }];
    const page = compareIn({ ...settings(0), objects: known({ added: 0, removed: 0, differs: 1, unidentified: false, listed }) });
    expect(page).toContain('+7');
  });
  it('says what is withheld, in the history and beside the text, and that only a part is shown', () => {
    compareIn({ ...settings(0), withheld: 'A checksum tells that a Secret changed.' } as ChangeSet);
    expect(heard()).toContain('Values withheld');
    const id = base().members[0]!.id, ref = base().members[0]!.ref, object = { id, ref, hook: false };
    const page = show(<ManifestSheet asked={{ objects: [object], chosen: object, after: 6 }} texts={{ after: known({ text: 'a: 1', hidden: 0, cut: true, withheld: 'The type of this object is not known.' } as never) }} act={way} />);
    expect(heard()).toContain('Values withheld');
    expect(page).toContain('Truncated');
  });
});

describe('the text of one object', () => {
  const sheet = (params: Record<string, string>) => ({ ...at, sheet: 'manifest', ...params });
  it('says that an object does not differ, and shows no other one instead', () => {
    host.answer = answering(storefrontAnswer);
    const page = pageOf(release, sheet({ tab: 'history', from: 'r4', to: 'r6', diff: '1', object: '/Service//storefront' }));
    expect(page).toContain('No changes, r4 → r6');
  });
  it('asks for no text of a revision that does not hold the object', () => {
    const [comparison] = storefrontAnswer.compare as readonly Record<string, unknown>[], { manifest } = comparison as { manifest: { value: { objects: readonly Record<string, unknown>[] } } };
    const added = manifest.value.objects.map(object => ({ ...object, change: 'added', fields: [] }));
    const { from, to } = comparison as { from: { revision: number }; to: { revision: number } };
    host.answer = answering({ ...storefrontAnswer, compare: [{ ...comparison, manifest: { state: 'known', value: { ...manifest.value, objects: added } } }] });
    const { kind, name } = added[0] as { kind: string; name: string };
    const id = factsFrom(storefront).members.find(({ ref }) => ref.kind === kind && ref.name === name)!.id;
    pageOf(release, sheet({ tab: 'history', from: `r${from.revision}`, to: `r${to.revision}`, diff: '1', object: id }));
    const asked = host.asked.filter(isRead).filter(item => (item as ReadBinding).action === 'helm.release.manifest').map(item => (valueToJSON((item as ReadBinding).params!) as { revision: number }).revision);
    expect(new Set(asked)).toEqual(new Set([to.revision]));
    expect(said()).toContain(`Only in r${to.revision}`);
  });
  it('reads the older text of a hook under the name that it had there', () => {
    const [comparison] = storefrontAnswer.compare as readonly Record<string, unknown>[], { manifest } = comparison as { manifest: { value: object } };
    const { from, to } = comparison as { from: { revision: number }; to: { revision: number } };
    const hook = { change: 'differs', hook: true, apiVersion: 'v1', kind: 'Pod', name: 'web-test-bbbbb', was: 'web-test-aaaaa', namespace: '', fields: [], moreFields: 0 };
    host.answer = answering({ ...storefrontAnswer, compare: [{ ...comparison, manifest: { state: 'known', value: { ...manifest.value, objects: [hook] } } }] });
    pageOf(release, sheet({ tab: 'history', from: `r${from.revision}`, to: `r${to.revision}`, diff: '1' }));
    const asked = host.asked.filter(isRead).filter(item => (item as ReadBinding).action === 'helm.release.manifest').map(item => valueToJSON((item as ReadBinding).params!) as { revision: number; name: string });
    expect(new Set(asked.map(({ revision, name }) => `r${revision} ${name}`))).toEqual(new Set([`r${from.revision} web-test-aaaaa`, `r${to.revision} web-test-bbbbb`]));
  });
  it('stays the text of its revision when a newer one comes', () => {
    host.answer = answering(storefrontAnswer);
    pageOf(release, sheet({ object: '/ConfigMap//storefront-cfg', at: 'r4' }));
    const asked = host.asked.filter(isRead).filter(item => (item as ReadBinding).action === 'helm.release.manifest').map(item => (valueToJSON((item as ReadBinding).params!) as { revision: number }).revision);
    expect(new Set(asked)).toEqual(new Set([4]));
  });
});

describe('what a newer revision does to the history', () => {
  it('is offered, and does not take the place of the pair that is read', () => {
    host.answer = answering(storefrontAnswer);
    const params = { ...at, tab: 'history' };
    expect(pageOf(release, params)).not.toContain('arrived');
    const next = { ...storefront, revision: 7, history: [{ ...(storefront.history as readonly Record<string, unknown>[])[0], revision: 7 }, ...storefront.history as readonly unknown[]] };
    host.answer = answering({ ...storefrontAnswer, detail: next as never });
    expect(pageOf(release, params)).toMatch(/r7 arrivedShow r7.*r5 vs r6/);
    press('Show r7');
    expect(said()).not.toContain('r7 arrived');
  });
});

describe('the live state', () => {
  const lives = (live: Record<string, unknown>, by: Partial<Answer['state']> = {}) => (binding: unknown): Answer => {
    const told = answering({ ...brokenAnswer, live: { ...brokenAnswer.live, ...live } })(binding);
    return !isRead(binding) && (binding as ReleaseBinding).representation === 'helm.release.live' ? { ...told, state: { ...told.state, ...by } } : told;
  };
  const of = { namespace: 'shop', name: 'pull-broken' };
  it('is as last seen when nobody follows it any more, or when it is of another revision', () => {
    host.answer = lives({}, { freshness: 'stale' });
    expect(pageOf(release, of)).toContain('Was Degraded 0/1');
    host.answer = lives({ revision: 9 });
    expect(pageOf(release, of)).toContain('Was Degraded 0/1');
  });
  it('is not of now two minutes after it was read once, and can be read again there', () => {
    const live = (seconds: number) => ({ at: new Date(Date.now() - seconds * 1000).toISOString() });
    const reading = (seconds: number) => (binding: unknown): Answer => !isRead(binding) && (binding as ReleaseBinding).updates !== 'none' ? { state: { phase: 'denied' } } : lives(live(seconds), { freshness: 'unknown' as never })(binding);
    host.answer = reading(20);
    expect(pageOf(release, of)).not.toContain('Was ');
    host.answer = reading(300);
    expect(pageOf(release, of)).toContain('Was Degraded 0/1');
    host.refreshed = [];
    press('Refresh release');
    expect(host.refreshed).toContainEqual(expect.objectContaining({ representation: 'helm.release.live', updates: 'none' }));
  });
  it('names the second workload that fails, what nobody judged, and what is not in the cluster', () => {
    const facts = base(), [first, second] = facts.members;
    const bad = { ...facts, health: known({ word: 'Degraded', title: '0 of 2 replicas are ready', detail: `Also: ${second!.ref.kind} ${second!.ref.name}.`, gaps: '2 workloads unknown', failing: [first!.id, second!.id] }) } as ReleaseFacts;
    overview(bad);
    expect(heard()).toContain(`Also: ${second!.ref.kind} ${second!.ref.name}.`);
    expect(said()).toContain('2 workloads unknown');
    const calm = overview({ ...facts, health: known({ word: 'Ready', ready: 1, desired: 1, title: 'All ready', gaps: '2 workloads unknown', failing: [] }) } as ReleaseFacts);
    expect(calm).toContain('2 workloads unknown');
    const lost = facts.members.find(({ ref }) => ref.kind === 'ConfigMap')!;
    const page = overview({ ...facts, health: known({ word: 'Ready', ready: 1, desired: 1, title: 'All ready', failing: [] }), members: facts.members.map(item => item === lost ? { ...item, live: { state: 'absent', expected: true } } : item) } as ReleaseFacts);
    expect(page).toContain(`MissingConfigMap ${lost.ref.name}`);
  });
  it('says how many Pods there are when not every one is listed, and which could not be read', () => {
    const facts: ReleaseFacts = { ...base(), pods: known({ total: 2000, ready: 1990, more: 1999, gap: denied('list pods in shop') }) };
    const page = topology({ ...facts, members: [...facts.members, { ...pod, live: known({ state: { role: 'progress', label: 'Unschedulable' }, pod: { ready: false } }) }] }, 'placement');
    expect(page).toContain('2,000 Pods · 1 listed');
    expect(page).toContain('1 not scheduled');
    expect(page).toContain('Unknown');
    expect(heard()).toContain('Needs list pods in shop');
    const quiet = overview({ ...facts, members: [...facts.members, { ...pod, live: known({ state: { role: 'healthy', label: 'Ready' }, pod: { ready: true, restarts: 12 } }) }] });
    expect(quiet).toContain('Ready · 12 restarts');
    expect(overview({ ...facts, pods: known({ total: 1, ready: 1, more: 0, ended: 3 }), members: [...facts.members, pod] })).toContain('3 ended');
  });
});

describe('what a revision changed', () => {
  const changed = (...fields: readonly unknown[]) => ({
    ...failed, history: failed.history.map((item, index) => index ? item : { ...item, status: 'deployed', operation: 'upgrade', finished: true, change: { ...item.change, objects: [{ change: 'differs', hook: false, apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', namespace: '', fields }] } }),
  });
  const image = (from?: string, to?: string) => ({ path: 'spec.template.spec.containers[web].image', change: 'differs', hidden: from === undefined, from, to });
  it('is told old and new for an image and the replicas, on the overview and in the history alike', () => {
    const facts = factsFrom(changed(image('registry.example/shop/web:1.4', 'registry.example/shop/web:1.5'), { path: 'spec.replicas', change: 'differs', hidden: false, from: '3', to: '4' }));
    expect(overview(facts)).toContain('Imageweb:1.4 → 1.5');
    expect(said()).toContain('Replicas3 → 4');
    expect(show(<History facts={facts} act={way} params={{}} compared={facts.head.change} />)).toContain('image web:1.4 → 1.5 · replicas 3 → 4');
  });
  it('is only said to have changed where a value is withheld', () => {
    const facts = factsFrom(changed(image()));
    for (const view of [<Overview key="overview" facts={facts} act={way} params={{}} />, <History key="history" facts={facts} act={way} params={{}} compared={facts.head.change} />]) {
      show(view);
      expect(heard()).toContain('Changed, value withheld');
    }
  });
  it('says how many images are only counted, also when none of them is told', () => {
    for (const [fields, line] of [[[image('web:1', 'web:2')], 'image web:1 → 2 · +10'], [[], '+10']] as const) {
      const answer = changed(...fields), [head, ...older] = answer.history;
      const facts = factsFrom({ ...answer, history: [{ ...head!, change: { ...head!.change, objects: head!.change.objects!.map(object => ({ ...object, moreFields: 10 })) } }, ...older] });
      expect(overview(facts)).toContain('Images, counts+10');
      expect(show(<History facts={facts} act={way} params={{}} compared={facts.head.change} />)).toContain(line);
    }
  });
});

describe('the objects of a release', () => {
  it('have the glyph that the window has for their kind, in the list, the tree and the graph', () => {
    const facts = base();
    const drawn: ReleaseFacts = { ...facts, connection: { ...connection, objectGlyph: ({ group, kind }) => ({ type: `type:${group}/${kind}`, fallback: 'box' }) }, members: [...facts.members, pod], path: known([]) };
    const asked = new Set<string>();
    const source = { get(key: string) { asked.add(key); return undefined; }, subscribe: () => () => undefined };
    const keys = (view: ReactNode) => { asked.clear(); show(<VisualSourceProvider source={source}>{view}</VisualSourceProvider>); return [...asked]; };
    expect(keys(<Resources facts={drawn} act={way} params={{}} />)).toEqual(expect.arrayContaining(['type:/Service', 'type:apps/Deployment', 'type:/Pod']));
    expect(keys(<Topology facts={drawn} act={way} params={{ lens: 'ownership' }} opened={{}} onOpened={() => undefined} />)).toEqual(expect.arrayContaining(['type:/Service', 'type:apps/Deployment', 'type:/Pod']));
    expect(keys(<Topology facts={drawn} act={way} params={{ lens: 'path' }} opened={{}} onOpened={() => undefined} />)).toEqual(expect.arrayContaining(['type:/Service', 'type:apps/Deployment']));
  });
  it('stay the one that is looked at from tab to tab, and so does a connection with the field that says it', () => {
    const facts = base(), service = facts.members.find(({ ref }) => ref.kind === 'Service')!, id = 'networking.k8s.io/Ingress/edge/front';
    const front: Neighbour = { id, ref: { group: 'networking.k8s.io', kind: 'Ingress', namespace: 'edge', name: 'front' }, relation: 'neighbour', of: 'edge/gateway', live: known({ state: { role: 'info', label: 'a.example' } }) };
    const led: ReleaseFacts = { ...facts, neighbours: [front], path: known([{ from: id, to: service.id, kind: 'routes', field: 'spec.rules[0]' }]) };
    const at = (on: string, view: 'resources' | 'path' | 'ownership') => {
      show(view === 'resources' ? <Resources facts={led} act={way} params={{ on }} /> : <Topology facts={led} act={way} params={{ on, lens: view }} opened={{}} onOpened={() => undefined} />);
      return document.querySelector('[aria-label="Resource details"], [aria-label="Selected resource"]')?.textContent ?? '';
    };
    for (const view of ['resources', 'path', 'ownership'] as const) expect(at(service.id, view)).toContain(service.ref.name);
    expect(at(`${id}>${service.id}`, 'path')).toContain('spec.rules[0]');
    expect(at(id, 'path')).toMatch(/front.*edge\/gateway/);
    // Nothing of the release, so its lists do not have it.
    expect(at(id, 'resources')).toBe('');
    expect(at(id, 'ownership')).not.toContain('a.example');
  });
  it('of a path are one stop of the Tab key, with the lines and the Pods inside of it', async () => {
    const facts = base(), web = facts.members.find(({ ref }) => ref.kind === 'Deployment')!, service = facts.members.find(({ ref }) => ref.kind === 'Service')!, picked: (string | undefined)[] = [];
    const pods = ['a', 'b'].map((name): Member => ({ id: `/Pod//${name}`, ref: { group: '', kind: 'Pod', name }, relation: 'controller', owner: web.id, live: known({ state: { role: 'healthy', label: 'Ready' } }) }));
    show(<Topology facts={{ ...facts, members: [service, web, ...pods], path: known([{ from: service.id, to: web.id, kind: 'selects', field: 'spec.selector' }]) }} act={{ ...way, setParams: ({ on }) => { picked.push(on); } }} params={{ lens: 'path' }} opened={{}} onOpened={() => undefined} />);
    const map = document.querySelector('[role="group"][aria-label^="Path of"]')!, press = (...keys: string[]) => { for (const key of keys) act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); }); return document.activeElement?.getAttribute('aria-label') ?? ''; };
    expect(map.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    act(() => { map.querySelector<HTMLElement>(`[data-node="${service.id}"] button`)!.focus(); });
    expect(press('ArrowRight')).toMatch(/ to .*, spec\.selector$/);
    press('Enter');
    expect(picked).toEqual([`${service.id}>${web.id}`]);
    expect(press('ArrowRight')).toMatch(/^Deployment/);
    expect(press('ArrowDown', 'ArrowRight')).toBe('Pod b, Ready');
    expect(press('ArrowUp')).toMatch(/^Deployment/);
    expect(press('ArrowLeft', 'ArrowLeft')).toMatch(/^Service/);
  });
  it('of a path keep the keyboard when a connection in the panel leads to another one', () => {
    const facts = base(), web = facts.members.find(({ ref }) => ref.kind === 'Deployment')!, service = facts.members.find(({ ref }) => ref.kind === 'Service')!;
    const at = (on: string) => <Topology facts={{ ...facts, members: [service, web], path: known([{ from: service.id, to: web.id, kind: 'selects', field: 'spec.selector' }]) }} act={way} params={{ lens: 'path', on }} opened={{}} onOpened={() => undefined} />;
    show(at(web.id));
    act(() => { document.querySelector<HTMLElement>('[aria-label="Selected resource"] [aria-label="Connections"] button')!.focus(); });
    show(at(service.id));
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Service/);
  });
  it('of a path choose what to look at once, and leave the focus where it is when an answer changes', () => {
    const facts = base(), one = facts.members.find(({ ref }) => ref.kind === 'Deployment')!, two: Member = { ...one, id: 'apps/Deployment//other', ref: { ...one.ref, name: 'other' } } as Member;
    const at = (bad: Member) => <Topology facts={{ ...facts, health: known({ word: 'Failing', failing: [bad.id] }) as unknown as ReleaseFacts['health'], members: [one, two].map(item => item === bad ? { ...item, live: known({ state: { role: 'error', label: 'Failed' } }) } as Member : item), path: known([]) }} act={way} params={{ lens: 'path' }} opened={{}} onOpened={() => undefined} />;
    const looked = () => document.querySelector('[aria-label="Selected resource"]')!.textContent;
    show(at(one));
    (document.activeElement as HTMLElement).blur();
    const before = looked();
    show(at(two));
    expect(document.activeElement).toBe(document.body);
    expect(before).toContain(one.ref.name);
    expect(looked()).toContain(one.ref.name);
  });
  it('of a path begin with what is broken in it, also where every workload is well', () => {
    const facts = base(), service = facts.members.find(({ ref }) => ref.kind === 'Service')!, gone: Neighbour = { id: '/Service//gone', ref: { group: '', kind: 'Service', name: 'gone' }, relation: 'neighbour', live: { state: 'absent', expected: true } };
    const front: Neighbour = { id: 'front', ref: { group: 'networking.k8s.io', kind: 'Ingress', name: 'front' }, relation: 'neighbour', live: known({ state: { role: 'info', label: 'a.example' } }) };
    const well: ReleaseFacts = { ...facts, health: known({ word: 'Ready', failing: [] }) as unknown as ReleaseFacts['health'], neighbours: [front, gone], path: known([{ from: front.id, to: service.id, kind: 'routes', field: 'spec.rules[0]' }, { from: front.id, to: gone.id, kind: 'routes', field: 'spec.rules[1]' }]) };
    topology(well, 'path');
    expect(document.querySelector('[aria-label="Selected resource"]')?.textContent).toMatch(/^gone/);
    expect(document.querySelector('[data-node] > [aria-pressed="true"]')?.getAttribute('aria-label')).toBe('Service, gone, Missing');
  });
  it('are listed with what runs Pods first where nothing is wrong', () => {
    const members = lived(base(), known({ state: { role: 'info', label: 'Present' } })).members;
    const page = show(<Resources facts={{ ...base(), members: [...members].reverse() }} act={way} params={{}} />);
    expect(page.indexOf('Deployment')).toBeLessThan(page.indexOf('ConfigMap'));
  });
});

const Clock = ({ newest }: { readonly newest: string }) => <p>{useNow(newest)}</p>;
describe('the clock of a page', () => {
  it('moves each second while something is younger than a minute, and is never behind the newest answer', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-23T18:00:00Z') });
    try {
      const clock = { get said() { return said(); } };
      show(<Clock newest="2026-12-23T18:00:05.000Z" />);
      expect(clock.said).toBe('2026-12-23T18:00:05.000Z');
      act(() => { vi.advanceTimersByTime(8000); });
      expect(clock.said).toBe('2026-12-23T18:00:08.000Z');
      act(() => { vi.advanceTimersByTime(60_000); });
      const later = clock.said;
      act(() => { vi.advanceTimersByTime(5000); });
      expect(clock.said).toBe(later);
    } finally { vi.useRealTimers(); }
  });
});

describe('the order of a list', () => {
  it('holds under the keyboard and under an open menu, and a row that no longer fits the filter stays until the person leaves', () => {
    const names = () => [...document.querySelectorAll('tbody tr')].flatMap(row => row.querySelector('a')?.textContent ?? []);
    const row = (name: string, status: string, day: number) => stored('shop', name, { status, updated: `2026-12-${day}T00:00:00Z` });
    const first = [row('front', 'failed', 23), row('back', 'failed', 22)], later = [row('back', 'failed', 22), row('front', 'deployed', 24)];
    answers(() => ({ state: { phase: 'ready' }, data: first }));
    pageOf(releases, { status: 'Failed' });
    expect(names()).toEqual(['front', 'back']);
    act(() => { document.querySelector<HTMLElement>('tbody a')!.focus(); });
    answers(() => ({ state: { phase: 'ready' }, data: later }));
    expect(pageOf(releases, { status: 'Failed' })).toContain('back');
    expect(names()).toEqual(['front', 'back']);
    const menu = document.body.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    act(() => { (document.activeElement as HTMLElement).blur(); });
    expect(names()).toEqual(['front', 'back']);
    menu.remove();
    return vi.waitFor(() => { expect(names()).toEqual(['back']); });
  });
});

describe('a release whose record is in another namespace than its objects', () => {
  const flux = { ...storefront, metadata: { name: 'storefront', namespace: 'flux-system' }, installedIn: 'shop' };
  it('says both on the list and on its page, and leads to the objects where they are', () => {
    answers(() => ({ state: { phase: 'ready' }, data: [stored('flux-system', 'storefront', { installedIn: 'shop' })] }));
    expect(pageOf(releases, {})).toContain('flux-system · runs in shop');
    const page = pageOf(release, { namespace: 'flux-system', name: 'storefront' });
    expect(page).toContain('Runs in shop');
    expect(page).toContain('Record influx-system');
    expect([...document.querySelectorAll('a')].map(item => item.getAttribute('href'))).toContain(`#${JSON.stringify({ page: 'deployment', params: { namespace: 'shop', name: 'storefront' } })}`);
    expect(rowOf(flux, { key: 'a' })?.installedIn).toBe('shop');
  });
  it('offers to look for the name where no record is at the address that an annotation gives', () => {
    answers(() => ({ state: { phase: 'ready' }, data: [] }));
    opened.length = 0;
    expect(pageOf(release, { namespace: 'shop', name: 'storefront' })).toContain('Release storefront not found');
    press('Search all releases');
    expect(opened).toEqual([{ page: 'helm-releases', params: { q: 'storefront' } }]);
  });
});

describe('an object that is read once beside others that are followed', () => {
  it('is as last seen after two minutes when it has a verdict, and only there when it has none', () => {
    const objects = brokenAnswer.live.objects.map(item => ({ ...item, followed: false, at: '2026-12-23T19:00:00Z' }));
    const row = rowOf(brokenAnswer.detail, { key: 'a' })!;
    const told = factsOf(row, brokenAnswer.detail, { connection, now, reading: { state: 'live', at: now }, live: known({ ...brokenAnswer.live, objects }), followed: true });
    expect(Object.fromEntries(told.members.filter(({ relation }) => relation === 'manifest').map(({ ref, live }) => [ref.kind, live.state]))).toEqual({ ConfigMap: 'known', Deployment: 'stale', Service: 'known' });
  });
});

describe('a release that others were opened after', () => {
  it('is read once by the window that a person is at, and stays as last seen until it is followed again', async () => {
    const live = (binding: unknown) => (binding as ReleaseBinding).representation === 'helm.release.live';
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    host.answer = binding => { const told = answering(brokenAnswer)(binding); return !isRead(binding) && live(binding) && (binding as ReleaseBinding).updates !== 'none' ? { ...told, state: { ...told.state, coverage: 'unknown' } } : told; };
    expect(pageOf(release, { namespace: 'shop', name: 'pull-broken' })).toContain('Was Degraded 0/1');
    await vi.waitFor(() => { expect(host.asked.filter(binding => !isRead(binding) && live(binding) && (binding as ReleaseBinding).updates === 'none').length).toBeGreaterThan(0); });
  });
});

it('does one press on a workload at a time, says what kept it from being done, and asks for it in the namespace of the workload', () => {
  host.answer = binding => ({ state: { phase: 'ready' }, data: (binding as ReleaseBinding).representation === 'helm.release.detail' ? [stored('shop', 'storefront', storefront)] : (binding as ReleaseBinding).representation === 'helm.release.live' ? [stored('shop', 'storefront', storefrontAnswer.live)] : [] });
  tasks.length = 0;
  show(<release.Body context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront' } }, setParams() {}, openPage() {}, panel: { logs: { open: () => undefined } } } as never} />);
  press('Logs');
  expect(tasks.at(-1)).toMatchObject({ task: 'logs', kind: 'Deployment', namespace: 'shop', name: 'storefront', connection: 'work' });
  act(() => { tasks.at(-1)!.done('Deployment storefront not found'); });
  expect(said()).toContain('Deployment storefront not found');
  const before = tasks.length;
  press('Dismiss');
  expect(said()).not.toContain('Deployment storefront not found');
  expect(tasks).toHaveLength(before);
});

describe('the card of the addresses', () => {
  const row = (id: number) => ({ id: `${id}`, address: `web-${id}:80`, to: 'ClusterIP', copies: `web-${id}.shop.svc:80`, forward: { namespace: 'shop', name: `web-${id}`, port: 80 } });
  const base = () => factsFrom(storefront) as ReleaseFacts;
  const draw = (access: ReleaseFacts['access'], more: Partial<ReleaseAct> = {}) => show(<Overview facts={{ ...base(), access }} act={{ ...way, ...more }} params={{}} />);

  it('forwards the port of the row that was pressed, and not on facts that nobody vouches for', () => {
    const forward = vi.fn(), value = { ways: [row(1), row(2)], more: 0 };
    draw(known(value), { forward });
    act(() => { document.querySelector<HTMLButtonElement>('button[aria-label^="Forward web-1"]')!.click(); });
    expect(forward).toHaveBeenCalledExactlyOnceWith({ namespace: 'shop', name: 'web-1', port: 80 });
    draw({ state: 'stale', value, since: now }, { forward });
    expect(said()).toContain('web-1:80');
    act(() => { for (const button of document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Forward"]')) button.click(); });
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('reads the paths of an Ingress at the press alone, copies the only address, and lists several', async () => {
    const list = (items: readonly object[]) => ({ state: 'known', value: { items, more: 0 } });
    const live = { ...storefrontAnswer.live, objects: [...storefrontAnswer.live.objects, { id: 'networking.k8s.io/Ingress//front', kind: 'Ingress', name: 'front', namespace: 'shop', state: 'observed', owner: 'release' }], services: list([]), ingresses: list([{ name: 'front', namespace: 'shop', manifest: true, points: [], rules: [{ host: 'shop.example', service: 'web', port: 80, secure: true, there: true, paths: 2 }] }]) };
    host.answer = binding => ({ state: { phase: 'ready' }, data: [stored('shop', 'storefront', (binding as ReleaseBinding).representation === 'helm.release.live' ? live : storefront)] });
    const write = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } });
    tasks.length = 0;
    show(<release.Body context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront' } }, setParams() {}, openPage() {} } as never} />);
    expect(said()).toContain('2 paths');
    expect(said()).not.toContain('+2 paths');
    expect(tasks).toEqual([]);
    const answer = async (paths: readonly string[]) => {
      act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Copy shop.example"]')!.click(); });
      const task = tasks.at(-1)!;
      if (task.task !== 'paths') throw new Error(task.task);
      expect(task).toMatchObject({ kind: 'Ingress', name: 'front', entry: { host: 'shop.example', service: 'web', port: '80' } });
      await act(async () => { task.found(paths); task.done(); });
    };
    await answer(['/hook/one', '/cart']);
    expect(write).not.toHaveBeenCalled();
    expect(said()).toContain('https://shop.example/hook/one');
    act(() => { document.querySelector<HTMLButtonElement>('dialog button[aria-label^="Close"]')!.click(); });
    expect(said()).not.toContain('/hook/one');
    await answer(['/cart']);
    expect(write).toHaveBeenCalledExactlyOnceWith('https://shop.example/cart');
    // A clipboard that takes a promise gets it at the press, before anything is read.
    let taken: Promise<Blob> | undefined;
    vi.stubGlobal('ClipboardItem', class { constructor({ 'text/plain': text }: Record<string, Promise<Blob>>) { taken = text; } });
    vi.stubGlobal('navigator', { ...navigator, clipboard: { write: async () => { await taken; }, writeText: write } });
    const button = () => document.querySelector<HTMLButtonElement>('button[aria-label="Copy shop.example"], button[aria-label="Copied"]')!;
    act(() => { button().click(); });
    expect(taken).toBeDefined();
    await act(async () => { (tasks.at(-1) as { found: (paths: readonly string[]) => void }).found(['/cart']); tasks.at(-1)!.done(); });
    await expect(taken!.then(blob => blob.text())).resolves.toBe('https://shop.example/cart');
    expect(write).toHaveBeenCalledTimes(1);
    expect(document.querySelector('button[aria-label="Copied"]')).not.toBeNull();
    // Of several nothing goes to the clipboard, and neither does a read that found none.
    act(() => { button().click(); });
    const several = taken!.catch((error: unknown) => error);
    await act(async () => { (tasks.at(-1) as { found: (paths: readonly string[]) => void }).found(['/a', '/b']); tasks.at(-1)!.done(); });
    await expect(several).resolves.toBeInstanceOf(Error);
    expect(said()).toContain('https://shop.example/a');
  });

  it('is not there without an address, and names the right that is missing', () => {
    draw(known({ ways: [], more: 0 }));
    expect(said()).not.toContain('Access');
    draw(denied('list services in shop'));
    expect(said()).toContain('Access');
    expect(said()).toContain('Copy request');
  });
});

it('asks for a newer chart by way of the connection of the page, once, and not of what was uninstalled', async () => {
  const at = async (detail: typeof storefront) => {
    host.called.length = 0;
    host.answer = binding => ({ state: { phase: 'ready' }, data: (binding as ReleaseBinding).representation === 'helm.release.detail' ? [stored('shop', 'storefront', detail)] : [] });
    show(<release.Body context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront' } }, setParams() {}, openPage() {} } as never} />);
    await act(async () => undefined);
  };
  await at(storefront);
  // The host refuses a question without a connection to a page that has one.
  expect(host.called).toMatchObject([{ action: 'helm.charts.newer', route: { connection: 'work' }, typeTarget: { type: 'helm:charts' } }]);
  await at({ ...storefront, status: 'uninstalled' });
  expect(host.called).toEqual([]);
});

it('copies with the source that an upgrade would take, where nobody stored the one of the release', async () => {
  const chart = 'web', chartVersion = '1.0.0', view = { loaded: true, failed: false, connections: [{ key: 'other', name: 'other', labels: {}, state: 'connected', word: 'Connected', role: 'healthy' }] };
  host.newer = jsonToValue({ sources: [{ id: 'repo:lab', label: 'lab', mark: 'm', address: '', state: 'ready', installed: [{ at: 0, name: chart, version: chartVersion, newest: '99.0.0', step: 'major', has: true, listed: true }] }] });
  host.answer = binding => ({ state: { phase: 'ready' }, data: (binding as ReleaseBinding).representation === 'helm.release.detail' ? [stored('shop', 'storefront', storefront)] : [] });
  show(<release.Body context={{ plugin: 'kubernetes', connections: { subscribe: () => () => undefined, getSnapshot: () => view }, route: { connection: 'work', params: { namespace: 'shop', name: 'storefront' } }, setParams() {}, openPage() {} } as never} />);
  await act(async () => undefined);
  await act(async () => undefined);
  host.newer = undefined;
  act(() => { document.querySelector<HTMLElement>('header [aria-haspopup="menu"]')!.click(); });
  act(() => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent.includes('Copy to…'))!.click(); });
  const way = decodeURIComponent(document.querySelector('[aria-label="Connected"] a')!.getAttribute('href')!);
  // The window asks the plugin which page this address is. One that it does not know opens nothing.
  expect(reviewTarget((JSON.parse(way.slice(1)) as { readonly reference: { readonly address: Parameters<typeof reviewTarget>[0] } }).reference.address)).toMatchObject({ page: 'helm-copy', params: { fromName: 'storefront', ran: `${chart} ${chartVersion}` } });
  // The version that runs goes over, and not the newer one.
  for (const part of ['"repository","value":"lab"', `"chart","value":"${chart}"`, `"version","value":"${chartVersion}"`]) expect(way).toContain(part);
  expect(way).not.toContain('99.0.0');
});

it('keeps the columns that a person chose for the resources of a release with those of the page, and waits for them', () => {
  host.answer = (binding: unknown) => { const { representation } = binding as ReleaseBinding; return { state: { phase: 'ready' }, data: representation === 'helm.release.detail' ? [stored('shop', 'storefront', storefront)] : representation === 'helm.release.live' ? [stored('shop', 'storefront', storefrontAnswer.live)] : [] }; };
  const asked: string[] = [], writer = () => () => undefined, snapshot = { layout: { order: ['resource', 'state', 'issue', 'source'], hidden: ['source'] }, writable: true };
  const draw = (waiting: boolean) => { show(<release.Body key={`${waiting}`} context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront', tab: 'resources' } }, setParams() {}, openPage() {}, columns: { subscribe: () => () => undefined, snapshot: (scope: string) => { asked.push(scope); return snapshot; }, waiting: () => waiting, unreadable: () => false, writer } } as never} />); return [...document.querySelectorAll('[role="columnheader"], th')].map(head => head.textContent); };
  expect(draw(true)).toEqual([]);
  const heads = draw(false);
  expect(heads).toContain('Resource');
  expect(heads).not.toContain('Evidence');
  expect(new Set(asked)).toEqual(new Set(['page:helm-release']));
});

describe('a release whose cluster is lost', () => {
  const page = (tab: string, freshness: 'live' | 'stale') => {
    host.answer = answeringOf(freshness);
    return show(<release.Body key={`${tab} ${freshness}`} context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront', tab } }, setParams() {}, openPage() {} } as never} />);
  };
  const answeringOf = (freshness: 'live' | 'stale') => (binding: unknown): Answer => {
    const { representation } = binding as ReleaseBinding;
    return { state: { phase: 'ready', freshness }, data: representation === 'helm.release.detail' ? [stored('shop', 'storefront', storefront)] : representation === 'helm.release.live' ? [stored('shop', 'storefront', storefrontAnswer.live)] : [] };
  };
  const green = () => [...document.querySelectorAll('*')].some(item => [...item.attributes].some(({ value }) => value === 'healthy' || value === 'success'));
  it.each(['overview', 'resources', 'topology', 'history'])('has nothing green on the tab %s, and says of no healthy object that it needs attention', tab => {
    page(tab, 'live');
    expect(green()).toBe(true);
    const old = page(tab, 'stale');
    expect(green()).toBe(false);
    expect(old).toContain('Was Ready');
    expect(old).not.toMatch(/needs? attention|All ready|no problems(?! when last seen)/);
  });
  it('counts what was wrong when it was last seen as that', () => {
    const facts = factsFrom(storefront), bad: Member['live'] = { state: 'stale', since: now, value: { state: { role: 'error', label: 'Degraded' } } }, well: Member['live'] = { state: 'stale', since: now, value: { state: { role: 'healthy', label: 'Ready' } } };
    const draw = (at: number) => show(<Resources facts={{ ...facts, members: facts.members.map((item, index) => ({ ...item, live: index === at ? bad : well })) }} act={way} params={{}} />);
    expect(draw(0)).toContain('1 needed attention');
    const first = () => document.querySelectorAll('tbody tr, [role="row"]')[0]?.textContent, before = first();
    draw(facts.members.length);
    expect(said()).not.toContain('needed attention');
    expect(before).toBeDefined();
  });
  it('says the problem of a Pod that was in error when it was last seen, also where nothing told why', () => {
    const old: Member['live'] = { state: 'stale', since: now, value: { state: { role: 'error', label: 'Error' } } }, facts = factsFrom(storefront);
    const page = topology({ ...facts, pods: known(noPods), members: [...facts.members, { ...pod, live: old }] }, 'placement');
    expect(page).toContain('Was Error');
    expect(page).toContain('Problems 1');
  });
  it('shows the Pods behind an address and the claims as they were', () => {
    const ways = [{ id: '1', address: 'web:80', to: 'ClusterIP', state: { role: 'healthy' as const, label: '2/2' } }], items = [{ ref: { group: '', kind: 'PersistentVolumeClaim', name: 'data' }, state: { role: 'healthy' as const, label: 'Bound' } }];
    const draw = (state: 'known' | 'stale') => show(<Overview facts={{ ...factsFrom(storefront), access: { state, value: { ways, more: 0 }, since: now }, volumes: { state, value: { items, more: 0, gaps: [] }, since: now } } as unknown as ReleaseFacts} act={way} params={{}} />);
    draw('known');
    expect(green()).toBe(true);
    expect(draw('stale')).toMatch(/Was 2\/2.*Was Bound/);
    expect(green()).toBe(false);
  });
});

it('looks for changes from outside again with each comparison with the cluster', async () => {
  host.answer = binding => ({ state: { phase: 'ready' }, data: (binding as ReleaseBinding).representation === 'helm.release.detail' ? [stored('shop', 'storefront', storefront)] : [] });
  host.refused = COMPARE_LIVE;
  show(<release.Body context={{ plugin: 'kubernetes', route: { connection: 'work', params: { namespace: 'shop', name: 'storefront', tab: 'history' } }, setParams() {}, openPage() {} } as never} />);
  const looks = () => host.refreshed.filter(binding => (binding as ReadBinding).action === 'helm.release.outside').length, before = looks();
  await act(async () => { press('Compare r6 with live'); });
  await act(async () => undefined);
  await act(async () => { press('Compare again'); });
  expect(looks()).toBeGreaterThan(before);
});

it('asks for no look at what is being read for the first time', () => {
  const page = show(<Resources facts={lived(factsFrom(storefront), { ...unknown('The state is not read yet'), word: 'Loading' })} act={way} params={{}} />);
  expect(page).toContain('Loading');
  expect(page).not.toContain('attention');
  expect(document.querySelector('[data-ov-role="attention"], [data-ov-status="attention"]')).toBeNull();
  const row = rowOf({ ...storefront, health: undefined }, { key: 'a' })!;
  expect(countReleases([row]).unobserved).toBe(0);
  expect(countReleases([{ ...row, health: unknown('No answer') }]).unobserved).toBe(1);
});
