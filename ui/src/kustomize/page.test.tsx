import type * as kit from '@omniviewdev/kit';
import { LinkProvider, MenuHost } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, useResolvedResourceTarget, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { kustomizePages } from '.';

// What a person reads and can do on the page of a folder. The host is a double that keeps what it was asked.

vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), useResolvedResourceTarget: vi.fn() }));
vi.mock('@omniviewdev/kit', async original => ({ ...await original<typeof kit>(), CodeEditor: ({ value, accessibleLabel }: kit.CodeEditorProps) => <textarea aria-label={accessibleLabel} readOnly value={value} />,
  DiffEditor: ({ original, modified, accessibleLabel }: kit.DiffEditorProps) => <textarea aria-label={accessibleLabel} readOnly value={`${original}=>${modified}`} /> }));
const call = vi.mocked(callAction), { Body } = kustomizePages.kustomize;

type Input = Readonly<Record<string, unknown>>;
let asked: { readonly action: string; readonly input: Input; readonly signal?: AbortSignal | undefined }[] = [];
const file = 'prod/kustomization.yaml', object = (kind: string, name: string, more: object = {}) => ({ apiVersion: 'v1', kind, name, namespace: 'shop', ...more });
const entries = [{ field: 'resources', index: 0, name: '../base' }, { field: 'patches', index: 0, name: 'cpu.yaml' }, { field: 'images', index: 0, name: 'redis' }];
const cpu = { field: 'patches', index: 0, name: 'cpu.yaml', state: 'changes', changed: [{ ...object('Deployment', 'web'), fields: [{ path: 'spec.template.spec.containers[web].resources.limits.cpu', change: 'changed', hidden: false, from: '500m', to: 1 }, { path: 'data.password', change: 'changed', hidden: true }] }], unknown: [{ ...object('Job', 'seed'), side: 'after' }] };
const usual = (): Record<string, unknown> => ({
  'kustomize.folders': { folders: [{ id: 'f1', name: 'shop', problem: '' }, { id: 'f2', name: 'gone', problem: 'missing' }, { id: 'f3', name: '', problem: 'wide' }] },
  'kustomize.read': { problems: [], kustomizations: [
    { path: 'prod', file, role: 'overlay', uses: [{ path: 'base' }], usedBy: [], broken: false, problems: [] }, { path: 'far', file: 'far/kustomization.yaml', role: 'overlay', uses: [], usedBy: [], broken: true, problems: [{ code: 'remote', file: 'far/kustomization.yaml', field: 'resources', index: 0, name: 'https://git.test/base' }] },
    { path: 'base', file: 'base/kustomization.yaml', role: 'base', uses: [], usedBy: ['prod'], broken: false, problems: [] }] },
  'kustomize.entries': { problems: [], entries },
  'kustomize.result': { problems: [], objects: [object('Deployment', 'web', { file: 'base/web.yaml' }), object('Secret', 'login', { generated: true })] },
  'kustomize.steps': ({ field }: Input) => ({ problems: [], steps: [{ field: 'resources', index: 0, name: '../base', state: 'changes', added: [object('Deployment', 'web')] }, cpu, { field: 'images', index: 0, name: 'redis', state: 'nothing' }].filter(step => !field || step.field === field) }),
  'kustomize.object': { problems: [], object: { text: 'kind: Secret\ndata: {password: <hidden>}\n', hidden: 1, cut: false } },
});
let answers = usual();
const settle = (time = 20) => act(async () => { await vi.advanceTimersByTimeAsync(time); });
const open = vi.fn(), pickFolder = vi.fn<(setting: string) => Promise<string>>();
let settings: object = { open };
const listeners = new Set<() => void>(), connect = vi.fn();
let clusters: { readonly connections: readonly object[] } = { connections: [] };
const cluster = (key: string, state = 'connected', word = 'Connected') => ({ key, name: `kind-${key}`, identity: { visual: `conn:kubernetes/${key}`, name: `kind-${key}` }, labels: {}, state, word, role: state === 'connected' ? 'healthy' : 'stopped' });
const connections = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => clusters, connect };
const tellClusters = async (...next: readonly object[]) => { clusters = { connections: next }; act(() => { for (const listener of listeners) listener(); }); await settle(); };
const targets = new Map<string, unknown>();
vi.mocked(useResolvedResourceTarget).mockImplementation((({ route, enabled }: { route: { connection: string }; enabled: boolean }) => {
  if (!enabled) return {};
  const { connection } = route;
  if (!targets.has(connection)) targets.set(connection, { target: { route, provider: 'kubernetes', authority: 'a', type: 'k8s:/namespaces', scope: [] } });
  return { data: targets.get(connection) };
}) as never);
async function show(given: Record<string, string> = { folder: 'f1', path: 'prod' }) {
  const opened: unknown[] = [];
  let params = given;
  const view = () => <LinkProvider handler={{ hrefOf: () => '#', onOpen: target => { opened.push(target); } }}><MenuHost><Body context={{ plugin: 'kubernetes', settings, connections, route: { page: 'kustomize', params }, openPage: (target: unknown) => { opened.push(target); }, setParams: (next: typeof params) => { params = next; drawn.rerender(view()); } } as unknown as CustomPageContextV1} /></MenuHost></LinkProvider>;
  const drawn = render(view());
  await settle();
  return { opened, params: () => params };
}
/** The text of a part of the page as a person reads it: a kind stands apart from the name behind it, and a path is there once. */
function textIn(part: Element): string {
  const copy = part.cloneNode(true) as Element;
  for (const kind of copy.querySelectorAll('[data-ov-part="resource-ref"] > [data-ov-part="kind"]')) kind.append(' ');
  for (const painted of copy.querySelectorAll('[data-ov-full] > [aria-hidden]')) painted.remove();
  return copy.textContent.replaceAll('\u00a0', ' ');
}
const said = () => { const copy = document.body.cloneNode(true) as Element; for (const item of copy.querySelectorAll('[hidden], style')) item.remove(); return textIn(copy); };
const button = (name: string) => [...document.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent).startsWith(name));
const press = async (name: string) => { fireEvent.click(button(name)!); await settle(); };
const of = (action: string) => asked.filter(item => item.action === action).map(({ input }) => input);

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollIntoView = () => undefined;
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => {
  vi.useFakeTimers(); asked = []; answers = usual(); open.mockClear(); pickFolder.mockReset(); settings = { open }; clusters = { connections: [] }; connect.mockReset();
  call.mockImplementation(async ({ request: { action, input, route }, signal }) => {
    expect(route.connection === '').toBe(!action.startsWith('kustomize.live'));
    const given = valueToJSON(input!) as Input;
    asked.push({ action, input: given, signal });
    const found = answers[action], value: unknown = typeof found === 'function' ? await (found as (input: Input) => unknown)(given) : found;
    if (value instanceof Error) throw value;
    return jsonToValue(JSON.parse(JSON.stringify(value)) as Parameters<typeof jsonToValue>[0]);
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('lists the folders, opens none that is too wide or gone, and leads to the setting', async () => {
  const page = await show({});
  expect(said()).toMatch(/shop.*gone.*Missing.*\/.*Too wide/);
  expect([...document.querySelectorAll('a')].map(item => item.textContent)).toEqual(['shop']);
  fireEvent.click(document.querySelector('a')!);
  expect(page.opened).toEqual([{ page: 'kustomize', params: { folder: 'f1' } }]);
  await press('Add folder…');
  expect(open).toHaveBeenCalledOnce();
  cleanup();
  answers['kustomize.folders'] = { folders: [] };
  await show({});
  expect(said()).toContain('No folders');
  // The setting is in another window.
  answers['kustomize.folders'] = usual()['kustomize.folders'];
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(said()).toContain('shop');
});

it('counts what Kustomize refuses apart from what only this page does not render', async () => {
  await show();
  expect(said()).toContain('3 kustomizations');
  expect(said()).toContain('1+ not rendered');
  expect(said()).not.toContain('broken');
});

it('explains an entry when it is opened, and no other one', async () => {
  await show();
  expect(of('kustomize.steps')).toEqual([]);
  await press('cpu.yaml');
  expect(of('kustomize.steps')).toEqual([{ folder: 'f1', path: 'prod', field: 'patches', index: 0 }]);
  expect(said()).toContain('spec.template.spec.containers[web].resources.limits.cpu500m→1');
  expect(said()).toContain('data.password');
  expect(said()).toContain('Hidden');
  // Nobody can say what became of it, so it is not among those that were added.
  const seed = [...document.querySelectorAll('li')].find(item => textIn(item).includes('Job seed'))!;
  expect(seed.textContent).toContain('After');
  expect(seed.querySelector('[aria-label*="Unknown"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Added"]')).toBeNull();
  expect(said()).not.toContain('Changes nothing');
  await press('redis');
  expect(said()).toContain('Changes nothing');
});

it('counts what an entry adds, changes and removes', async () => {
  answers['kustomize.steps'] = { problems: [], steps: [{ field: 'images', index: 0, name: 'redis', state: 'changes', added: [object('Job', 'a'), object('Job', 'b')], removed: [object('Job', 'c'), object('Job', 'd'), object('Job', 'e')], more: 700 }] };
  await show();
  await press('Explain all');
  const row = document.querySelector('[aria-label^="Added"]')!.parentElement!;
  expect([...row.querySelectorAll('[aria-label^="Added"], [aria-label^="Removed"]')].map(item => item.textContent)).toEqual(['2', '3']);
  expect(row.textContent).toContain('+700 objects');
});

it('explains all of them, and stops when a person says so', async () => {
  let go: (() => void) | undefined;
  const steps = answers['kustomize.steps'] as (input: Input) => unknown;
  answers['kustomize.steps'] = async (input: Input) => { await new Promise<void>(done => { go = done; }); return steps(input); };
  await show();
  await press('Explain all');
  expect(said()).toContain('Explaining');
  await press('Stop');
  expect(asked.at(-1)?.signal?.aborted).toBe(true);
  expect(said()).not.toContain('Explaining');
  await press('Explain all');
  go!();
  await settle();
  expect(said()).toContain('Changes nothing');
  expect(button('Explain all')).toBeDefined();
});

it('says a state that it does not know as unknown, and never as no change', async () => {
  answers['kustomize.steps'] = { problems: [], steps: [{ field: 'images', index: 0, name: 'redis', state: 'later-word' }] };
  await show();
  await press('redis');
  expect(said()).toContain('Unknown');
  expect(said()).not.toContain('Changes nothing');
});

it('keeps the place, the entries that are open and the object on a refresh', async () => {
  const page = await show();
  await press('cpu.yaml');
  await press('Refresh');
  expect(button('cpu.yaml')?.getAttribute('aria-expanded')).toBe('true');
  expect(of('kustomize.steps')).toHaveLength(2);
  expect(of('kustomize.read')).toHaveLength(2);
  expect(page.params()).toEqual({ folder: 'f1', path: 'prod' });
});

it('sees that the files changed between the list and the answer', async () => {
  answers['kustomize.steps'] = { problems: [], steps: [{ ...cpu, name: 'memory.yaml' }] };
  await show();
  await press('cpu.yaml');
  expect(said()).toContain('Files changed');
  expect(said()).not.toContain('500m');
});

it('shows the YAML of an object, with how much of it is hidden', async () => {
  const page = await show({ folder: 'f1', path: 'prod', tab: 'objects' });
  const row = [...document.querySelectorAll('tr')].find(item => item.textContent.includes('login'))!;
  fireEvent.click(row.querySelector('td')!);
  await settle();
  expect(of('kustomize.object')).toEqual([{ folder: 'f1', path: 'prod', apiVersion: 'v1', kind: 'Secret', name: 'login', namespace: 'shop' }]);
  expect(document.querySelector('textarea')?.value).toContain('<hidden>');
  expect(said()).toContain('1 hidden');
  await press('Close');
  expect(page.params()).toEqual({ folder: 'f1', path: 'prod', tab: 'objects' });
});

it('says what it does not render, claims no number, and offers no entry that it cannot show', async () => {
  const problem = { code: 'remote', file: 'far/kustomization.yaml', field: 'resources', index: 0, name: 'https://git.test/base' };
  Object.assign(answers, { 'kustomize.entries': { problems: [problem] }, 'kustomize.result': { problems: [problem] } });
  await show({ folder: 'f1', path: 'far' });
  expect(said()).toContain('Remote base · resources 1');
  expect(said().match(/far\/kustomization\.yaml/g)).toHaveLength(1);
  expect(button('Show entry')).toBeUndefined();
  expect(said()).not.toContain('No entries');
  expect([...document.querySelectorAll('[role="tab"]')].map(item => item.textContent)).toEqual(['Entries', 'Objects']);
});

it('waits while others are before it, and asks for nothing that nobody looks at', async () => {
  let busy = true;
  answers['kustomize.result'] = () => busy ? { problems: [{ code: 'busy', file: '.', index: 0 }] } : (usual()['kustomize.result']);
  await show({ folder: 'f1', path: 'prod', tab: 'objects' });
  await settle(4000);
  expect(said()).not.toContain('Unknown');
  expect(of('kustomize.result').length).toBeGreaterThan(2);
  busy = false;
  await settle(2000);
  expect(said()).toContain('login');
  const before = of('kustomize.result').length;
  cleanup();
  await settle(10_000);
  expect(of('kustomize.result')).toHaveLength(before);
});

it('says why a folder cannot be read, and where the list was cut', async () => {
  answers['kustomize.read'] = { problems: [{ code: 'time', file: '.', index: 0 }] };
  await show();
  expect(said()).toContain('Took too long');
  answers['kustomize.read'] = { ...usual()['kustomize.read'] as object, cut: true };
  await press('Retry');
  expect(said()).toContain('First 3');
  expect(said()).toContain('3+ kustomizations');
  cleanup();
  answers['kustomize.read'] = { problems: [] };
  await show();
  expect(said()).toContain('No kustomizations');
  cleanup();
  await show({ folder: 'f2' });
  expect(said()).toContain('Missing');
  expect(of('kustomize.read').some(({ folder }) => folder === 'f2')).toBe(false);
  cleanup();
  await show({ folder: 'f9' });
  expect(said()).toContain('Folder removed');
});

it('shows a component as what others use, and asks for no result of it', async () => {
  const read = answers['kustomize.read'] as { kustomizations: object[] };
  answers['kustomize.read'] = { ...read, kustomizations: [...read.kustomizations, { path: 'tls', file: 'tls/kustomization.yaml', role: 'component', uses: [], usedBy: ['prod', 'far'], broken: false, problems: [] }] };
  const page = await show({ folder: 'f1', path: 'tls' });
  expect(said()).toContain('Used by 2');
  expect(document.querySelector('[role="alert"], [role="tab"]')).toBeNull();
  expect(asked.map(({ action }) => action)).toEqual(['kustomize.folders', 'kustomize.read']);
  fireEvent.click([...document.querySelectorAll('a')].find(item => item.textContent === 'prod')!);
  expect(page.opened).toEqual([{ page: 'kustomize', params: { folder: 'f1', path: 'prod' } }]);
});

it('blames no entry for the fault of a base', async () => {
  const problem = { code: 'target', file: 'base/kustomization.yaml', field: 'patches', index: 0 };
  answers['kustomize.result'] = { problems: [problem] };
  await show();
  expect(said().match(/No match/g)).toHaveLength(1);
  expect(said()).toContain('base/kustomization.yaml');
  expect(button('Show entry')).toBeUndefined();
});

it('says that a part of the folder was not read', async () => {
  answers['kustomize.read'] = { ...usual()['kustomize.read'] as object, problems: [{ code: 'unreadable', file: 'payments', index: 0 }] };
  await show();
  expect(said()).toContain('1 folder not read');
  expect(said()).toMatch(/payments.*No access/);
});

it('opens nothing else when the one that was asked for is gone', async () => {
  await show({ folder: 'f1', path: 'renamed' });
  expect(said()).toContain('Not in this folder');
  expect(asked.map(({ action }) => action)).toEqual(['kustomize.folders', 'kustomize.read']);
  cleanup();
  answers['kustomize.read'] = { ...usual()['kustomize.read'] as object, cut: true };
  await show({ folder: 'f1', path: 'renamed' });
  expect(said()).toContain('Not seen');
});

it('says why all of them could not be explained, and asks for one again when it is closed', async () => {
  const steps = answers['kustomize.steps'];
  answers['kustomize.steps'] = { problems: [{ code: 'time', file, index: 0 }] };
  await show();
  await press('Explain all');
  expect(said()).toContain('Took too long');
  answers['kustomize.steps'] = { problems: [], steps: [{ ...cpu, state: 'alone', before: true, changed: [] }] };
  await press('Explain all');
  expect(said()).toContain('With earlier entriesNothing alone');
  expect(said()).not.toContain('Took too long');
  answers['kustomize.steps'] = steps;
  await press('Check again');
  expect(said()).toContain('500m');
});

it('keeps the page when a later look at the folders fails', async () => {
  await show();
  await press('cpu.yaml');
  answers['kustomize.folders'] = new Error('no');
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(said()).toContain('500m');
});

const differs = { added: [object('Ingress', 'web')], removed: [], same: 9, unknown: [{ ...object('Job', 'seed'), side: 'before' }],
  changed: [{ ...object('Deployment', 'web'), was: { ...object('Deployment', 'web'), namespace: 'stage' }, fields: [{ path: 'spec.replicas', change: 'changed', hidden: false, from: 1, to: 5 }, { path: 'data.password', change: 'changed', hidden: true }] }, { ...object('StatefulSet', 'db'), renamed: true, fields: [] }] };
const compare = { folder: 'f1', view: 'compare', path: 'base', to: 'prod' };
/** The row that says these words, or that begins an object: `Ingress/web`. */
const isAbout = (item: Element, words: string) => { const [, kind, , name] = item.querySelector('[data-object]')?.getAttribute('data-object')?.split(' ') ?? []; return `${kind}/${name}` === words || textIn(item).includes(words); };
const row = (words: string) => [...document.querySelectorAll('tr')].find(item => isAbout(item, words))!;

/** The list of what a kustomization is compared with, open. */
const others = () => { fireEvent.click(document.querySelector('button[aria-label^="With"]')!, { detail: 1 }); return [...document.querySelectorAll('[role="option"]')]; };
const choose = (label: string) => { fireEvent.click(others().find(item => item.textContent.includes(label))!); };

it('compares two only when both are chosen, and can swap them', async () => {
  answers['kustomize.compare'] = { problems: [], change: differs };
  const page = await show();
  await press('Compare…');
  expect(page.params()).toEqual({ folder: 'f1', view: 'compare', path: 'prod' });
  expect(said()).toContain('Choose two overlays');
  expect(of('kustomize.compare')).toEqual([]);
  choose('base');
  await settle();
  expect(of('kustomize.compare')).toEqual([{ folder: 'f1', path: 'prod', to: 'base' }]);
  await press('Swap');
  expect(page.params()).toEqual({ folder: 'f1', view: 'compare', path: 'base', to: 'prod' });
  expect(of('kustomize.compare').at(-1)).toEqual({ folder: 'f1', path: 'base', to: 'prod' });
  cleanup();
  // One with itself is no comparison, and one that is gone is not chosen.
  for (const [to, word] of [['base', 'Choose two overlays'], ['gone', 'Not in this folder']]) { await show({ ...compare, to }); expect(said()).toContain(word); cleanup(); }
  expect(of('kustomize.compare')).toHaveLength(2);
});

it('says what a choice is beside a base and a cluster alone, and not again on every overlay', async () => {
  clusters = { connections: [cluster('a')] };
  await show({ folder: 'f1', view: 'compare', path: 'gone' });
  const offered = others().map(item => item.textContent);
  expect(offered.filter(words => words.includes('Overlay'))).toEqual([]);
  expect(offered.find(words => words.startsWith('base'))).toContain('Bases');
  expect(offered.find(words => words.includes('kind-a'))).toContain('Cluster');
  expect(offered.some(words => words.trim() === 'prod')).toBe(true);
});

it('says each field with both values, and an object that nobody knows apart', async () => {
  answers['kustomize.compare'] = { problems: [], change: differs };
  await show(compare);
  expect(said()).toContain('9 same');
  expect(row('spec.replicas').textContent).toMatch(/spec\.replicas1\s*5/);
  expect(row('data.password').textContent).toMatch(/Hidden.*Hidden/);
  expect(row('Deployment/web').textContent).toContain('stage/web');
  expect(row('StatefulSet/db').textContent).toContain('New name');
  expect(row('Ingress/web').textContent).toMatch(/–Only here$/);
  const seed = row('Job/seed');
  expect(seed.querySelector('[aria-label="Added"], [aria-label="Removed"]')).toBeNull();
  const [here, there] = [...seed.querySelectorAll('td')].slice(-2);
  expect(here.textContent).toBe('Here');
  expect(there.textContent).toContain('Unknown');
});

it('opens the YAML of an object in both, each under the name it has there', async () => {
  answers['kustomize.compare'] = { problems: [], change: differs };
  answers['kustomize.object'] = ({ path }: Input) => ({ problems: [], object: { text: `${path as string}\n`, hidden: 0, cut: false } });
  await show(compare);
  fireEvent.click(row('spec.replicas').querySelector('td')!);
  await settle();
  expect(of('kustomize.object').map(({ path, namespace }) => [path, namespace])).toEqual([['base', 'stage'], ['prod', 'shop']]);
  expect(document.querySelector('textarea')?.value).toBe('base\n=>prod\n');
  fireEvent.click(row('Ingress/web').querySelector('td')!);
  await settle();
  expect(of('kustomize.object')).toHaveLength(3);
  expect(document.querySelector('textarea')?.value).toBe('prod\n');
});

it('claims no difference and no sameness when one of the two has no result', async () => {
  answers['kustomize.compare'] = { problems: [{ code: 'remote', file, field: 'resources', index: 0, name: 'https://git.test/base' }], change: { same: 4 } };
  const page = await show(compare);
  expect(said()).toContain('Unknown');
  expect(said()).toContain('Remote base');
  expect(said()).toContain('prod · Remote base');
  expect(said()).not.toMatch(/No differences|\d same/);
  await press('Open');
  expect(page.params()).toEqual({ folder: 'f1', path: 'prod' });
  cleanup();
  answers['kustomize.compare'] = { problems: [] };
  await show(compare);
  expect(said()).toContain('Answer not verified');
  expect(said()).not.toContain('No differences');
});

it('tells no difference from another order, and stops when a person says so', async () => {
  answers['kustomize.compare'] = { problems: [], change: { same: 3 } };
  await show(compare);
  expect(said()).toContain('No differences');
  cleanup();
  answers['kustomize.compare'] = { problems: [], change: { same: 3, order: true } };
  await show(compare);
  expect(said()).toContain('Other order');
  expect(said()).not.toContain('No differences');
  cleanup();
  answers['kustomize.compare'] = { problems: [], change: { same: 0, unknown: [{ ...object('Job', 'seed'), side: 'after' }] } };
  await show(compare);
  expect(said()).not.toContain('No differences');
  cleanup();
  answers['kustomize.compare'] = () => new Promise(() => undefined);
  await show(compare);
  await press('Stop');
  expect(asked.at(-1)?.signal?.aborted).toBe(true);
  expect(said()).toContain('Stopped');
  answers['kustomize.compare'] = { problems: [], change: { same: 3 } };
  await press('Retry');
  expect(said()).toContain('No differences');
});

it('says a namespace that all have in common once, and never calls those the same', async () => {
  const moved = (kind: string, fields: object[] = []) => ({ ...object(kind, 'web'), was: { ...object(kind, 'web'), namespace: 'stage' }, fields: [{ path: 'metadata.namespace', change: 'changed', hidden: false, from: 'stage', to: 'shop' }, ...fields] });
  answers['kustomize.compare'] = { problems: [], change: { same: 0, changed: [moved('Service'), moved('Deployment')] } };
  await show(compare);
  expect(said()).toContain('Namespacestage→shop· 2 objects');
  expect(said()).toContain('2 same but for namespace');
  expect(said()).toContain('0 same');
  expect(said()).not.toMatch(/No differences|metadata\.namespace/);
});

it('says that a hidden value differs where both texts are the same', async () => {
  answers['kustomize.compare'] = { problems: [], change: { same: 0, changed: [{ ...object('Secret', 'login'), fields: [{ path: 'data.password', change: 'changed', hidden: true }] }, { ...object('Service', 'web'), fields: [{ path: 'spec.type', change: 'changed', hidden: false, from: 'a', to: 'b' }] }] } };
  await show(compare);
  fireEvent.click(row('Secret/login').querySelector('td')!);
  await settle();
  expect(said()).toContain('Hidden value differs');
  fireEvent.click(row('Service/web').querySelector('td')!);
  await settle();
  expect(said()).not.toContain('Hidden value differs');
});

it('opens the right one of two that have one name', async () => {
  const twin = (at: number) => ({ ...object('Secret', 'login-<hidden>'), file: 'base/all.yaml', at });
  answers['kustomize.compare'] = { problems: [], change: { same: 0, added: [twin(1), twin(2)] } };
  await show(compare);
  fireEvent.click([...document.querySelectorAll('tr')].filter(item => item.textContent.includes('login'))[1].querySelector('td')!);
  await settle();
  expect(of('kustomize.object')).toMatchObject([{ path: 'prod', file: 'base/all.yaml', at: 2 }]);
});

it('says the fault of a base that both use once, for both', async () => {
  const problem = { code: 'target', file: 'base/kustomization.yaml', field: 'patches', index: 0 };
  answers['kustomize.compare'] = { problems: [problem, problem] };
  await show(compare);
  expect(said().match(/No match/g)).toHaveLength(1);
  expect(said()).toContain('base, prod · No match');
});

it('stops a refresh and keeps what it had, and never says that one is gone from a folder it did not read whole', async () => {
  answers['kustomize.compare'] = { problems: [], change: differs };
  await show(compare);
  answers['kustomize.compare'] = () => new Promise(() => undefined);
  await press('Refresh');
  await press('Stop');
  expect(asked.findLast(({ action }) => action === 'kustomize.compare')?.signal?.aborted).toBe(true);
  expect(said()).toContain('9 same');
  expect(said()).toContain('Stopped');
  cleanup();
  answers['kustomize.read'] = { ...usual()['kustomize.read'] as object, cut: true };
  await show({ ...compare, to: 'beyond' });
  expect(said()).toContain('Not seen');
  cleanup();
  answers['kustomize.read'] = { ...usual()['kustomize.read'] as object, problems: [{ code: 'unreadable', file: 'payments', index: 0 }] };
  await show({ folder: 'f1', path: 'payments/app' });
  expect(said()).toContain('Not seen');
});

it('asks for a folder in the dialog of the window, and says what came of it', async () => {
  settings = { open, pickFolder };
  answers['kustomize.folders'] = { folders: [] };
  await show({});
  for (const [answer, word] of [['cancelled', undefined], ['saved', 'Added after a restart'], ['there', 'Already added'], ['failed', 'Not added'], ['busy', 'Another dialog is open']] as const) {
    pickFolder.mockResolvedValueOnce(answer);
    await press('Add folder…');
    for (const said_ of ['Added after a restart', 'Already added', 'Not added', 'Another dialog is open']) expect(said().includes(said_)).toBe(said_ === word);
  }
  expect(open).not.toHaveBeenCalled();
  answers['kustomize.folders'] = usual()['kustomize.folders'];
  pickFolder.mockResolvedValueOnce('added');
  await press('Add folder…');
  expect(pickFolder).toHaveBeenLastCalledWith('kustomize_folders');
  expect(said()).toContain('shop');
  expect(said()).not.toContain('Not added');
  // A browser has no such dialog.
  pickFolder.mockResolvedValueOnce('unavailable');
  await press('Add folder…');
  expect(open).toHaveBeenCalledOnce();
});

it('marks one that fails once it was opened, and forgets it when the files are read again', async () => {
  const fault = { code: 'target', file, field: 'patches', index: 0 };
  answers['kustomize.result'] = ({ path }: Input) => path === 'prod' ? { problems: [fault] } : usual()['kustomize.result'];
  await show();
  const marks = () => document.querySelectorAll('[role="treeitem"] [aria-label="Broken"], [role="treeitem"][aria-label*="Broken"]').length + (/\d\+? broken/.test(said()) ? 1 : 0);
  expect(said()).toContain('1+ broken');
  fireEvent.click([...document.querySelectorAll('[role="treeitem"]')].find(item => item.textContent.startsWith('base'))!);
  await settle();
  expect(marks()).toBeGreaterThan(0);
  // Every one was built or cannot be.
  expect(said()).toContain('1 broken');
  answers['kustomize.result'] = usual()['kustomize.result'];
  await press('Refresh');
  expect(said()).not.toContain('broken');
});

it('opens the YAML of a row from the keyboard', async () => {
  const page = await show({ folder: 'f1', path: 'prod', tab: 'objects' }), name = [...document.querySelectorAll('td button')].find(item => item.textContent === 'login') as HTMLButtonElement;
  name.focus();
  expect(document.activeElement).toBe(name);
  await press('login');
  expect(page.params()).toMatchObject({ object: expect.stringContaining('login') as string });
  cleanup();
  answers['kustomize.compare'] = { problems: [], change: differs };
  await show(compare);
  fireEvent.click(row('Ingress/web').querySelector('button')!);
  await settle();
  expect(of('kustomize.object').at(-1)).toMatchObject({ kind: 'Ingress' });
});

const inCluster = { folder: 'f1', view: 'compare', path: 'prod', cluster: 'a' };
const liveOf = (more: object = {}) => ({ problems: [], live: { matches: 4, objects: [
  { ...object('Service', 'shut'), state: 'denied', fields: [] }, { ...object('Deployment', 'web'), state: 'differs', owner: 'Flux shop', renamed: true, fields: [{ path: 'spec.replicas', change: 'changed', hidden: false, from: '5', to: '3' }, { path: 'data.password', change: 'changed', hidden: true }] },
  { ...object('Service', 'new'), state: 'absent', fields: [] }, { ...object('ConfigMap', 'settings'), generated: true, state: 'newName', fields: [] }, { ...object('Job', 'odd'), state: 'later-word', fields: [] },
], ...more } });

it('compares with a cluster that a person chooses, and offers only connected ones', async () => {
  clusters = { connections: [cluster('a'), cluster('b', 'disconnected', 'Disconnected')] };
  answers['kustomize.live'] = liveOf();
  const page = await show({ folder: 'f1', view: 'compare', path: 'prod' }), offered = others();
  expect(offered.map(item => item.textContent).join()).toContain('kind-a');
  expect(offered.map(item => item.textContent).join()).not.toContain('kind-b');
  const own = offered.find(item => item.textContent.includes('kind-a'))!;
  expect(own.querySelector('[data-ov-part="avatar"]')).not.toBeNull();
  expect(of('kustomize.live')).toEqual([]);
  fireEvent.click(own);
  await settle();
  expect(page.params()).toEqual(inCluster);
  expect(of('kustomize.live')).toEqual([{ folder: 'f1', path: 'prod' }]);
  expect(said()).toContain('4 match');
  expect(row('spec.replicas').textContent).toMatch(/5\s*3$/);
  expect(said()).toContain('Flux shop');
  expect(row('data.password').textContent).toMatch(/Hidden.*Hidden/);
  expect(row('Service/new').textContent).toMatch(/Here\s*Not there$/);
  expect(row('ConfigMap/settings').textContent).toContain('New name');
  expect(row('Service/shut').textContent).toMatch(/Here.*Unknown.*No access/);
  expect(row('Job/odd').textContent).toMatch(/Here.*Unknown/);
  expect(said()).not.toMatch(/Matches the files|No differences|Removed/);
});

it('says what only the cluster has, and by whom, and counts that as a difference', async () => {
  clusters = { connections: [cluster('a')] };
  const extra = { ...object('Pod', 'web'), state: 'differs', fields: [{ path: 'spec.containers[miner]', change: 'onlyLive', hidden: true, by: 'kubectl-edit' }, { path: 'metadata.labels.team', change: 'onlyLive', hidden: false, to: 'x' }] };
  answers['kustomize.live'] = liveOf({ objects: [extra, { ...object('Thing', 'it'), state: 'differs', fields: [{ path: 'spec', change: 'more', hidden: true }] }] });
  await show(inCluster);
  expect(row('spec.containers[miner]').textContent).toMatch(/–\s*Only in the cluster\s*Last by kubectl-edit$/);
  expect(row('metadata.labels.team').textContent).toMatch(/–\s*Only in the cluster: x$/);
  expect(row('Thing/it').textContent).toMatch(/–\s*Only in the cluster$/);
  expect(document.querySelector('[role="img"][aria-label*="2"], [aria-label^="2 "]')).not.toBeNull();
  expect(said()).not.toMatch(/Matches the files|Hidden/);
});

it('tells what an apply removes from what it leaves, and a field that is none', async () => {
  clusters = { connections: [cluster('a')] };
  answers['kustomize.live'] = liveOf({ objects: [{ ...object('ConfigMap', 'a'), state: 'differs', fields: [{ path: 'data.old', change: 'goes', hidden: true, by: 'kubectl' }, { path: 'spec.replica', change: 'unknown', hidden: true }] }, { ...object('ConfigMap', 'b'), state: 'differs', fields: [{ path: 'data.hand', change: 'onlyLive', hidden: true, unsure: true }, { path: 'data.theirs', change: 'kept', hidden: true, by: 'flux' }] }, { ...object('ConfigMap', 'c'), state: 'unchecked', fields: [] }] });
  await show(inCluster);
  expect(row('data.old').textContent).toMatch(/–\s*Removed by apply\s*Last by kubectl$/);
  expect(row('spec.replica').textContent).toMatch(/Here\s*Unknown field$/);
  expect(row('data.theirs').textContent).toMatch(/–\s*Kept · applied by flux$/);
  expect(row('data.hand').querySelector('[aria-label*="Unknown"]')).not.toBeNull();
  expect(row('data.old').querySelector('[aria-label*="Unknown"]')).toBeNull();
  expect(row('ConfigMap/c').textContent).toContain('Fields not checked');
});

it('says a match only when all was looked at', async () => {
  clusters = { connections: [cluster('a')] };
  answers['kustomize.live'] = liveOf({ objects: [] });
  await show(inCluster);
  expect(said()).toContain('Matches the files');
  cleanup();
  answers['kustomize.live'] = liveOf({ objects: [], more: 3 });
  await show(inCluster);
  expect(said()).toContain('First 4');
  expect(said()).not.toContain('Matches the files');
  cleanup();
  answers['kustomize.live'] = { problems: [{ code: 'remote', file, index: 0 }] };
  await show(inCluster);
  expect(said()).toContain('Remote base');
  expect(said()).not.toMatch(/match/i);
});

it('never connects by itself, and reads once the person did', async () => {
  clusters = { connections: [cluster('a', 'disconnected', 'Disconnected')] };
  answers['kustomize.live'] = liveOf();
  await show(inCluster);
  await settle(5000);
  expect(connect).not.toHaveBeenCalled();
  expect(of('kustomize.live')).toEqual([]);
  expect(said()).toMatch(/Disconnected.*Not read/);
  connect.mockResolvedValue({ ok: true });
  await press('Connect');
  expect(connect).toHaveBeenCalledWith('a');
  await tellClusters(cluster('a'));
  expect(of('kustomize.live')).toHaveLength(1);
  // What was read stays with its age, and is read again when the cluster is back.
  await tellClusters(cluster('a', 'unreachable', 'Not responding'));
  expect(said()).toMatch(/Not responding.*Read .* ago/);
  expect(said()).toContain('4 match');
  await tellClusters(cluster('a'));
  expect(of('kustomize.live')).toHaveLength(2);
  expect(said()).not.toContain('ago');
  // Who lost the login sees nothing of it.
  await tellClusters(cluster('a', 'unauthorized', 'Needs sign-in'));
  expect(said()).not.toContain('4 match');
  await tellClusters();
  expect(said()).toContain('Cluster not listed');
});

it('asks for the namespace of objects that name none, and guesses none', async () => {
  clusters = { connections: [cluster('a')] };
  answers['kustomize.live'] = ({ home }: Input) => home ? liveOf() : { problems: [], live: { objects: [], matches: 0, homeless: 2, namespaces: ['app', 'shop'] } };
  const page = await show(inCluster);
  expect(said()).toContain('Namespace for 2 objects');
  expect(said()).not.toMatch(/match|No objects/i);
  fireEvent.change(document.querySelector('select[aria-label="Namespace"]')!, { target: { value: 'shop' } });
  await settle();
  expect(page.params()).toEqual({ ...inCluster, home: 'shop' });
  expect(of('kustomize.live').at(-1)).toEqual({ folder: 'f1', path: 'prod', home: 'shop' });
  answers['kustomize.object'] = { problems: [], object: { text: 'files', hidden: 0, cut: false } };
  answers['kustomize.live.object'] = { problems: [], object: { text: 'live', hidden: 0, defaults: 12, cut: false } };
  fireEvent.click(row('spec.replicas').querySelector('td')!);
  await settle();
  expect(said()).toContain('12 defaults left out');
  expect(document.querySelector('textarea')?.value).toBe('files=>live');
  expect(of('kustomize.live.object')).toMatchObject([{ kind: 'Deployment', home: 'shop' }]);
  fireEvent.click(row('Service/new').querySelector('td')!);
  await settle();
  expect(document.querySelector('textarea')?.value).toBe('files');
  expect(of('kustomize.live.object')).toHaveLength(1);
});

it('says a hidden value only on the side that has one', async () => {
  answers['kustomize.compare'] = { problems: [], change: { same: 0, changed: [{ ...object('Service', 'web'), fields: [{ path: 'metadata.annotations.owner', change: 'added', hidden: true }, { path: 'metadata.annotations.note', change: 'removed', hidden: true }] }] } };
  await show(compare);
  const cells = (words: string) => [...row(words).querySelectorAll('td')].slice(-2).map(cell => cell.textContent);
  expect(cells('annotations.owner')).toEqual(['–', 'Hidden']);
  expect(cells('annotations.note')).toEqual(['Hidden', '–']);
});

it('gives the focus back to the row when the YAML is closed', async () => {
  answers['kustomize.compare'] = { problems: [], change: differs };
  await show(compare);
  fireEvent.click(row('Ingress/web').querySelector('button')!);
  await settle();
  await press('Close');
  expect(document.activeElement?.textContent).toBe('web');
});
