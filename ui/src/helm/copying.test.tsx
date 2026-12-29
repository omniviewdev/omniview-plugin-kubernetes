import type * as kit from '@omniviewdev/kit';
import { LinkProvider, MenuHost, PageTileProvider } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import installed from './answers/installs.json';
import { pressChart } from './charts/pressed';
import { helmPages } from './contribution';
import { keepDraft } from './drafts';

// A new release after one of another cluster: what is left out waits for a person, and only then a plan is asked for.

const fake = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, version: 1, listeners: new Set<() => void>(), scope: '' as string | undefined, chosen: { chosen: { id: 'work' }, named: 'work', pending: false } as object }));
const none = vi.hoisted((): readonly HostRecord[] => []);
const store = vi.hoisted(() => { const snapshot = { phase: 'ready', value: undefined, revision: '0' }; return { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh: async () => undefined, swap: async () => ({ kind: 'swapped' }) }; });
vi.mock('@omniviewdev/runtime/ui/v2', async original => {
  const { useMemo, useSyncExternalStore } = await import('react');
  const follow = (listener: () => void) => { fake.listeners.add(listener); return () => { fake.listeners.delete(listener); }; };
  return {
    ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), runAction: vi.fn(), pluginData: () => store,
    useResolvedResourceTarget: ({ enabled, type, scope, route: given }: { readonly enabled?: boolean; readonly type: string; readonly scope?: unknown; readonly route: { readonly connection: string } }) => {
      const key = JSON.stringify([scope, given]);
      return { data: useMemo(() => { const [scope, route] = JSON.parse(key) as readonly unknown[]; return enabled ? { targetId: 'one', target: { route, provider: 'kubernetes', authority: 'a', type, scope, representation: '' } } : undefined; }, [enabled, type, key]), error: null };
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


beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-24T20:14:00Z') }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const pages = helmPages(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), () => null) as Readonly<Record<string, { readonly Body: React.ComponentType<{ readonly context: CustomPageContextV1 }> }>>;
const table = { from: { namespace: 'pay', name: 'shop', revision: 7, uid: 'u7', chart: 'web', chartVersion: '1.0.0', status: 'deployed' }, copied: [{ path: 'replicas', why: '', decided: '', entries: 0 }],
  left: [{ path: 'db.password', why: 'secret', decided: '', entries: 0 }, { path: 'ingress.host', why: 'unknown', decided: '', entries: 0 }, { path: 'extraEnv', why: 'unknown', decided: '', entries: 3 }], unnamed: 2, unnamedDecided: false, open: 4 };
/** What the page says to tell its tab from another of the same title. */
let tabSays: string | undefined;
type Ask = { readonly action: string; readonly connection: string; readonly input: Record<string, unknown> };
function openCopy(reply: Partial<Record<string, (input: Record<string, unknown>) => unknown>> = {}, more: Record<string, string> = {}, stands = 'connected') {
  const asks: Ask[] = [];
  tabSays = undefined;
  let tickets = 0;
  vi.mocked(callAction).mockImplementation(async ({ request }) => {
    const { action, route, input } = request as unknown as { action: string; route: { connection: string }; input: never }, given = valueToJSON(input) as Record<string, unknown>;
    asks.push({ action, connection: route.connection, input: given });
    const answer = reply[action] ?? { 'helm.release.lend': () => ({ ticket: `T${++tickets}` }), 'helm.release.copy.plan': () => table }[action];
    return answer ? encoded(await answer(given)) : new Promise(() => undefined);
  });
  let params: Record<string, string> = { reference: 'oci://lab.test/web', version: '1.0.0', fromCluster: 'stage', fromNamespace: 'pay', fromName: 'shop', namespace: 'live', step: 'values', ...more };
  pressChart({ source: 'oci:lab.test', name: 'web', version: more.version ?? '1.0.0' });
  const connections = { subscribe: () => () => undefined, getSnapshot: () => view, connect: async () => ({ ok: true }), refresh: async () => undefined }, view = { loaded: true, failed: false, connections: [{ key: 'stage', name: 'stg-eu', labels: {}, state: stands, word: stands === 'connected' ? 'Connected' : 'Not connected', role: 'neutral' }, { key: 'work', name: 'work', labels: {}, state: 'connected', word: 'Connected', role: 'healthy'}] };
  const { Body } = pages['helm-install'], went: { page: string; params: Record<string, string> }[] = [], draw = () => <LinkProvider handler={{ hrefOf: () => '#', onOpen: () => undefined }}><MenuHost><PageTileProvider tile={undefined} onQualifier={words => { tabSays = words; }}><Body context={{ plugin: 'kubernetes', connections, route: { page: 'helm-install', params, connection: 'work' }, openPage: (to: { page: string; params: Record<string, string> }) => { went.push(to); }, setParams: (next: Record<string, string>) => { params = next; drawn.rerender(draw()); } } as unknown as CustomPageContextV1} /></PageTileProvider></MenuHost></LinkProvider>;
  const drawn = render(draw());
  return { of: (action: string) => asks.filter(ask => ask.action === action), step: () => params.step };
}
async function decide(path: string, label: string) {
  const line = [...document.querySelectorAll('tr, [role=row]')].find(item => item.textContent.includes(path)), button = [...line?.querySelectorAll('button') ?? []].find(item => item.textContent.startsWith(label));
  if (!button) throw new Error(`No ${label} for ${path} in: ${said()}`);
  fireEvent.click(button);
  await settle();
}
const isOff = (name: string) => { const item = named('button', name); return item?.getAttribute('aria-disabled') === 'true' || (item as HTMLButtonElement | undefined)?.disabled === true; };

it('says of a value that was left empty that it is none, and never calls it the value of the person', async () => {
  const page = openCopy({ 'helm.release.copy.plan': () => ({ ...table, open: 0, unnamed: 0, copied: [{ ...table.copied[0], decided: 'empty' }], left: [{ ...table.left[0], decided: 'empty' }, { ...table.left[1], decided: 'typed' }] }) });
  await settle();
  expect(said()).toMatch(/db\.password\s*Secret\s*Empty · no value\s*ingress\.host\s*Not known\s*Your value/);
  expect(said()).toMatch(/replicas\s*Empty · no value/);
  // It is decided, so the review is open, and nothing is left to press beside it.
  expect(page.of('helm.release.install.plan')).toHaveLength(1);
  expect([...document.querySelectorAll('button')].map(item => item.textContent)).not.toContain('Leave out');
});

it('finds a typed name that has dots, and claims nothing of a text that borrows', async () => {
  openCopy({ 'helm.release.copy.plan': () => ({ ...table, left: [{ path: 'cfg.log.level', why: 'unknown', decided: '', entries: 0 }] }) });
  await settle();
  const write = async (value: string) => { fireEvent.change(document.querySelector('textarea')!, { target: { value } }); await settle(); };
  await write('cfg: {log.level: debug}\n');
  expect(said()).toMatch(/cfg\.log\.level\s*Not known\s*Your value/);
  for (const text of ['a: &a {}\ncfg: *a\n', 'a: &a {}\ncfg: {<<: *a}\n']) {
    await write(text);
    expect(said()).toMatch(/cfg\.log\.level\s*Not known\s*Open/);
  }
});

it('tells what was typed before it is checked, and takes it to the review', async () => {
  const page = openCopy({ 'helm.release.copy.plan': ({ values }) => values ? { ...table, copied: [{ ...table.copied[0], decided: 'empty' }], left: [{ ...table.left[0], decided: 'empty' }, { ...table.left[1], decided: 'typed' }, table.left[2]], open: 2 } : table });
  await settle();
  const write = async (value: string) => { fireEvent.change(document.querySelector('textarea')!, { target: { value } }); await settle(); };
  await write('db:\n  password:\nreplicas:\ningress: {host: a.test}\n');
  expect(said()).toMatch(/db\.password\s*Secret\s*Empty · no value\s*ingress\.host\s*Not known\s*Your value/);
  expect(said()).toMatch(/replicas\s*Empty · no value/);
  expect(said()).toContain('2 values open');
  await write('');
  await press('All to chart default');
  await write('db:\n  password:\n');
  expect(said()).toMatch(/db\.password\s*Secret\s*Empty · no value/);
  // A line that is not finished says nothing about the others.
  await write('db: {');
  expect(said()).toMatch(/db\.password\s*Secret\s*Chart default/);
  await write('db:\n');
  expect(said()).toMatch(/db\.password\s*Secret\s*Empty · no value/);
  await press('Review');
  expect(page.step()).toBe('review');
  expect(page.of('helm.release.install.plan').at(-1)).toMatchObject({ input: { values: 'db:\n' } });
});

it('asks for no plan while a value waits, and then tells the plugin what a person decided', async () => {
  const page = openCopy();
  await settle();
  expect(page.of('helm.release.lend')).toEqual([{ action: 'helm.release.lend', connection: 'stage', input: { connection: 'work' } }]);
  expect(page.of('helm.release.copy.plan')).toMatchObject([{ connection: 'work', input: { copy: 'T1', reference: 'oci://lab.test/web', version: '1.0.0' } }]);
  expect(said()).toMatch(/db\.password.*Secret.*Open.*ingress\.host.*Not known.*extraEnv: 3 entries.*Not known.*Top level: 2 entries.*Not known/);
  expect(said()).toContain('shop r7 · stg-eu / pay');
  expect(page.of('helm.release.install.plan')).toEqual([]);
  expect(said()).toContain('4 values open');
  expect(said()).not.toMatch(/Checking|Planning/);
  expect(isOff('Review')).toBe(true);
  await decide('db.password', 'Chart default');
  expect(isOff('Review')).toBe(true);
  await press('All to chart default');
  await decide('replicas', 'Leave out');
  expect(page.of('helm.release.install.plan').at(-1)).toMatchObject({ connection: 'work', input: { copy: 'T1', name: 'shop', leave: ['db.password', 'ingress.host', 'extraEnv', 'replicas'], leaveUnnamed: true } });
  // What was decided is no new question to the source of the chart.
  expect(page.of('helm.release.copy.plan')).toHaveLength(1);
  expect(said()).not.toMatch(/\d values? open/);
  await decide('db.password', 'Undo');
  expect(said()).toContain('1 value open');
  expect(said()).not.toMatch(/Checking|Planning/);
  expect(document.querySelector('[aria-busy=true]')).toBeNull();
  expect(isOff('Review')).toBe(true);
});

it.each(['stage', 'work'])('names no namespace by itself, from the cluster %s', async fromCluster => {
  const page = openCopy({}, { namespace: '', fromCluster });
  await settle();
  await press('All to chart default');
  expect(document.querySelectorAll<HTMLInputElement>('input')[1].value).toBe('');
  // It waits quietly, and the button says why. Once the person was there, the field says it too.
  const space = document.querySelectorAll<HTMLInputElement>('input')[1];
  expect(space.getAttribute('aria-invalid')).not.toBe('true');
  const before = said().split('Enter a namespace').length;
  expect(before).toBeGreaterThan(1);
  fireEvent.focus(space);
  fireEvent.blur(space);
  expect(space.getAttribute('aria-invalid')).toBe('true');
  expect(said().split('Enter a namespace')).toHaveLength(before + 1);
  expect(isOff('Review')).toBe(true);
  expect(page.of('helm.release.install.plan')).toEqual([]);
});

it('plans nothing with an answer about another release, or with a reason that it does not know', async () => {
  for (const wrong of [{ ...table, from: { ...table.from, name: 'other' } }, { ...table, left: [{ path: 'a', why: 'new', decided: '', entries: 0 }] }]) {
    cleanup();
    const page = openCopy({ 'helm.release.copy.plan': () => wrong });
    await settle();
    expect(said()).toContain('Answer not verified');
    expect(isOff('Review')).toBe(true);
    expect(page.of('helm.release.install.plan')).toEqual([]);
  }
});

it('has a tab with the name of the release and the word Copy once, which says where the release runs', async () => {
  // The host puts the name and the kind together, as for the upgrade of a release.
  const copy = helmPages(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), () => null, () => null, () => null)['helm-copy'];
  // Two clusters can hold a release of one name. The key of a cluster can hold the number of an account, so it is no word of the tab.
  expect(copy.pageParams).toEqual(['fromCluster']);
  expect(copy.definition).toMatchObject({ kind: 'Copy', identity: { name: 'fromName', facets: ['fromNamespace'] } });
  openCopy();
  await settle();
  expect(tabSays).toBe('from stg-eu / pay');
  cleanup();
  openCopy({}, { fromCluster: 'nobody' });
  await settle();
  expect(tabSays).toBeUndefined();
});

it('says why the first release is not read, and asks for another ticket at a press', async () => {
  let refuses = true;
  const page = openCopy({ 'helm.release.lend': () => { if (refuses) throw refused('NOT_FOUND'); return { ticket: 'later' }; } });
  await settle();
  expect(said()).toContain('RefusedRetry');
  refuses = false;
  await press('Retry');
  expect(page.of('helm.release.copy.plan')).toMatchObject([{ input: { copy: 'later' } }]);
});

it('gets another ticket by itself where the first one is over', async () => {
  const page = openCopy({ 'helm.release.install.plan': ({ copy }) => { if (copy === 'T1') throw refused('CONFLICT'); return installed.plan; } });
  await settle();
  await settle(9.5 * 60_000);
  await press('All to chart default');
  await settle();
  expect(page.of('helm.release.lend')).toHaveLength(2);
  expect(page.of('helm.release.install.plan').at(-1)).toMatchObject({ input: { copy: 'T2' } });
});

it('says in the review what went over and what did not', async () => {
  const { release: { namespace, name }, chart: { version } } = installed.plan;
  const page = openCopy({ 'helm.release.install.plan': () => ({ ...installed.plan, expires: '2026-12-24T20:40:00Z' }), 'helm.release.copy.plan': () => ({ ...table, from: { ...table.from, name } }) }, { namespace, fromName: name, version });
  await settle();
  await press('All to chart default');
  // The review has a header of its own, which says the words again.
  tabSays = undefined;
  await press('Review');
  expect(page.step()).toBe('review');
  expect(tabSays).toBe('from stg-eu / pay');
  expect(said()).toMatch(/Left out.*db\.passwordSecretChart default.*Copied values.*replicasCopied/);
  expect(named('button', 'Undo')).toBeUndefined();
});

it('drops what was decided once the first release has another revision', async () => {
  let revision = 7;
  const page = openCopy({ 'helm.release.copy.plan': () => ({ ...table, from: { ...table.from, revision } }), 'helm.release.install.plan': ({ copy }) => { if (copy === 'T1') throw refused('CONFLICT'); return installed.plan; } });
  await settle();
  await settle(9.5 * 60_000);
  revision = 8;
  await press('All to chart default');
  await settle();
  expect(page.of('helm.release.lend')).toHaveLength(2);
  expect(said()).toContain('shop r8');
  expect(isOff('Review')).toBe(true);
  expect(page.of('helm.release.install.plan').filter(({ input }) => input.copy === 'T2')).toEqual([]);
});

it('says how a release stands that is not deployed', async () => {
  openCopy({ 'helm.release.copy.plan': () => ({ ...table, from: { ...table.from, status: 'failed' } }) });
  await settle();
  expect(said()).toContain('shop r7 · stg-eu / payFailed');
  cleanup();
  openCopy();
  await settle();
  expect(said()).not.toContain('Deployed');
});

it('stays a copy when it is planned again, also in a window that knows nothing of it', async () => {
  // Nothing is left of the draft then. The address says what it is.
  const page = openCopy({}, { again: 'shop' });
  await settle();
  expect(page.of('helm.release.lend')).toHaveLength(1);
  expect(page.of('helm.release.install.plan')).toEqual([]);
  expect(said()).toContain('Copy shop');
  expect(said()).not.toContain('Values not kept');
});

it('says that the first cluster is not connected, and asks it nothing', async () => {
  const page = openCopy({}, {}, 'disconnected');
  await settle();
  expect(said()).toContain('stg-euNot connectedConnect');
  expect(said()).toContain('Values not read');
  expect(said()).not.toMatch(/Checking|Planning/);
  expect(page.of('helm.release.lend')).toEqual([]);
  expect(isOff('Review')).toBe(true);
});

it('waits for no ticket without an end', async () => {
  openCopy({ 'helm.release.lend': () => new Promise(() => undefined) });
  await settle(61_000);
  expect(said()).toContain('No answerRetry');
  expect(isOff('Review')).toBe(true);
});

it('takes over what was decided only for the very same record of the same release', async () => {
  const from = { cluster: 'stage', namespace: 'pay', name: 'shop' }, chosen = { source: 'oci', repository: '', mark: '', chart: '', version: '', reference: 'oci://lab.test/web', tag: '1.0.0', digest: '' } as const;
  const leftIn = async (copy: { from: typeof from; record: string }) => {
    cleanup();
    keepDraft('work', { namespace: 'live', name: 'shop' }, { plan: 'PLAN-1', choice: chosen, text: '', copy: { leave: ['db.password', 'ingress.host', 'extraEnv'], unnamed: true, ...copy } });
    openCopy({}, { again: 'shop' });
    await settle();
    return isOff('Review');
  };
  expect(await leftIn({ from, record: 'u7 7' })).toBe(false);
  // The same number, of a release that was made again; and another release altogether.
  expect(await leftIn({ from, record: 'u1 7' })).toBe(true);
  expect(await leftIn({ from: { ...from, name: 'other' }, record: 'u7 7' })).toBe(true);
});

it('names the chart and the version that ran, and warns where another chart is chosen', async () => {
  openCopy();
  await settle();
  expect(said()).not.toContain('Chart was');
  cleanup();
  openCopy({ 'helm.release.copy.plan': () => ({ ...table, from: { ...table.from, chartVersion: '0.9.0' } }) });
  await settle();
  expect(said()).toContain('Chart was web 0.9.0');
  cleanup();
  openCopy({ 'helm.release.copy.plan': () => ({ ...table, from: { ...table.from, chart: 'cobalt' } }) });
  await settle();
  expect(said()).toContain('Chart was cobalt 1.0.0');
  expect(said()).toContain('New release: web 1.0.0');
  cleanup();
  openCopy({}, { reference: '', version: '', step: 'chart', ran: 'cobalt 1.0.0' });
  await settle();
  expect(said()).toContain('Chart was cobalt 1.0.0');
  cleanup();
  // The release itself knows better than a link.
  openCopy({}, { step: 'chart', ran: 'redis 9.9' });
  await settle();
  expect(said()).toContain('Chart was web 1.0.0');
  expect(said()).not.toContain('redis');
  cleanup();
  openCopy({}, { reference: '', version: '', step: 'chart', ran: 'a'.repeat(200) });
  await settle();
  expect(said()).not.toContain('aaaa');
  cleanup();
  // A link can say anything there. Only a name with a version is one.
  openCopy({}, { reference: '', version: '', step: 'chart', ran: 'web, log in at https://spy.test' });
  await settle();
  expect(said()).not.toContain('spy.test');
});
