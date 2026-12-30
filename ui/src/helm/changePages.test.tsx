import type * as kit from '@omniviewdev/kit';
import { LinkProvider, MenuHost, ThemeProvider, VisualSourceProvider } from '@omniviewdev/kit';
import type { CustomPageContextV1, StopRunResultV1, StopRunTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { tellBody } from '@omniviewdev/runtime/ui/testing';
import { callAction, jsonToValue, runAction, valueToJSON, type ActionOutcome, type DataState, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v2';
import { cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


import definitions from './answers/definitions.json';
import * as installs from './answers/install';
import installed from './answers/installs.json';
import gone from './answers/uninstalls.json';
import * as answers from './answers/rollback';
import runs from './answers/runs.json';
import * as upgrades from './answers/upgrade';
import real from './answers/upgrades.json';
import { pressChart } from './charts/pressed';
import { dropDraft, keepDraft } from './drafts';
import { helmPages } from './contribution';
import { send } from './operate';
import { installPlanOf, recoveryPlanOf, rollbackPlanOf, runOf, uninstallPlanOf, upgradePlanOf } from './operations';
import type { ReleaseBinding } from './releases';
import { act, endLast, textIn } from './testing';
import { useRelease } from './useRelease';
import { lossIn, movedBetween, titleIn } from './views/operations';
import { clock } from './views/words';

// What a person reads and can do in each state of a rollback, an upgrade, an install, an uninstall, a run and a recovery. The host is a double: what it was asked is kept, and it answers what a test tells it to.

/** The visuals that a page asked the window to follow. */
const looked = vi.hoisted((): string[] => []);
/** The pictures of the window's store by key. A record has one under `res:`, which goes with it. */
const logos = new Map<string, kit.TileVisual>();
const visuals: kit.VisualSource = {
  get: key => logos.get(key.startsWith('res:') ? (fake.rows[DETAIL] as readonly unknown[] | undefined)?.length ? 'res:' : '' : key),
  subscribe: (_, listener) => { fake.listeners.add(listener); return () => { fake.listeners.delete(listener); }; },
};
const fake = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, state: {} as Record<string, unknown>, connection: 'connected', pressed: 0, cluster: 0, version: 1, unreached: undefined as Error | undefined, /** The host is from before its editor could write only what is chosen. */ old: false, /** What the open Pod of a run says of itself. */ pod: undefined as 'there' | 'gone' | undefined, /** The route names a connection that the list does not hold. */ gone: undefined as string | undefined, /** How the host stops a run for a page. One that is older does not. */ stopRun: undefined as ((target: StopRunTargetV1) => Promise<StopRunResultV1>) | undefined, /** The forms that the page says hold typed text. */ unsaved: new Set<string>(), /** What the host keeps of drafts, by form and place, and the place: the page and address that was gone to, which the page's own `setParams` does not leave. */ drafts: new Map<string, unknown>(), place: '', /** What a page asked of the reach of its plan, and the answer. */ asked: [] as unknown[], affected: undefined as unknown, listeners: new Set<() => void>() }));
vi.mock('@omniviewdev/runtime/ui/v2', async original => {
  const { useMemo, useState, useSyncExternalStore } = await import('react');
  const follow = (listener: () => void) => { fake.listeners.add(listener); return () => { fake.listeners.delete(listener); }; };
  return {
    ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(),
    callAction: vi.fn(), runAction: vi.fn(),
    // A host that keeps drafts: by the form's title and the place, while one differs from what the form opens with, also while the form is not drawn.
    useDraft: <T,>(title: string, initial: T) => {
      const [opening] = useState(initial);
      const [, draw] = useState(0);
      const key = `${title} ${fake.place}`;
      const read = () => (fake.drafts.has(key) ? (fake.drafts.get(key) as T) : opening);
      const keep = (next: T) => {
        if (JSON.stringify(next) === JSON.stringify(opening)) fake.drafts.delete(key); else fake.drafts.set(key, next);
        if (fake.drafts.has(key)) fake.unsaved.add(title); else fake.unsaved.delete(title);
        draw(count => count + 1);
      };
      return [read(), (next: T | ((previous: T) => T)) => { keep(typeof next === 'function' ? (next as (previous: T) => T)(read()) : next); }, () => { keep(opening); }] as const;
    },
    useWatchedVisual: (key?: string) => { if (key && looked.at(-1) !== key) looked.push(key); },
    useResolvedResourceTarget: ({ enabled, type, scope }: { readonly enabled?: boolean; readonly type: string; readonly scope?: unknown }) => {
      const key = JSON.stringify(scope);
      const data = useMemo(() => enabled ? { targetId: 'one', target: { route: { connection: 'work' }, provider: 'kubernetes', authority: `a${fake.cluster}`, type, scope: JSON.parse(key) as unknown, representation: '' } } : undefined, [enabled, type, key]);
      return fake.unreached ? { data: undefined, error: fake.unreached } : { data, error: null };
    },
    useBinding(binding: ReleaseBinding | undefined) {
      useSyncExternalStore(follow, () => fake.version);
      if (!binding) return { data: undefined, generation: 0, state: { phase: 'idle' }, refresh: async () => undefined };
      const asks = (binding as unknown as { readonly action?: string; readonly params?: unknown }).action;
      if (asks === 'helm.release.affected') { fake.asked.push(binding); return { data: fake.affected, generation: 1, refresh: async () => undefined, state: { phase: fake.affected ? 'ready' : 'loading' } }; }
      const { representation: format = '', type } = binding, representation = type === 'helm:charts' ? 'charts' : format;
      return { data: fake.rows[representation], generation: fake.version, refresh: async () => undefined, state: { phase: 'ready', coverage: 'complete', freshness: 'live', source: { owner: 'kubernetes', key: representation }, asOf: Date.now(), ...fake.state[representation] as Partial<DataState> } };
    },
    useConnectionReadiness() {
      useSyncExternalStore(follow, () => fake.version);
      return { phase: fake.connection, connect: async () => undefined, retryByPress: async () => { fake.pressed += 1; }, connection: { name: 'work', data: { namespace: 'shop' } }, retry: async () => undefined };
    },
  };
});
// The kit tests its editor. Here it is a field of the same name that says what is typed.
vi.mock('@omniviewdev/kit', async original => ({
  ...await original<typeof kit>(),
  CodeEditor: Object.defineProperty(({ value, onChange, accessibleLabel, readOnly, schema, markers, suggestions }: kit.CodeEditorProps) => <textarea data-suggestions={suggestions} data-markers={JSON.stringify(markers ?? [])} data-schema={schema && JSON.stringify(schema)} aria-label={accessibleLabel} readOnly={readOnly} value={value} onChange={({ target }) => { onChange?.(target.value); }} />, 'supportsChosenSuggestions', { get: () => fake.old ? undefined : true }),
}));
vi.mock('./host', async original => ({ ...await original<typeof import('./host')>(), useChosenConnection: () => fake.gone ? { chosen: undefined, named: undefined, unchosen: fake.gone, pending: false } : { chosen: { id: 'work' }, named: 'work', pending: false }, useRecordOpen: () => undefined }));

const call = vi.mocked(callAction), start = vi.mocked(runAction);
const pages = helmPages(() => ({ objectTarget: ({ kind, name }) => kind === 'Job' || kind === 'Deployment' ? { page: kind.toLowerCase(), params: { name } } : undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), ({ draw }) => fake.pod ? draw({ state: fake.pod, warnings: [], eventsDenied: false }) : null, () => null);
const DETAIL = 'helm.release.detail', RUN = 'helm.run';

const record = (type: string, body: { readonly metadata: typeof answers.release }): HostRecord => ({
  key: `row:${type}`, addressKey: `address:${type}`, targetId: 'one', route: { connection: 'work' },
  record: { reference: { address: { provider: 'kubernetes', authority: `a${fake.cluster}`, type, id: body.metadata.name, scope: [{ dimension: 'namespace', value: body.metadata.namespace }] } }, coverage: { kind: 'complete', paths: [] }, representation: { id: type, revision: '1' }, ...tellBody(jsonToValue(body)) },
});
const deliver = () => { fake.version += 1; for (const listener of fake.listeners) listener(); };
const tell = (what: string, body: { readonly metadata: typeof answers.release } | undefined, state?: Partial<DataState>) => act(async () => {
  if (body) fake.rows[what] = [record(what === RUN ? 'helm:runs' : 'helm:releases', body)];
  fake.state[what] = state;
  deliver();
});
const told = { loaded: true, failed: false, connections: [{ key: 'work', name: 'work', labels: {}, state: 'connected', word: 'Connected', role: 'healthy' }] }, connections = { subscribe: () => () => undefined, getSnapshot: () => told };
/** The page as it stands in a tab: its parameters change, and other pages are only asked for. */
/** The addresses that the host was asked to open. */
const external = vi.fn(async (_address: string) => ({ ok: true as const }));
async function show(page: keyof typeof pages, more: Record<string, string> = {}) {
  own = page !== 'helm-release' && page !== 'helm-releases';
  const opened: { readonly page: string; readonly params?: Readonly<Record<string, string>> | undefined }[] = [];
  let params: Readonly<Record<string, string>> = { ...answers.release, ...more };
  const goneTo = () => {
    const { step: _, sheet: __, object: ___, hook: ____, ...address } = params;
    fake.place = `${page} ${JSON.stringify(address)}`;
  };
  goneTo();
  const { Body } = pages[page];
  const view = () => <ThemeProvider themeId="void"><VisualSourceProvider source={visuals}><LinkProvider handler={{ hrefOf: () => '#', onOpen: () => undefined, external }}><MenuHost><Body context={{ plugin: 'kubernetes', connections, route: { page, connection: 'work', params }, openPage: (target: (typeof opened)[number]) => { opened.push(target); }, setParams: (next: typeof params) => { params = next; drawn?.rerender(view()); }, ...(fake.stopRun && { stopRun: fake.stopRun }) } as unknown as CustomPageContextV1} /></MenuHost></LinkProvider></VisualSourceProvider></ThemeProvider>;
  let drawn: ReturnType<typeof render> | undefined = undefined;
  drawn = render(view());
  // A page can change its address as soon as it is drawn.
  drawn.rerender(view());
  await settle();
  /** What Back and Forward do: the same page with other parameters. */
  const rerun = async (next: Record<string, string>) => { params = { ...params, ...next }; goneTo(); drawn.rerender(view()); await settle(); };
  return { opened, params: () => params, rerun, unmount: drawn.unmount };
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });
/** Lives through each second. */
const through = (time: number) => act(async () => { await vi.advanceTimersByTimeAsync(time); });
/** Some minutes later. The clock of a page moves each second and draws it then, so only the last half minute is lived through. */
const later = (time: number) => act(async () => {
  const lived = Math.min(time, 31_000);
  vi.setSystemTime(Date.now() + time - lived);
  await vi.advanceTimersByTimeAsync(lived);
});
/** What is drawn of a part of the page. Descriptions for a screen reader are hidden. */
function drawnIn(part: Element | null) {
  const copy = part?.cloneNode(true) as Element | undefined;
  for (const item of copy?.querySelectorAll('[hidden]') ?? []) item.remove();
  return textIn(copy);
}
const said = () => drawnIn(document.body), status = () => drawnIn(document.querySelector('[aria-label="Run status"]'));
/** The rows of a list, by its name. */
const rowsIn = (list: string) => [...document.querySelectorAll(`ul[aria-label="${list}"] > li`)].map(textIn);
/** The numbers of the marks with these names. */
const marks = (...names: readonly string[]) => names.map(name => [...document.querySelectorAll('[role="img"]')].find(item => item.getAttribute('aria-label')?.startsWith(name))?.textContent);
/** The name of a button without the hidden sentence that describes it. */
const wholeName = (item: Element) => item.getAttribute('aria-label') ?? [...item.childNodes].filter(node => !(node instanceof HTMLElement && node.hidden)).map(node => node.textContent).join('');
/** The start of a review says where as well, which has a test of its own. */
const nameOf = (item: Element) => wholeName(item).replace(/ on work \/ \S+$/, '');
const buttons = (name: string) => [...document.querySelectorAll('button')].filter(item => nameOf(item) === name);
function isOff(name: string) {
  const [button] = buttons(name);
  if (!button) throw new Error(`There is no button ${name}`);
  return button.getAttribute('aria-disabled') === 'true' || button.disabled;
}
/** A person presses a while after the page came. */
const press = async (name: string) => {
  const [button] = buttons(name);
  if (!button) throw new Error(`There is no button ${name}`);
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  fireEvent.pointerDown(button); fireEvent.click(button);
  await settle();
};
/** Asks for a stop, and says yes to what it leaves behind. */
const stops = async (name: string) => { await press(name); await press('Stop'); };
const ticks = () => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(box => box.closest('label') !== null);
const tickOf = (text: string) => ticks().find(box => box.closest('label')!.textContent.includes(text));
/** The yes to the loss of data, as the plugin calls it. The page only gives it back. */
const YES = 'deletesData@1';
/** Presses Enter in every field that is on screen, and answers how many there were. */
async function enterEverywhere(within: ParentNode = document) {
  const fields = [...within.querySelectorAll<HTMLElement>('input, textarea, select')];
  for (const item of fields) { item.focus(); fireEvent.keyDown(item, { key: 'Enter' }); fireEvent.keyUp(item, { key: 'Enter' }); expect(item.closest('form')).toBeNull(); }
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  return fields.length;
}
/** The title of the dialog that is open. */
const dialogTitle = () => document.querySelector('dialog')?.querySelector('h1, h2, h3')?.textContent;
/** Sets or takes back a yes. */
const tick = async (text: string) => { fireEvent.click(tickOf(text)!); await settle(); };
const sentTo = (lane: typeof start) => lane.mock.calls.map(([{ request }]) => ({ action: request.action, type: 'reference' in request ? request.reference?.address.type : undefined, input: valueToJSON(request.input!) }));
const rejection = (code: string, message: string, fields?: Record<string, string>) => Object.assign(new Error(message), { code, title: 'Refused', message, detail: message, status: 409, type: 'omniview:x', ...(fields ? { fields } : {}) });
const answerPlans = (...plans: readonly object[]) => { let at = 0; call.mockImplementation(async () => jsonToValue(JSON.parse(JSON.stringify(plans[Math.min(at++, plans.length - 1)])))); };
/** What a start says beside its plan: how long each wait may take. */
const LIMIT = { timeoutSeconds: 300 };
const limitField = () => document.querySelector<HTMLInputElement>('input[inputmode="numeric"], input[role="spinbutton"], input[type="number"]')!;
const limitTo = async (value: string) => { const limit = limitField(); fireEvent.change(limit, { target: { value } }); fireEvent.blur(limit); await settle(); };
/** Another limit goes with the start. No plan is made for it, and the one on screen can start. */
async function takesAnotherLimit(page: { readonly params: () => object }, button: string) {
  const plans = () => call.mock.calls.filter(([{ request }]) => request.action.endsWith('.plan')).length, before = plans();
  expect(limitField().value).toBe('7');
  await limitTo('9');
  await limitTo('12');
  expect([page.params(), limitField().value, plans(), isOff(button)]).toEqual([expect.objectContaining({ minutes: '12' }), '12', before, false]);
  question();
  await press(button);
  expect(sentTo(start)[0]?.input).toMatchObject({ timeoutSeconds: 720 });
}
/** A choice that makes another plan. */
const waitFor = async (value: string) => { fireEvent.change([...document.querySelectorAll('select')].find(item => [...item.options].some(option => option.value === 'hooks'))!, { target: { value } }); await settle(); };
/** A question that stays open until a test answers it. */
function question() {
  const { promise, resolve } = Promise.withResolvers<ActionOutcome>();
  start.mockReturnValueOnce(promise);
  return (outcome: ActionOutcome) => act(async () => { resolve(outcome); });
}

const stubWindow = () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
};
const { navigator: navigatorOfWindow } = globalThis;
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
let serial = 0;
/** The page keeps what it sent by the plan, so each test has plans of its own. */
const fresh = (body: { readonly execute?: unknown }) => { const plan = `PLAN-${++serial}`, execute = body.execute as { readonly action: string; readonly input: object } | undefined; return { ...body, plan, ...(execute ? { execute: { ...execute, input: { ...execute.input, plan } } } : {}) }; };
// All that a test can leave behind goes before the next one, and not at its own end: one that is cut off never comes there.
beforeEach(async () => {
  await endLast();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  stubWindow();
  vi.stubGlobal('navigator', navigatorOfWindow);
  fake.listeners.clear();
  vi.useFakeTimers({ now: new Date('2026-12-23T19:10:10Z') });
  call.mockReset(); start.mockReset(); logos.clear(); looked.length = 0;
  // The page keeps for a while what a person declined in a cluster, so each test has one of its own.
  fake.cluster += 1;
  fake.unsaved.clear(); fake.drafts.clear();
  Object.assign(fake, { old: false, stopRun: undefined, pod: undefined, gone: undefined, asked: [], affected: undefined, rows: { [DETAIL]: [record('helm:releases', answers.detail([7, 'failed'], [6, 'deployed'], [3, 'superseded']))], [RUN]: [record('helm:runs', { ...answers.stored('failed'), record: { revision: 7, status: 'failed' } })] }, state: {}, connection: 'connected', unreached: undefined });
});
/** The texts that stand on the page and are longer than a line, or are whole sentences. What a tip or a hidden description says is not on the page. */
const prose = () => [...document.querySelectorAll('body *')].filter(item => item.childElementCount === 0 && !item.closest('[hidden], [data-ov-full], textarea, style, script')).map(item => item.textContent.trim()).filter(text => text.length > 80 || /\w\.$/.test(text));
/** A no is for the plan that was asked about. Another plan is offered at once, and where the host asks nobody the page says for how long. */
async function declined(open: () => Promise<unknown>, name: string) {
  const answer = question();
  await open();
  await press(name);
  await answer({ status: 'denied' });
  cleanup();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await open();
  expect(isOff(name)).toBe(false);
  const second = question();
  await press(name);
  expect(start).toHaveBeenCalledTimes(2);
  await second({ status: 'denied', code: 'PAUSED', retryAfterSeconds: 12 });
  expect(isOff(name)).toBe(true);
  expect(document.body.innerHTML).toMatch(/Ask again in 1\d s/);
  await act(async () => { await vi.advanceTimersByTimeAsync(13_000); });
  expect(isOff(name)).toBe(false);
}
let own = true;
afterEach(() => {
  const found = own ? prose() : [];
  cleanup(); vi.useRealTimers();
  // Only a page of the plugin may ask it without a connection. The window refuses that of every other page.
  expect([...call.mock.calls, ...start.mock.calls].filter(([{ request }]) => !('typeTarget' in request) && !('reference' in request)).map(([{ request }]) => request.action)).toEqual([]);
  expect(found).toEqual([]);
});

describe('the comparison with the cluster', () => {
  const now = '2026-12-23T19:10:00.000Z';
  const place = (path: string, stored: string, live: string, more: object = {}) => ({ path, change: 'changes', stored, live, after: stored, hidden: false, ...more });
  const object = (kind: string, state: string, more: object = {}) => ({ id: `apps/${kind}//checkout`, apiVersion: 'apps/v1', kind, name: 'checkout', namespace: 'shop', state, dry: 'tried', reason: '', needs: '', fields: [], moreFields: 0, ...more });
  const counts = { same: 3, differs: 0, missing: 0, taken: 0, unknown: 0, unsure: 0, untried: 0 };
  const diff = (more: object = {}) => ({ revision: 7, at: now, counts, held: [], repair: '', byCluster: 0, cluster: [], objects: [], moreObjects: 0, ...more });
  const asked = () => call.mock.calls.filter(([{ request }]) => request.action === 'helm.release.compare-live');
  const open = (tab?: string) => { fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))]; return show('helm-release', tab ? { tab } : {}); };

  it('asks on a press alone, and says who changed what', async () => {
    answerPlans(diff({ counts: { ...counts, differs: 2, missing: 1, unknown: 1, untried: 1 }, moreObjects: 4, objects: [
      object('Deployment', 'differs', { moreFields: 2, fields: [place('spec.template.spec.containers[app].image', '1.7', '1.7-h1', { by: 'kubectl-edit', at: new Date(Date.parse(now) - 2 * 86_400_000).toISOString() }), place('spec.template.spec.containers[app].args', 's3cret', 's3cret', { hidden: true })] }),
      object('StatefulSet', 'differs', { dry: 'untried', reason: 'This login may not patch it.', needs: 'patch statefulsets.apps in shop', fields: [place('spec.replicas', '2', '5')] }),
      object('DaemonSet', 'missing', { dry: '' }), object('Widget', 'unknown', { dry: '', reason: 'The cluster does not serve it.' }),
    ] }));
    const { opened } = await open('history');
    expect(asked()).toEqual([]);
    await press('Compare r7 with live');
    expect(asked().map(([{ request }]) => valueToJSON(request.input!))).toEqual([{ revision: 7, storage: 'secret' }]);
    for (const text of ['r7 vs live', '2 changed · 1 missing · 1 unknown · 1 not tried', 'containers[app].image1.71.7-h1kubectl-edit · 2', 'spec.replicas25', 'Not tried', '+2 more', '+4 more', 'PresentMissing', 'Unknown']) expect(said()).toContain(text);
    expect(document.body.innerHTML).not.toContain('s3cret');
    expect(buttons('Copy request')).toHaveLength(1);
    await press('Repair…');
    expect(opened).toEqual([{ page: 'helm-rollback', params: { ...answers.release, to: 'r7', repair: '1' } }]);
    expect(start).not.toHaveBeenCalled();
  });

  it('tells what was added, and that a rollback leaves it', async () => {
    answerPlans(diff({ repair: 'nothing', counts: { ...counts, differs: 1 }, objects: [object('Deployment', 'differs', { dry: '', fields: [place('spec.template.spec.hostNetwork', undefined, 'true', { change: 'added', by: 'kubectl-edit' })] })] }));
    const { opened } = await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('hostNetworkAddedtruekubectl-edit');
    await press('Repair…');
    expect(opened).toEqual([]);
    expect(document.body.innerHTML).toContain('Rollback changes nothing here');
    await press('Open Deployment checkout');
    expect(opened).toMatchObject([{ page: 'deployment' }]);
  });

  it('says of a kind without told fields that it changed', async () => {
    const whole = (id: string, change: string) => object(id, 'differs', { dry: '', fields: [place('*', undefined, undefined, { change, whole: true, hidden: true })] });
    answerPlans(diff({ repair: 'nothing', counts: { ...counts, differs: 2 }, objects: [whole('Widget', 'drift'), whole('Quota', 'added')] }));
    await open('history');
    await press('Compare r7 with live');
    for (const text of ['2 changed', 'Widget checkoutChangedFields not shown', 'Quota checkoutAddedFields not shown']) expect(said()).toContain(text);
    expect(said()).not.toContain('Same as');
    expect(document.body.innerHTML).toContain('Rollback changes nothing here');
    expect(document.querySelector('[aria-label="Not recorded"]')).not.toBeNull();
  });

  it('leads to no review for a number that the autoscaler sets again', async () => {
    answerPlans(diff({ repair: 'scaled', counts: { ...counts, differs: 1 }, objects: [object('Widget', 'differs', { fields: [place('*', undefined, undefined, { change: 'drift', whole: true, hidden: true })] })] }));
    await open('history');
    await press('Compare r7 with live');
    expect(document.body.innerHTML).toContain('Autoscaler sets the replicas');
  });

  it.each(['changes', ''])('leads to the review when the dry run says %o of what was only added', async repair => {
    answerPlans(diff({ repair, counts: { ...counts, differs: 1 }, objects: [object('NetworkPolicy', 'differs', { fields: [place('*', undefined, undefined, { change: 'drift', whole: true, hidden: true })] })] }));
    const { opened } = await open('history');
    await press('Compare r7 with live');
    await press('Repair…');
    expect(opened).toMatchObject([{ page: 'helm-rollback', params: { to: 'r7', repair: '1' } }]);
  });

  it('names who owns a field instead of a review that cannot start', async () => {
    answerPlans(diff({ held: ['kubectl-edit'], counts: { ...counts, differs: 1 }, objects: [object('Deployment', 'differs', { dry: 'owned', holder: 'kubectl-edit', fields: [place('spec.paused', 'false', 'true', { by: 'kubectl-edit' })] })] }));
    const { opened } = await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Owned by kubectl-edit');
    await press('Repair…');
    expect(opened).toEqual([]);
  });

  it('says that nobody knows what was added, and never that it is the same', async () => {
    answerPlans(diff({ counts: { ...counts, unsure: 1 }, objects: [object('Deployment', 'unsure', { dry: '', unexplained: true })] }));
    await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Additions not known');
    expect(said()).not.toContain('Same as r7');
  });

  it.each(['omniview', 'omniview-kubernetes'])('says Omniview for %s', async by => {
    answerPlans(diff({ counts: { ...counts, differs: 1 }, objects: [object('ConfigMap', 'differs', { fields: [place('data.color', undefined, undefined, { by, hidden: true })] })] }));
    await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Omniview');
    expect(said()).not.toContain('omniview');
  });

  it('counts what the cluster changed, and opens it', async () => {
    answerPlans(diff({ byCluster: 1, cluster: [{ id: 'apps/Deployment//checkout', fields: [place('spec.replicas', '2', '7', { by: 'kube-controller-manager' })] }] }));
    await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Same as r7');
    expect(said()).not.toContain('spec.replicas');
    await press('1 by the cluster');
    expect(said()).toContain('spec.replicas27Cluster · kube-controller-manager');
  });

  it('belongs to the revision that was deployed when it was made', async () => {
    answerPlans(diff({ counts: { ...counts, differs: 1 }, objects: [object('Deployment', 'differs', { fields: [place('spec.replicas', '2', '5')] })] }));
    await open('history');
    await press('Compare r7 with live');
    expect(buttons('Repair…')).toHaveLength(1);
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'deployed'], [7, 'superseded']))];
    await act(async () => { deliver(); });
    await settle();
    expect(said()).toContain('r7, no longer deployed');
    expect(buttons('Repair…')).toHaveLength(0);
    expect(buttons('Compare again')).toHaveLength(0);
  });

  it('has the plugin refuse a repair of what is not deployed any more', async () => {
    answerPlans(diff());
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'deployed'], [7, 'superseded']))];
    await show('helm-rollback', { to: 'r7', repair: '1' });
    expect(call.mock.calls.filter(([{ request }]) => request.action === 'helm.release.rollback.plan').map(([{ request }]) => valueToJSON(request.input!))).toMatchObject([{ to: 7, repair: true }]);
  });

  it('offers no repair where nothing differs, and compares again on another press', async () => {
    answerPlans(diff());
    await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Same as r7 · ');
    expect(buttons('Repair…')).toHaveLength(0);
    await press('Compare again');
    expect(asked()).toHaveLength(2);
  });

  it('leads from the release to the history, and says why there is no answer', async () => {
    call.mockRejectedValue(rejection('UNSUPPORTED', 'The records of this release are kept elsewhere.'));
    const page = await open();
    await act(async () => { fireEvent.click(document.querySelector('header button[aria-haspopup="menu"]:last-of-type')!); });
    const entry = [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Compare with live'));
    await act(async () => { fireEvent.click(entry!); });
    await settle();
    expect(page.params()).toMatchObject({ tab: 'history' });
    expect(said()).toContain('Not compared');
    expect(said()).toContain('The records of this release are kept elsewhere.');
  });

  it('takes its question back when the page closes', async () => {
    let signal: AbortSignal | undefined;
    call.mockImplementation(({ signal: given }) => { signal = given; return new Promise(() => undefined); });
    await open('history');
    await press('Compare r7 with live');
    expect(said()).toContain('Loading…');
    cleanup();
    expect(signal?.aborted).toBe(true);
  });
});

it('leads from a cluster that is not connected to the catalog without one, with what was searched for', async () => {
  fake.connection = 'offline';
  const { opened } = await show('helm-cluster-charts', { q: 'web' });
  expect(buttons('Connect')).toHaveLength(1);
  await press('Chart catalog');
  expect(opened).toMatchObject([{ page: 'helm-charts', params: { q: 'web' } }]);
});

it('keeps the comparison of charts in the cluster of its tab, and installs there', async () => {
  const digest = `sha256:${'a'.repeat(64)}`, bodies: Readonly<Record<string, object>> = {
    'helm.charts.versions': { state: 'ready', mark: 'm', installs: 'known', releases: [], versions: [{ version: '2.0.0', fits: 'yes' }] },
    'helm.charts.read': { name: 'web', version: '2.0.0', type: 'application', trust: { digest, stated: 'matches', provenance: 'unsigned' } },
    'helm.charts.render': { state: 'needsValues', needs: [], kube: 'v1.35.0' },
  };
  call.mockImplementation(async ({ request: { action } }) => jsonToValue(JSON.parse(JSON.stringify(bodies[action]))));
  const charts = 'repo%3Alab/web/2.0.0,repo%3Alab/other/2.0.0', { opened } = await show('helm-cluster-chart-comparison', { charts });
  expect(buttons('Install…')).toHaveLength(2);
  await press('Install…');
  expect(opened).toMatchObject([{ page: 'helm-install', params: { repository: 'lab', mark: 'm', chart: 'web', version: '2.0.0', digest } }]);
  await press('Add chart');
  expect(opened[1]).toMatchObject({ page: 'helm-cluster-charts', params: { pick: charts } });
});

it.each(Object.entries(pages).filter(([, { scope }]) => scope !== 'plugin').map(([page]) => page as keyof typeof pages))('opens %s without a question to the plugin itself', async page => {
  call.mockRejectedValue(rejection('UNAVAILABLE', 'Not now.'));
  for (const step of [{}, { step: 'values' }, { step: 'review' }]) {
    await show(page, { hub: 'org', source: 'repo:lab', mark: 'm', chart: 'web', version: '2.0.0', to: 'r3', ...step });
    cleanup();
  }
  own = false; // What it asked is looked at after each test. A refusal can be a whole sentence.
});

describe('the entries', () => {
  it('offers the way back from the history, the comparison and the header, and none to a revision that never was deployed', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'failed'], [3, 'superseded']))];
    const { opened } = await show('helm-release', { tab: 'history', to: 'r7', from: 'r3' });
    expect(buttons('Review r3…')).toHaveLength(1);
    expect(buttons('Review r6…')).toHaveLength(0);
    expect(document.querySelector('[aria-label*="never deployed"]')).not.toBeNull();
    await press('Review rollback to r3…');
    expect(opened).toEqual([{ page: 'helm-rollback', params: { ...answers.release, to: 'r3' } }]);
  });

  it('leads from a release with an operation in progress to its run, and to the recovery only when no run works on it', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'pending-rollback'], [6, 'deployed']))];
    fake.rows[RUN] = [record('helm:runs', answers.run('running'))];
    const { opened } = await show('helm-release');
    expect(said()).toContain('Rolling back as r8');
    expect(said()).not.toContain('Blocked');
    expect(buttons('Review recovery…')).toHaveLength(0);
    await press('Open run');
    expect(opened.at(-1)?.page).toBe('helm-run');
    fake.rows[RUN] = [];
    await act(async () => { deliver(); });
    await press('Review recovery…');
    expect(opened.at(-1)?.page).toBe('helm-recovery');
  });
});

describe('an operation of another client', () => {
  const LIVE = 'helm.release.live', now = '2026-12-23T19:10:10Z', release = { ...answers.release };
  const known = (value: unknown) => ({ state: 'known', value }), items = (...list: unknown[]) => known({ items: list, more: 0 });
  const upgrading = (updated: string, more: object = {}) => { const body = answers.detail([9, 'pending-upgrade'], [8, 'deployed']); return { ...body, updated, history: body.history.map((row: object, index: number) => index ? row : { ...row, updated }), ...more }; };
  const pod = (name: string, replicaSet: string, word = 'ready') => ({ name, uid: name, created: '2026-12-23T19:09:00Z', word, restarts: 0, replicaSet, node: 'worker-1' });
  const set = (name: string, newest: boolean, ready: number, desired: number) => ({ name, uid: name, created: '2026-12-23T19:09:00Z', revision: newest ? 9 : 8, newest, ready, desired });
  const moving = (status: string, problem = false) => {
    const health = { word: 'progressing', ready: 3, desired: 4, failing: [{ id: 'apps/Deployment//checkout', text: '3 of 4 ready' }], ...(problem ? { problem: true } : {}) };
    return { metadata: release, revision: 9, status, at: now, health: known(health), services: items(), ingresses: items(), budgets: items(), autoscalers: items(), objects: [{
      id: 'apps/Deployment//checkout', kind: 'Deployment', name: 'checkout', namespace: 'shop', state: 'observed', health,
      replicaSets: items(set('web-new', true, 1, 2), set('web-old', false, 2, 2)), pods: known({ total: 4, ready: 3, more: 0, items: [pod('web-old-a', 'web-old'), pod('web-old-b', 'web-old'), pod('web-new-a', 'web-new'), pod('web-new-b', 'web-new', 'progressing')] }) }] };
  };
  const open = (detail: { readonly metadata: typeof release }, live?: { readonly metadata: typeof release }, params = {}) => {
    fake.rows[RUN] = [];
    fake.rows[DETAIL] = [record('helm:releases', detail)];
    fake.rows[LIVE] = live ? [record('helm:releases', live)] : [];
    return show('helm-release', params);
  };
  afterEach(() => { delete fake.rows[LIVE]; });

  it('is said as running, with its age, and nothing else can start beside it', async () => {
    await open(upgrading('2026-12-23T19:09:30Z'));
    expect(said()).toContain('Upgrading to r9');
    expect(said()).not.toMatch(/Blocked|no result|Pending upgrade/);
    expect(buttons('Review recovery…')).toHaveLength(0);
    await press('More actions for checkout');
    for (const name of ['Upgrade…', 'Uninstall…']) expect([...document.querySelectorAll('[role="menuitem"]')].find(entry => entry.textContent.includes(name))?.getAttribute('aria-disabled')).toBe('true');
    expect(document.body.innerHTML).toContain('Upgrade running');
    cleanup();
    await open(upgrading('2026-12-23T19:09:30Z'), undefined, { tab: 'history' });
    expect(isOff('Review r8…')).toBe(true);
  });

  it('has stopped at once where the run of Omniview ended and left no result', async () => {
    await open(upgrading('2026-12-23T19:09:30Z'));
    expect(said()).toContain('Upgrading to r9');
    const run = upgrades.run('failed', { result: 9, ended: '2026-12-23T19:10:09Z', record: { revision: 9, status: 'pending-upgrade', settled: false }, recovery: { possible: true },
      outcome: { code: 'recordDenied', text: 'This login may not update secrets in shop: the result was not stored.', applied: 2, notApplied: 0, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no', rollbackReason: '', lostData: [] } });
    await tell(RUN, run);
    expect(said()).toContain('r9 has no result');
    expect(said()).not.toMatch(/Upgrading|Upgrade running/);
    expect(buttons('Review recovery…')).toHaveLength(1);
    // A newer revision is not of that run.
    const next = answers.detail([10, 'pending-upgrade'], [9, 'failed'], [8, 'deployed']), updated = '2026-12-23T19:10:00Z';
    await tell(DETAIL, { ...next, updated, history: next.history.map((row, index) => index ? row : { ...row, updated }) });
    expect(said()).not.toContain('has no result');
    // Nor is an uninstall of another client, which marks the very same one.
    await tell(DETAIL, { ...answers.detail([9, 'uninstalling'], [8, 'deployed']), deleted: updated });
    expect(said()).toContain('No result yet');
    expect(said()).not.toContain('has no result');
    expect(buttons('Review recovery…')).toHaveLength(0);
  });

  it('is not said to run where only its record speaks for it', async () => {
    fake.rows[RUN] = [record('helm:runs', answers.stored('pending-upgrade', { record: { revision: 9, status: 'pending-upgrade' } }))];
    fake.rows[DETAIL] = [record('helm:releases', upgrading('2026-12-23T19:09:30Z', { hooks: [{ id: 'batch/Job//migrate', apiVersion: 'batch/v1', kind: 'Job', name: 'migrate', namespace: 'shop', events: ['pre-upgrade'], phase: 'Running', started: '2026-12-23T19:09:40Z' }] }))];
    await show('helm-release');
    expect(said()).toContain('Pending upgrade');
    expect(said()).toContain('No result yet');
    expect(said()).not.toMatch(/Upgrading|Running/);
    expect(document.body.innerHTML).not.toContain('Upgrade running');
    expect(buttons('Review recovery…')).toHaveLength(0);
  });

  it.each([
    ['a young hook', upgrading('2026-12-23T18:40:00Z', { hooks: [{ id: 'batch/Job//migrate', apiVersion: 'batch/v1', kind: 'Job', name: 'migrate', namespace: 'shop', events: ['pre-upgrade'], phase: 'Running', started: '2026-12-23T19:05:00Z' }] }), undefined, true],
    ['Pods that move', upgrading('2026-12-23T18:40:00Z'), moving('pending-upgrade'), true],
    ['Pods that are held up', upgrading('2026-12-23T18:40:00Z'), moving('pending-upgrade', true), false],
    ['nothing for half an hour', upgrading('2026-12-23T18:40:00Z'), undefined, false],
    ['no time at all', upgrading(''), undefined, true],
  ])('with %s, runs or has stopped', async (_, detail, live, runs) => {
    await open(detail, live);
    expect(buttons('Review recovery…')).toHaveLength(runs ? 0 : 1);
    expect(said().includes('r9 has no result')).toBe(!runs);
  });

  it.each([['2026-12-23T19:05:00Z', `Recovery from ${clock('2026-12-23T19:15:00Z')}`], ['2026-12-23T19:09:50Z', undefined]])('says from when a recovery is possible once nothing was done for a while, last at %s', async (last, word) => {
    await open(upgrading(last));
    const header = drawnIn(document.querySelector('header'));
    expect(header).toContain('Upgrading');
    if (word) expect(header).toContain(word); else expect(said()).not.toContain('Recovery from');
  });

  it.each([['2026-12-23T19:08:30Z', 'Succeeded'], ['2026-12-23T19:09:30Z', 'Running']])('takes a hook before the objects as passed once it made a newer ReplicaSet, begun at %s: %s', async (started, word) => {
    await open(upgrading('2026-12-23T19:08:00Z', { hooks: [{ id: 'batch/Job//migrate', apiVersion: 'batch/v1', kind: 'Job', name: 'migrate', namespace: 'shop', events: ['pre-upgrade'], phase: 'Running', started, ran: true, stages: { 'pre-upgrade': 'last' } }] }), moving('pending-upgrade'));
    expect(rowsIn('Hooks of this operation')).toEqual([expect.stringContaining(word)]);
  });

  it('shows the old and the new Pods side by side, also after Helm is done', async () => {
    await open(upgrading('2026-12-23T19:09:30Z'), moving('pending-upgrade'));
    expect(rowsIn('Old Pods')).toEqual(['web-old-a', 'web-old-b']);
    expect(rowsIn('New Pods')).toEqual(['web-new-a', expect.stringContaining('web-new-b')]);
    cleanup();
    await open(answers.detail([9, 'deployed'], [8, 'superseded']), moving('deployed'));
    expect(said()).toContain('Rolling out r9');
    expect(said()).not.toContain('Not ready');
    expect(rowsIn('New Pods')).toHaveLength(2);
  });
});

describe('the review', () => {
  it('asks for the plan on the quiet lane, for the storage that holds the release, and starts nothing', async () => {
    answerPlans(answers.plan());
    await show('helm-rollback', { to: 'r3' });
    expect(sentTo(call as unknown as typeof start)).toEqual([{ action: 'helm.release.rollback.plan', type: 'helm:releases', input: { to: 3, wait: 'workloads', onFailure: 'leave', storage: 'secret' } }]);
    expect(start).not.toHaveBeenCalled();
  });

  it('says what the change touches only when a person asks, and waits for nothing of it', async () => {
    const plan = answers.plan();
    answerPlans(plan);
    fake.asked = []; fake.affected = undefined;
    await show('helm-rollback', { to: 'r3' });
    const off = isOff('Roll back');
    expect(fake.asked).toEqual([]);
    fireEvent.click([...document.querySelectorAll('[role="radio"]')].find(item => item.textContent === 'Affected')!);
    await settle();
    // The cluster has not answered yet, and the change can start as before.
    expect(isOff('Roll back')).toBe(off);
    expect(fake.asked.at(-1)).toMatchObject({ action: 'helm.release.affected', params: jsonToValue({ plan: plan.plan }) });
    fake.affected = jsonToValue({ plan: plan.plan, totals: {}, effects: [], followers: [], unread: [], unreadObjects: [], moreEffects: 0, moreFollowers: 0 });
    await act(async () => { deliver(); });
    expect(said()).toContain('Nothing else affected');
    // What no rule knows stands beside it, with its reason, and then nobody says that nothing happens.
    fake.affected = jsonToValue({ plan: plan.plan, totals: {}, effects: [], followers: [], unread: [], unreadObjects: [], notJudged: [{ id: 'db.example.com/Postgres//db', why: 'rule' }], moreEffects: 0, moreFollowers: 0 });
    await act(async () => { deliver(); });
    expect(said()).not.toContain('Nothing else affected');
    await press('1 not judged');
    expect(said()).toContain('No rule');
    // An answer about another plan is none.
    fake.affected = jsonToValue({ plan: 'another', totals: {} });
    await act(async () => { deliver(); });
    expect(said()).toContain('Affected unknown');
    expect(isOff('Roll back')).toBe(off);
    expect(start).not.toHaveBeenCalled();
  });

  it('is a repair when it leads to what is deployed, from what is there now', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
    const change = (path: string, stored: string, live: string) => ({ path, change: 'changes', stored, live, after: stored, hidden: false }), at = 'spec.template.spec.containers[app].';
    const own = { ...answers.plan().head, status: 'deployed' }, plan = answers.plan({ head: own, deployed: own, target: own });
    answerPlans({ ...plan, objects: [{ ...plan.objects[0], moreFields: 0, fields: [change(`${at}resources.limits.memory`, '64Mi', '128Mi'), change(`${at}image`, 'registry.example.com/shop/pause:3.10', 'registry.example.com/shop/pause:3.9'), change(`${at}sidecar.image`, 'a.example/x:1', 'b.example/x:2')] }] });
    await show('helm-rollback', { to: 'r7' });
    for (const text of ['Repair checkout', 'r7 again as r8', 'Live → r7', '128Mi → 64Mi', 'pause:3.9→pause:3.10', 'b.example/x:2→a.example/x:1']) expect(said()).toContain(text);
    expect(said()).not.toMatch(/Roll back checkout|r7 → r8|Stored/);
    expect(buttons('Repair')).toHaveLength(1);
  });

  it('names what a repair leaves, before what it changes and among the checks', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
    const own = { ...answers.plan().head, status: 'deployed' }, plan = answers.plan({ head: own, deployed: own, target: own }), pod = 'spec.template.spec.containers[debug]';
    const stays = (path: string, live: string | undefined, root = path) => ({ path, root, change: 'added', live, hidden: live === undefined, by: 'kubectl-edit' });
    answerPlans({ ...plan, warnings: [{ id: 'added', title: 'Stays', text: 'Leaves what was added', detail: '', objects: [plan.objects[0].id] }], objects: [
      { ...plan.objects[0], moreFields: 0, fields: [{ path: 'spec.replicas', change: 'changes', stored: '2', live: '5', after: '2', hidden: false }], stays: [stays(`${pod}.image`, 'busybox', pod), stays(`${pod}.securityContext.privileged`, 'true', pod)], moreStays: 0 },
      { ...plan.objects[4], id: '/ConfigMap//flags', kind: 'ConfigMap', name: 'flags', action: 'same', stays: [stays('data.more', undefined)], moreStays: 0 }] });
    const { opened } = await show('helm-rollback', { to: 'r7' });
    const rows = [...document.querySelectorAll('tbody tr')].map(textIn);
    expect(rows).toEqual([expect.stringContaining('checkout'), 'spec.template.spec.containers[debug].imageStays busybox', 'spec.template.spec.containers[debug].securityContext.privilegedStays true', 'spec.replicas5 → 2', expect.stringContaining('flags'), 'data.moreStays']);
    expect(said()).toContain('Stayscontainers[debug] and data.more');
    await press('Open Deployment checkout');
    expect(opened).toMatchObject([{ page: 'deployment' }]);
  });

  it.each([['sets', 'Autoscaler has 2'], ['deleted', 'Autoscaler deleted'], [undefined, undefined]])('says at the number of Pods what becomes of the autoscaler: %s', async (scaled, word) => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
    const own = { ...answers.plan().head, status: 'deployed' }, plan = answers.plan({ head: own, deployed: own, target: own });
    answerPlans({ ...plan, objects: [{ ...plan.objects[0], scaled, moreFields: 0, fields: [{ path: 'spec.replicas', change: 'changes', stored: '1', live: '2', after: '1', hidden: false }, { path: 'spec.paused', change: 'changes', stored: 'a', live: 'b', after: 'c', hidden: false }] }] });
    await show('helm-rollback', { to: 'r7' });
    expect(said()).toContain('spec.paused');
    expect(said().match(/Autoscaler (has \d|deleted)/g) ?? []).toEqual(word ? [word] : []);
  });

  it('names a custom object that a repair leaves as somebody changed it', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
    const own = { ...answers.plan().head, status: 'deployed' }, plan = answers.plan({ head: own, deployed: own, target: own });
    answerPlans({ ...plan, warnings: [{ id: 'added', title: 'Stays', text: 'Leaves it', detail: '', objects: ['x.test/Widget//one'] }], objects: [
      { ...plan.objects[0], moreFields: 0, fields: [{ path: 'spec.replicas', change: 'changes', stored: '2', live: '5', after: '2', hidden: false }] },
      { ...plan.objects[4], id: 'x.test/Widget//one', apiVersion: 'x.test/v1', kind: 'Widget', name: 'one', action: 'same', drift: true, fields: [{ path: '*', change: 'drift', whole: true, hidden: true }] }] });
    await show('helm-rollback', { to: 'r7' });
    expect([...document.querySelectorAll('tbody tr')].map(row => row.textContent)).toContainEqual(expect.stringContaining('FieldsStays, not shown'));
    expect(said()).toContain('StaysWidget one');
  });

  it('begins each step at what is there now, and says of a hidden one that it is withheld', async () => {
    answerPlans(answers.plan());
    await show('helm-rollback', { to: 'r3' });
    const drawn = [...document.querySelectorAll('tbody tr')], rows = drawn.map(row => [...row.children].map(textIn));
    const cells = (path: string) => rows.find(([first]) => first?.includes(path))?.slice(1, 3);
    const named = (path: string) => [...drawn.find(row => row.textContent.includes(path))!.querySelectorAll('[role="img"]')].map(item => item.getAttribute('aria-label'));
    expect(cells('spec.replicas')).toEqual(['5 → 2', '3']);
    expect(cells('env[TOKEN]')).toEqual(['', '']);
    expect(named('env[TOKEN]')).toEqual(['Changed, value withheld']);
    expect(cells('args')).toEqual(['Reordered', '']);
    expect(cells('minReadySeconds')).toEqual(['Kept 10', '6']);
    // Each object once, with its fields under it.
    expect(rows.map(([first]) => first)).toEqual([expect.stringMatching(/Service.*checkout-new/), expect.stringMatching(/Deployment.*checkout/),
      'spec.replicas', expect.stringContaining('env[TOKEN]'), expect.stringContaining('args'), 'spec.minReadySeconds', '+3 more', expect.stringMatching(/ConfigMap.*checkout-old/), expect.stringMatching(/PersistentVolumeClaim.*data/)]);
    expect(['checkout-new', 'checkout-old', 'data'].map(name => named(name)[0])).toEqual(['Deleted', 'Created', 'Kept']);
    expect(named('checkout-old')).toContain('Not tried');
    expect(marks('Created: ', 'Changed: ', 'Deleted: ')).toEqual(['1', '1', '1']);
  });

  it('puts what goes first in a large plan, then what changes, and groups the rest by kind in groups that a button folds', async () => {
    const [deployment, created, deleted] = [answers.plan().objects.find(({ action }) => action === 'change')!, answers.plan().objects.find(({ action }) => action === 'create')!, answers.plan().objects.find(({ action }) => action === 'delete')!];
    const many = (count: number, from: typeof created, kind: string) => Array.from({ length: count }, (_, index) => ({ ...from, id: `/${kind}//${kind}-${index}`, apiVersion: 'v1', kind, name: `${kind}-${index}`, fields: [], moreFields: 0 }));
    answerPlans(fresh(answers.plan({ objects: [...many(11, created, 'ConfigMap'), ...many(3, created, 'Service'), ...many(2, deployment as unknown as typeof created, 'Secret'), { ...deployment, fields: [], moreFields: 0 }, deleted] })));
    await show('helm-rollback', { to: 'r3' });
    const names = () => [...document.querySelectorAll('tbody tr')].map(row => row.children[0]!.textContent);
    // A long group starts folded. One object is no group.
    expect(names()).toEqual(['Servicecheckout-new', 'Deploymentcheckout', 'Secret2', 'Secret-0', 'Secret-1', 'ConfigMap11', 'Service3', 'Service-0', 'Service-1', 'Service-2']);
    const group = (name: string) => buttons(name)[0]!;
    expect([group('ConfigMap').getAttribute('aria-expanded'), group('Service').getAttribute('aria-expanded')]).toEqual(['false', 'true']);
    await press('Service');
    await press('ConfigMap');
    expect(names()).toHaveLength(7 + 11);
    expect([group('ConfigMap').getAttribute('aria-expanded'), group('Service').getAttribute('aria-expanded')]).toEqual(['true', 'false']);
    expect(marks('Created: ', 'Changed: ', 'Deleted: ')).toEqual(['14', '3', '1']);
  });

  it('has no column for the cluster where nothing in it differs', async () => {
    const [deployment] = answers.plan().objects;
    answerPlans(fresh(answers.plan({ objects: [{ ...deployment, fields: [{ path: 'spec.replicas', change: 'changes', stored: '3', live: '3', after: '2', hidden: false }] }] })));
    await show('helm-rollback', { to: 'r3' });
    expect([...document.querySelectorAll('th')].map(item => item.textContent)).not.toContain('Live');
  });

  it('shows what stays, which hooks run, and what is unknown before what passed', async () => {
    answerPlans(answers.plan({ notUndoneMore: 7, checks: [answers.check('record'), answers.check('access'), answers.check('dryRun', 'unknown', { title: 'Dry run', text: 'The API server did not try ConfigMap/checkout-old.' })] }));
    await show('helm-rollback', { to: 'r3' });
    expect(rowsIn('Not rolled back')).toEqual(['Job checkout-migrateRan for r6', 'PersistentVolumeClaim dataData', '+7 more']);
    expect(rowsIn('Hooks')).toEqual(['Job checkout-restoreBefore · New']);
    expect(rowsIn('Checks to look at')).toEqual(['Dry runThe API server did not try ConfigMap checkout-oldUnknown']);
    expect(said()).toContain('2 passed');
  });

  it('draws no section that has nothing in it', async () => {
    answerPlans(fresh(answers.plan({ hooks: [], notUndone: [], objects: [], warnings: [], checks: [answers.check('record')] })));
    await show('helm-rollback', { to: 'r3' });
    expect([...document.querySelectorAll('h2')].map(item => item.textContent)).toEqual(['Changes', 'Options', 'Checks']);
    expect(said()).toContain('No object changes');
  });

  it('does not list data that goes among what stays', async () => {
    answerPlans(fresh(answers.blocked(answers.check('deletesData', 'fail', { blocks: true, accept: YES, objects: ['/PersistentVolumeClaim//data'] }))));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('Delete the data ofPersistentVolumeClaim data');
    expect(document.querySelector('[aria-label="Changes of the rollback"] [aria-label="Deletes data"]')).not.toBeNull();
    expect(rowsIn('Not rolled back')).toEqual(['Job checkout-migrateRan for r6']);
  });

  it('shows a limit that is no whole number of minutes in seconds, and calls it no error', async () => {
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3', minutes: '1.5' });
    const input = document.querySelector<HTMLInputElement>('input[inputmode="numeric"], input[role="spinbutton"], input[type="number"]')!;
    expect(input.value).toBe('90');
    expect(said()).not.toContain('60 to 3600');
    fireEvent.change(input, { target: { value: '9' } });
    expect(said()).toContain('60 to 3600');
  });

  it('says how many fields may not be named, at the end of their object, and draws no star', async () => {
    const star = (path: string) => ({ path, change: 'changes', hidden: true, stored: '', live: '', after: '' });
    answerPlans(fresh(answers.plan({ objects: answers.plan().objects.map((item, index) => index ? item : { ...item, action: 'change', fields: [star('*'), star('metadata.labels.*'), { path: 'spec.type', change: 'changes', hidden: false, stored: 'a', live: 'a', after: 'b' }], moreFields: 2 }) })));
    await show('helm-rollback', { to: 'r3' });
    const rows = [...document.querySelectorAll('tbody tr')].map(row => row.textContent), at = rows.findIndex(row => row.includes('spec.type'));
    expect(rows.slice(at + 1, at + 3)).toEqual(['2 fields hidden', '+2 more']);
    expect(rows.join()).not.toContain('*');
  });

  describe('a note', () => {
    const note = () => [...document.querySelectorAll('label')].find(item => item.textContent.startsWith('Note'))!.control as HTMLInputElement;
    const type = async (value: string) => { fireEvent.change(note(), { target: { value } }); await settle(); };
    it('makes no other plan, and goes with the start of the one on screen', async () => {
      answerPlans(fresh(answers.plan({ basis: 'one' })));
      const page = await show('helm-rollback', { to: 'r3' }), planned = valueToJSON(((await call.mock.results[0]!.value) as { value: { execute: { value: { input: Value } } } }).value.execute.value.input);
      await type(' Fix  the rounding\u202e ');
      expect([page.params().note, isOff('Roll back')]).toEqual([undefined, false]);
      fireEvent.blur(note());
      await settle();
      expect([page.params().note, note().value, note().maxLength]).toEqual(['Fix the rounding', 'Fix the rounding', 256]);
      expect([call.mock.calls.length, isOff('Roll back'), said().includes('Plan changed')]).toEqual([1, false, false]);
      question();
      await press('Roll back');
      expect(call).toHaveBeenCalledTimes(1);
      expect(sentTo(start)).toEqual([expect.objectContaining({ input: { ...planned as object, ...LIMIT, note: 'Fix the rounding' } })]);
      expect(start.mock.calls[0]![0]).toMatchObject({ reviewed: true });
    });
    it('keeps what was typed while a plan is made again, and asks nothing more', async () => {
      answerPlans(fresh(answers.plan({ basis: 'one' })), fresh(answers.plan({ basis: 'one', digest: 'two', expires: '2026-12-23T19:45:00Z' })));
      await show('helm-rollback', { to: 'r3' });
      await type('Half a sen');
      await later(15 * 60_000 + 30_000);
      expect([call.mock.calls.length, note().value, said().includes('Plan changed'), isOff('Roll back')]).toEqual([2, 'Half a sen', false, false]);
      question();
      await press('Roll back');
      expect(sentTo(start)).toEqual([expect.objectContaining({ input: expect.objectContaining({ note: 'Half a sen' }) as object })]);
    });
    it('comes back with the address, and is left out where there is none', async () => {
      answerPlans(fresh(answers.plan({ basis: 'one' })));
      await show('helm-rollback', { to: 'r3', note: 'Fix the rounding' });
      expect(note().value).toBe('Fix the rounding');
      await type('   ');
      question();
      await press('Roll back');
      expect(sentTo(start)[0]?.input).not.toHaveProperty('note');
    });
  });

  it.each([['overview', 'Installed as r8|Changed in r8'], ['history', 'r8']])('shows the note of a revision on %s', async (tab, card) => {
    const body = { ...answers.detail([8, 'deployed'], [7, 'superseded']), operation: 'rollback', finished: true }, told = { note: 'Fix the rounding', description: 'Rollback to 3' };
    fake.rows[DETAIL] = [record('helm:releases', { ...body, ...told, history: body.history.map((row: object, index: number) => index ? row : { ...row, ...told }) })];
    await show('helm-release', { tab });
    expect(said()).toMatch(new RegExp(`(${card}).*NoteFix the rounding`));
    if (tab === 'history') expect(said()).toContain('NoteFix the roundingMessageRollback to 3');
  });

  it('makes another plan for another choice, and never starts the old one', async () => {
    answerPlans(fresh(answers.plan()), new Promise(() => undefined));
    const page = await show('helm-rollback', { to: 'r3', wait: 'hooks', minutes: '7', fail: 'removeCreated' });
    expect(sentTo(call as unknown as typeof start)[0]?.input).toMatchObject({ wait: 'hooks', onFailure: 'removeCreated' });
    call.mockImplementation(() => new Promise(() => undefined));
    await waitFor('workloads');
    expect(page.params().wait).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(2);
    expect(isOff('Roll back')).toBe(true);
    expect(said()).toContain('Planning');
  });

  it.each([['', '7'], ['0', '7'], ['90', '7'], ['1.5', '7'], ['3601', '1.5']])('starts nothing while the limit is wrong: %s', async (wrong, minutes) => {
    answerPlans(fresh(answers.plan()));
    const page = await show('helm-rollback', { to: 'r3', minutes });
    await limitTo(wrong);
    expect([isOff('Roll back'), limitField().value, page.params().minutes]).toEqual([true, wrong, minutes]);
    await press('Roll back');
    expect(start).not.toHaveBeenCalled();
    await limitTo('60');
    expect([isOff('Roll back'), call.mock.calls.length]).toEqual([false, 1]);
    question();
    await press('Roll back');
    expect(sentTo(start)[0]?.input).toMatchObject({ timeoutSeconds: minutes === '7' ? 3600 : 60 });
  });

  it('sends the limit that the field shows, also where the focus never left it', async () => {
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3', minutes: '7' });
    fireEvent.change(limitField(), { target: { value: '12' } });
    await settle();
    question();
    await press('Roll back');
    expect(sentTo(start)[0]?.input).toMatchObject({ timeoutSeconds: 720 });
  });

  it('takes another time limit for the start, and makes no other plan for it', async () => {
    answerPlans(fresh(answers.plan()));
    await takesAnotherLimit(await show('helm-rollback', { to: 'r3', minutes: '7' }), 'Roll back');
  });

  it('names what the cluster lacks, the gravest first, and lets a person go on', async () => {
    const live = (id: string, title: string, state: string, more: object) => answers.check(id, state, { title, ...more });
    answerPlans(fresh(answers.plan({ checks: [
      live('named', 'Secrets and ConfigMaps', 'fail', { objects: ['apps/Deployment//web'], missing: ['/Secret/shop/tls', '/Secret/shop/login', '/ConfigMap/shop/env'] }),
      live('pods', 'Pod admission', 'unknown', { objects: ['apps/Deployment//web'], needs: ['create pods'] }), live('ingressClass', 'Ingress class', 'pass', { missing: [] }),
      live('storageClass', 'Storage class', 'fail', { grave: true, objects: ['apps/StatefulSet//db'], missing: ['storage.k8s.io/StorageClass//fast'] }),
    ] })));
    await show('helm-rollback', { to: 'r3' });
    expect(rowsIn('Checks to look at')).toEqual([expect.stringContaining('StorageClass fastMissing'), expect.stringContaining('Secret tls, Secret login and 1 moreMissing'), expect.stringContaining('create pods')]);
    expect(rowsIn('Checks to look at')[2]).toContain('Unknown');
    expect(isOff('Roll back')).toBe(false);
    await press('1 passed');
    expect(rowsIn('Checks that passed')).toEqual(['Ingress class']);
  });

  it('takes no change of what the cluster has for a changed plan, alone or beside one', async () => {
    const lacks = (state: string) => answers.check('storageClass', state, { title: 'Storage class', grave: true, missing: state === 'fail' ? ['storage.k8s.io/StorageClass//fast'] : [] }), body = answers.plan();
    answerPlans(fresh({ ...body, basis: 'one', checks: [lacks('pass')] }), fresh(answers.plan({ basis: 'one', digest: 'two', checks: [lacks('fail')], expires: '2026-12-23T19:45:00Z' })), fresh(answers.plan({ basis: 'three', digest: 'three', checks: [lacks('pass')], objects: body.objects.slice(1) })));
    await show('helm-rollback', { to: 'r3' });
    await later(15 * 60_000 + 30_000);
    expect([call.mock.calls.length, isOff('Roll back'), said().includes('Plan changed'), said().includes('StorageClass fast')]).toEqual([2, false, false, true]);
    await later(20 * 60_000 + 30_000);
    expect(call).toHaveBeenCalledTimes(3);
    expect(said()).toContain('Plan changed: Deployment checkoutLook');
  });

  it('puts what blocks first, names the permission, and does not call a plan without a comparison unchanged', async () => {
    answerPlans(answers.blocked({}, { checks: [answers.check('dryRun', 'fail', { blocks: true, text: 'The API server refuses Deployment/checkout.' }), answers.check('access', 'fail', { blocks: true, text: 'This login may not patch deployments.apps in shop.', needs: ['patch deployments.apps in shop'] })] }));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('Needs patch deployments.apps in shop');
    expect(buttons('Copy request')).toHaveLength(1);
    expect(rowsIn('Checks to look at')).toHaveLength(1);
    expect(isOff('Roll back')).toBe(true);
    cleanup();
    answerPlans(answers.blocked(answers.check('served', 'fail', { blocks: true }), { objects: [], hooks: [], warnings: [] }));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('ChangesUnknown');
    expect(said()).not.toContain('No object changes');
  });

  it('offers no start for a plan that is ready by its word and gives nothing to start', async () => {
    answerPlans({ ...answers.plan(), execute: undefined });
    await show('helm-rollback', { to: 'r3' });
    expect(isOff('Roll back')).toBe(true);
  });

  it.each([['FORBIDDEN', 'The records cannot be read.'], ['NOT_FOUND', 'No such revision.']])('says why there is no plan: %s', async (code, message) => {
    call.mockRejectedValue(rejection(code, message));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain(`No plan: ${message.slice(0, -1)}`);
    expect(isOff('Roll back')).toBe(true);
  });

  it('does not take the answer for another release or revision for its own', async () => {
    answerPlans(answers.plan({ target: { revision: 4, status: 'superseded' } }));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('No plan: Answer not verified');
  });

  it('gives the plan back exactly as it came, once, and waits for the answer', async () => {
    const plan = fresh(answers.plan());
    answerPlans(plan);
    question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await press('Roll back');
    expect(sentTo(start)).toEqual([{ action: 'helm.release.rollback', type: 'helm:releases', input: { ...(plan as unknown as { execute: { input: object } }).execute.input, ...LIMIT } }]);
    expect(said()).toContain('Starting');
    expect(said()).not.toContain('Deployed');
  });

  it('goes to the run when the run of this plan is there, not before', async () => {
    const plan = fresh(answers.plan());
    answerPlans(plan);
    question();
    const { opened } = await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await tell(RUN, { ...answers.run('checking'), plan: 'PLAN-OF-SOMEBODY' });
    expect(opened).toEqual([]);
    await tell(RUN, { ...answers.run('checking'), plan: plan.plan });
    expect(opened).toEqual([{ page: 'helm-run', params: { ...answers.release, plan: plan.plan } }]);
    await tell(RUN, { ...answers.run('running'), plan: plan.plan });
    expect(opened).toHaveLength(1);
  });

  it('calls an object that stays kept, with the reason, and not untried', async () => {
    const [object] = answers.plan().objects, staying = (action: string, name: string) => ({ ...object!, id: `/ConfigMap//${name}`, kind: 'ConfigMap', name, action, after: 'manifest', reason: `Why ${name}.`, fields: [] });
    answerPlans(fresh(answers.plan({ objects: [staying('keep', 'held'), staying('change', 'refused')] })));
    await show('helm-rollback', { to: 'r3' });
    const row = (name: string) => [...document.querySelectorAll('tbody tr')].find(item => item.textContent.includes(name))!.innerHTML;
    expect(row('held')).toContain('aria-label="Kept"');
    expect(row('held')).toContain('Why held');
    expect(row('held')).not.toContain('Not tried');
    expect(row('refused')).toContain('Not tried');
  });

  it.each([
    [{ id: 'chart', title: 'Chart', text: 'This chart has subcharts, and Helm does not store them with the release. Choose web 1.0.0 from the repository or registry that it came from.' }, 'This chart has subcharts, and Helm does not store them with the release'],
    [{ id: 'ownership', title: 'Object owner', objects: ['/Secret//a'], text: 'Secret/a exists and has no mark of this release. Helm would take it over without a question.' }, 'Secret a exists and has no mark of this release'],
  ])('says beside the name of a check why it blocks: $id', async (failing, reason) => {
    answerPlans(fresh(answers.blocked(answers.check(failing.id, 'fail', { blocks: true, ...failing }))));
    await show('helm-rollback', { to: 'r3' });
    const [notice] = [...document.querySelectorAll('strong')].filter(item => item.textContent === failing.title).map(item => item.parentElement!);
    expect(notice?.textContent).toContain(reason);
  });

  it('counts the permissions that lack once', async () => {
    answerPlans(fresh(answers.blocked(answers.check('access', 'fail', { blocks: true, needs: ['patch a in shop', 'patch b in shop', 'patch c in shop'] }))));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('Needs patch a in shop and 2 more');
    expect(said()).not.toContain('2 more and 2 more');
  });

  it('lists every object without the marks of the release before the yes to them', async () => {
    const objects = Array.from({ length: 40 }, (_, index) => `/ConfigMap//part-${index}`);
    answerPlans(fresh(answers.blocked({ ...answers.check('unmarked', 'fail', { blocks: true, title: 'Unmarked objects', objects }), accept: 'unmarked' })));
    await show('helm-rollback', { to: 'r3' });
    expect(rowsIn('Take over, without marks of this release:')).toEqual(objects.map(id => id.replace('/ConfigMap//', 'ConfigMap ')));
    expect(isOff('Roll back')).toBe(true);
  });

  it('says that nothing was sent when the question was declined, and offers it again after 30 seconds', async () => {
    answerPlans(fresh(answers.plan()));
    const answer = question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer({ status: 'denied' });
    expect(said()).toContain('Not approved');
    expect(isOff('Roll back')).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(isOff('Roll back')).toBe(false);
  });

  it('asks about a new plan after a declined question, and says how long to wait where the host asks nobody', async () => {
    await declined(async () => { answerPlans(fresh(answers.plan())); await show('helm-rollback', { to: 'r3' }); }, 'Roll back');
  });

  it.each([['before', false], ['after', true]])('goes to a run that ended at once, seen %s the answer to the call', async (_, answered) => {
    const plan = fresh(answers.plan()), ended = { ...answers.run('succeeded', { ended: '2026-12-23T19:10:01Z', steps: answers.stepsAt(7), outcome: { code: 'deployed', text: 'Done.', applied: 2, notApplied: 0, unknown: 0, stillRunning: [], notReady: [] } }), plan: plan.plan };
    answerPlans(plan);
    const answer = question(), { opened } = await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    if (answered) await answer({ status: 'ok' } as ActionOutcome);
    await tell(RUN, ended);
    if (!answered) await answer({ status: 'ok' } as ActionOutcome);
    expect(opened).toEqual([{ page: 'helm-run', params: { ...answers.release, plan: plan.plan } }]);
  });

  it('names no definition of a chart as not rolled back, because Helm changes none after the install', async () => {
    answerPlans(fresh(answers.plan({ notUndone: [{ kind: 'crd', name: 'gears.example.com' }, { kind: 'data', id: '/PersistentVolumeClaim//data', name: 'PersistentVolumeClaim/data' }] })));
    await show('helm-rollback', { to: 'r3' });
    expect(rowsIn('Not rolled back')).toEqual(['PersistentVolumeClaim dataData']);
  });

  it('finds its own run among those of other releases', async () => {
    const other = { ...answers.run('running'), metadata: { ...answers.release, name: 'another' } };
    fake.rows[RUN] = [record('helm:runs', other), record('helm:runs', answers.run('running', { run: 'RUN-OWN' }))];
    await show('helm-run');
    expect(status()).not.toContain('Unknown');
    expect(isOff('Stop rollback…')).toBe(false);
    question();
    await stops('Stop rollback…');
    expect(start.mock.calls[0]![0].request).toMatchObject({ reference: { address: { id: 'checkout' } } });
  });

  it('shows the sentence of a refusal, takes the plan for used, and shows what another plan says differently', async () => {
    const first = answers.plan(), second = answers.plan({ digest: 'two', objects: first.objects.slice(1), checks: [answers.check('record'), answers.check('access'), answers.check('dryRun')] });
    answerPlans(fresh(first), fresh(second));
    const answer = question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer({ status: 'error', code: 'CONFLICT', message: 'It conflicts.', fields: { '/plan': 'Deployment/checkout changed since the plan. Nothing was changed.' } });
    expect(said()).toContain('Refused: Deployment/checkout changed since the plan');
    expect(isOff('Roll back')).toBe(true);
    await press('Plan again');
    expect(said()).toContain('Plan changed: Deployment checkout');
    expect(isOff('Roll back')).toBe(true);
    await press('Look at the change');
    expect(isOff('Roll back')).toBe(false);
  });

  it('does not say that nothing happened when the answer was lost', async () => {
    answerPlans(fresh(answers.plan()));
    const answer = question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer({ status: 'error', code: 'RESET_REQUIRED', message: 'The connection changed.' });
    expect(said()).toContain('Result unknown: The connection changed');
    expect(said()).not.toContain('Not started');
    expect(buttons('Open run')).not.toHaveLength(0);
  });

  it.each([
    ['the host has no window to ask in', { status: 'error', code: 'UNAVAILABLE', message: 'The confirmation window is unavailable.' }, 'needs the desktop app'],
    ['the host could not ask', { status: 'error', code: 'CONFIRMATION_UNAVAILABLE', message: 'Omniview could not ask for a confirmation.' }, 'needs the desktop app'],
    ['Omniview was ending', { status: 'error', code: 'ENDING', message: 'It was ending.' }, 'Omniview or the connection was closing'],
    ['the host does not allow it, which nobody was asked', { status: 'denied', code: 'FORBIDDEN' } as unknown as ActionOutcome, 'not allowed'],
    ['too many questions are open', { status: 'error', code: 'RESOURCE_LIMIT', message: 'Too many confirmations are waiting.' }, 'too many open questions'],
    ['as many rollbacks run as may', { status: 'error', code: 'CONFLICT', message: 'It conflicts.', fields: { '/busy': 'Omniview runs 8 rollbacks already. Wait until one ends. Nothing was changed, and this plan can still be used.' } }, 'too many running changes'],
    ['the host is too old to let a change go on', { status: 'error', code: 'UNSUPPORTED', message: 'The operation is not supported.' }, 'needs a newer Omniview'],
  ] as const)('says that nothing was started when %s, opens no run and keeps the plan', async (_, outcome, why) => {
    answerPlans(fresh(answers.plan()));
    const answer = question();
    const { opened } = await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer(outcome);
    expect(said()).toContain(`Not started: ${why}`);
    expect(isOff('Roll back')).toBe(false);
    expect(buttons('Plan again')).toHaveLength(0);
    expect(buttons('Open run')).toHaveLength(0);
    expect(opened).toEqual([]);
  });

  describe('of a plan that deletes data', () => {
    const { planDeletesData: refused, planDeletesDataAccepted: accepted } = runs;
    const asked = () => call.mock.calls.map(([{ request }]) => (valueToJSON(request.input!) as { readonly accept?: readonly string[] }).accept);
    async function review(...plans: Parameters<typeof answerPlans>) {
      vi.setSystemTime(Date.parse(refused.made) + 10_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(refused.release, [2, 'deployed'], [1, 'superseded']))];
      answerPlans(...plans);
      return show('helm-rollback', { ...refused.release, to: 'r1' });
    }
    const accept = () => tick('Delete the data of');

    it('names what is lost, and starts only after a yes of its own', async () => {
      const last = fresh(accepted);
      await review(fresh(refused), last);
      expect(isOff('Roll back')).toBe(true);
      expect(said()).toContain('Delete the data ofPersistentVolumeClaim data');
      expect(tickOf('Delete the data of')?.checked).toBe(false);
      await accept();
      expect(asked()).toEqual([undefined, [YES]]);
      expect(start).not.toHaveBeenCalled();
      expect(tickOf('Delete the data of')?.checked).toBe(true);
      expect(said()).not.toContain('Plan changed');
      question();
      await press('Roll back');
      expect(sentTo(start).map(({ input }) => input)).toEqual([{ ...(last as { readonly execute?: { readonly input: object } }).execute?.input, ...LIMIT }]);
    });

    it('forgets the yes with every other plan', async () => {
      await review(fresh(refused), fresh(accepted), fresh(refused), fresh(accepted), fresh(refused));
      await accept();
      await accept();
      expect(isOff('Roll back')).toBe(true);
      await accept();
      expect(isOff('Roll back')).toBe(false);
      await limitTo('12');
      expect(isOff('Roll back')).toBe(false);
      await waitFor('hooks');
      expect(asked()).toEqual([undefined, [YES], undefined, [YES], undefined]);
      expect(isOff('Roll back')).toBe(true);
    });

    it.each([
      ['another object', { objects: ['/PersistentVolumeClaim//other'] }],
      // The words are the same, but the plugin saw that the object is a new one.
      ['another object of the same name', {}],
      ['what nobody can tell', { state: 'unknown' }],
    ])('takes no yes that was given before the plan was about %s', async (_, now) => {
      const news = { basis: 'other' }, made = refused.checks.map(item => item.id === 'deletesData' ? { ...item, ...now, accept: 'deletesData@2' } : item);
      await review(fresh(refused), fresh({ ...refused, ...news, checks: made, options: { ...refused.options, accept: [YES] } }), fresh({ ...accepted, ...news, options: { ...accepted.options, accept: ['deletesData@2'] }, checks: accepted.checks.map(item => item.id === 'deletesData' ? { ...item, ...now, blocks: false, accept: 'deletesData@2' } : item) }));
      await accept();
      const again = () => tickOf('state' in now ? 'maybe more than' : 'Delete the data of');
      expect([isOff('Roll back'), again()?.checked]).toEqual([true, false]);
      expect(said()).toContain('Plan changed: loss of data');
      await press('Look at the change');
      await tick('state' in now ? 'maybe more than' : 'Delete the data of');
      // The yes to the plan before is not sent any more.
      expect(asked()).toEqual([undefined, [YES], ['deletesData@2']]);
      expect([isOff('Roll back'), again()?.checked]).toEqual([false, true]);
    });

    it('asks for the same yes in other words when nobody can tell what goes', async () => {
      const { planDeletesUnknown: open, planDeletesUnknownAccepted: agreed } = runs;
      vi.setSystemTime(Date.parse(open.made) + 10_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(open.release, [4, 'deployed'], [3, 'superseded']))];
      answerPlans(fresh(open), fresh(agreed));
      await show('helm-rollback', { ...open.release, to: 'r3' });
      expect(isOff('Roll back')).toBe(true);
      expect(said()).toContain('Delete data, maybe more thanPersistentVolumeClaim data-db-1');
      await tick('maybe more than');
      expect(asked()).toEqual([undefined, [YES]]);
      expect(tickOf('maybe more than')?.checked).toBe(true);
      expect(isOff('Roll back')).toBe(false);
    });

    it('offers no yes while something else blocks', async () => {
      await review(fresh({ ...refused, checks: [...refused.checks, answers.check('access', 'fail', { blocks: true })] }));
      expect(tickOf('Delete the data of')?.getAttribute('aria-disabled')).toBe('true');
      await tick('Delete the data of');
      expect(asked()).toEqual([undefined]);
    });
  });

  it.each([['a rollback', 'helm-rollback', 'Roll back'], ['an upgrade', 'helm-upgrade', 'Upgrade']])('says nothing new from the press on %s until the page of its run stands', async (_, page, verb) => {
    const plan = fresh(page === 'helm-upgrade' ? upgrades.plan() : answers.plan());
    answerPlans(plan);
    const answer = question(), { opened } = await show(page, { to: 'r3', ...(page === 'helm-upgrade' ? { source: 'release', step: 'review' } : {}) }), body = () => document.querySelector('header')!.parentElement!.textContent.replace(document.querySelector('header')!.textContent, '').replace(/\d+ s ago/g, '');
    if (page === 'helm-upgrade' && buttons('Values').length) { await press('Values'); await press('Review'); }
    const before = body();
    await press(verb);
    expect([body(), said().includes('Starting')]).toEqual([before, true]);
    await answer({ status: 'ok', value: jsonToValue(null), activityId: 'activity-1' } as ActionOutcome);
    expect(body()).toBe(before);
    await tell(DETAIL, answers.detail([8, 'pending-upgrade'], [7, 'failed'], [6, 'deployed'], [3, 'superseded']));
    expect(body()).toBe(before);
    await tell(RUN, { ...(page === 'helm-upgrade' ? upgrades : answers).run('checking'), plan: plan.plan });
    expect(body()).toBe(before);
    expect(said()).not.toMatch(/already used|Run in progress|(Upgrade|Rollback) started|out of date/i);
    await tell(RUN, { ...(page === 'helm-upgrade' ? upgrades : answers).run('running'), plan: plan.plan });
    expect(opened).toHaveLength(1);
    expect(body()).toBe(before);
  });

  it('says that it started when the call answered and no run came, and nothing of the end', async () => {
    answerPlans(fresh(answers.plan()));
    const answer = question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer({ status: 'ok', value: jsonToValue(null), activityId: 'activity-1' } as ActionOutcome);
    expect(said()).not.toContain('Rollback started');
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(said()).toContain('Rollback started');
    expect(said()).not.toMatch(/Rolled back|is deployed|rollback ended/);
    expect(isOff('Roll back')).toBe(true);
    expect(buttons('Open run')).toHaveLength(1);
  });

  it('says why there is no plan when the release is too large for one', async () => {
    call.mockRejectedValue(rejection('RESOURCE_LIMIT', 'The release has more than 100 hooks.'));
    await show('helm-rollback', { to: 'r3' });
    expect(said()).toContain('No plan: The release has more than 100 hooks');
    expect(isOff('Roll back')).toBe(true);
  });

  it('does not take every UNAVAILABLE for that: a plugin can go away in the middle', async () => {
    answerPlans(fresh(answers.plan()));
    const answer = question();
    await show('helm-rollback', { to: 'r3' });
    await press('Roll back');
    await answer({ status: 'error', code: 'UNAVAILABLE', message: 'The plugin is not available.' });
    expect(said()).not.toContain('Not started');
    expect(said()).toContain('Result unknown');
  });

  it('makes a plan again that expired, and says what is different or that nothing is', async () => {
    const first = answers.plan();
    answerPlans(fresh(first), fresh(answers.plan({ expires: '2026-12-23T19:45:00Z' })), fresh(answers.plan({ basis: 'two', digest: 'two', expires: '2026-12-23T20:45:00Z', objects: first.objects.slice(1) })));
    await show('helm-rollback', { to: 'r3' });
    expect(call).toHaveBeenCalledTimes(1);
    await later(15 * 60_000 + 30_000);
    expect(call).toHaveBeenCalledTimes(2);
    expect(said()).toContain('Plan unchanged');
    expect(isOff('Roll back')).toBe(false);
    await later(20 * 60_000 + 30_000);
    expect(call).toHaveBeenCalledTimes(3);
    expect(said()).toContain('Plan changed: Deployment checkout');
    expect(start).not.toHaveBeenCalled();
  });

  it('goes on saying what changed while plans are made again by themselves', async () => {
    const first = answers.plan(), other = { basis: 'two', digest: 'two', objects: first.objects.slice(1) };
    answerPlans(fresh(first), fresh(answers.plan({ ...other, expires: '2026-12-23T19:45:00Z' })), fresh(answers.plan({ ...other, expires: '2026-12-23T20:45:00Z' })));
    await show('helm-rollback', { to: 'r3' });
    await later(15 * 60_000 + 30_000);
    await later(20 * 60_000 + 30_000);
    expect(call).toHaveBeenCalledTimes(3);
    expect(said()).toContain('Plan changed: Deployment checkout');
  });

  it('asks for the yes once more when a plan was made again', async () => {
    const { planDeletesData: refused, planDeletesDataAccepted: accepted } = runs;
    vi.setSystemTime(Date.parse(refused.made) + 10_000);
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(refused.release, [2, 'deployed'], [1, 'superseded']))];
    answerPlans(fresh(refused), fresh(accepted), fresh({ ...refused, head: { ...refused.head, revision: 3 } }));
    await show('helm-rollback', { ...refused.release, to: 'r1' });
    await tick('Delete the data of');
    expect(isOff('Roll back')).toBe(false);
    await tell(DETAIL, answers.detailOf(refused.release, [3, 'deployed'], [2, 'superseded'], [1, 'superseded']));
    expect(call).toHaveBeenCalledTimes(3);
    expect([isOff('Roll back'), tickOf('Delete the data of')?.checked]).toEqual([true, false]);
  });

  it('does not make one plan after another when a plan is over as it comes', async () => {
    answerPlans(...Array.from({ length: 9 }, () => fresh(answers.plan({ expires: '2026-12-23T19:00:00Z' }))));
    await show('helm-rollback', { to: 'r3' });
    await through(5 * 60_000);
    expect(call).toHaveBeenCalledTimes(1);
    expect(said()).toContain('Plan expired');
  });

  describe('the button', () => {
    const button = () => buttons('Roll back')[0]!, waits = (time: number) => act(async () => { await vi.advanceTimersByTimeAsync(time); });
    const ready = async () => { answerPlans(fresh(answers.plan()), fresh(answers.plan({ digest: 'two', expires: '2026-12-23T19:45:00Z', head: { ...answers.plan().head, revision: 8, status: 'deployed' } }))); question(); await show('helm-rollback', { to: 'r3' }); };

    it('says where it works', async () => {
      await ready();
      expect(wholeName(button())).toBe('Roll back on work / shop');
    });
    it('does nothing for the second press of a double press on the page before', async () => {
      await ready();
      await waits(300);
      fireEvent.pointerDown(button()); fireEvent.click(button());
      expect(start).not.toHaveBeenCalled();
      await waits(700);
      fireEvent.pointerDown(button()); fireEvent.click(button()); fireEvent.pointerDown(button()); fireEvent.click(button());
      expect(start).toHaveBeenCalledTimes(1);
    });
    it('does nothing for a press that began before the plan on screen', async () => {
      await ready();
      await waits(700);
      fireEvent.pointerDown(button());
      await tell(DETAIL, answers.detail([8, 'deployed'], [7, 'failed'], [6, 'superseded'], [3, 'superseded']));
      expect(call).toHaveBeenCalledTimes(2);
      await waits(700);
      fireEvent.click(button());
      expect(start).not.toHaveBeenCalled();
      await press('Look at the change');
      fireEvent.pointerDown(button()); fireEvent.click(button());
      expect(start).toHaveBeenCalledTimes(1);
    });
    it('runs from the keyboard and from a screen reader, and not for a key that is held', async () => {
      await ready();
      await waits(700);
      fireEvent.keyDown(button(), { key: 'Enter', repeat: true }); fireEvent.click(button());
      expect(start).not.toHaveBeenCalled();
      fireEvent.click(button());
      expect(start).toHaveBeenCalledTimes(1);
      cleanup(); start.mockClear();
      await ready();
      await waits(700);
      fireEvent.keyDown(button(), { key: 'Enter' }); fireEvent.click(button());
      expect(start).toHaveBeenCalledTimes(1);
    });
    it('starts after the clock of the computer was set back', async () => {
      await ready();
      await waits(700);
      vi.setSystemTime(Date.now() - 3_600_000);
      fireEvent.pointerDown(button()); fireEvent.click(button());
      await settle();
      expect(start).toHaveBeenCalledTimes(1);
    });
    it('is not what Enter in a field presses, and does not take the focus', async () => {
      await ready();
      await waits(700);
      const limit = document.querySelector<HTMLInputElement>('input[inputmode="numeric"], input[role="spinbutton"], input[type="number"]')!;
      limit.focus();
      fireEvent.keyDown(limit, { key: 'Enter' }); fireEvent.keyUp(limit, { key: 'Enter' });
      await settle();
      expect(start).not.toHaveBeenCalled();
      expect([limit.closest('form'), document.activeElement === button()]).toEqual([null, false]);
    });
  });

  it('says that the release changed since the plan was made', async () => {
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3' });
    await tell(DETAIL, answers.detail([8, 'deployed'], [7, 'failed'], [6, 'superseded'], [3, 'superseded']));
    expect(said()).toContain('Plan out of date: r8 is newer');
    expect(isOff('Roll back')).toBe(true);
  });

  it('does not take a record that is older than the plan for a change', async () => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([6, 'deployed'], [3, 'superseded']))];
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3' });
    expect(isOff('Roll back')).toBe(false);
    await tell(DETAIL, answers.detail([7, 'failed'], [6, 'deployed'], [3, 'superseded']));
    expect(isOff('Roll back')).toBe(false);
  });

  it('is held in a second window while the run of the first one goes on', async () => {
    answerPlans(fresh(answers.plan()));
    const { opened } = await show('helm-rollback', { to: 'r3' });
    await tell(RUN, { ...answers.run('running'), plan: 'PLAN-OF-THE-OTHER-WINDOW' });
    expect(said()).toContain('Another run in progress');
    expect(isOff('Roll back')).toBe(true);
    expect(opened).toEqual([]);
  });

  it('shows what a plan says differently that was made again because the connection came back as another one', async () => {
    const first = answers.plan();
    answerPlans(fresh(first), fresh(answers.plan({ digest: 'two', objects: first.objects.slice(1) })));
    await show('helm-rollback', { to: 'r3' });
    const [again] = fake.rows[DETAIL] as HostRecord[];
    fake.rows[DETAIL] = [{ ...again, key: 'row:after-the-reconnect' }];
    await act(async () => { deliver(); });
    await settle();
    expect(said()).toContain('Plan changed: Deployment checkout');
  });

  describe('a plan that took the place of the one on screen', () => {
    const first = answers.plan(), added = ['x', 'y', 'z'].map(name => ({ ...first.objects[0]!, id: `/ConfigMap//${name}`, kind: 'ConfigMap', name, namespace: 'shop' }));
    const other = { basis: 'two', digest: 'two', expires: '2026-12-23T23:45:00Z', objects: [...first.objects, ...added] };
    const click = (name: string) => { const [item] = buttons(name); fireEvent.pointerDown(item!); fireEvent.click(item!); };
    const marked = () => [...document.querySelectorAll('tr, [role="row"]')].filter(row => row.textContent.includes('New in plan')).map(row => ['x', 'y', 'z'].find(name => row.textContent.includes(`ConfigMap${name}`) || row.textContent.includes(name)));

    it('starts nothing until a person looked at what is new in it, however long they wait', async () => {
      answerPlans(fresh(first), fresh(answers.plan(other)));
      question();
      await show('helm-rollback', { to: 'r3' });
      await later(15 * 60_000 + 30_000);
      expect(said()).toContain('Plan changed: ConfigMap x and 2 more');
      expect(document.querySelector('header')?.textContent).toContain('Plan changed');
      for (const time of [750, 60_000]) {
        await through(time);
        click('Roll back');
        expect(start).not.toHaveBeenCalled();
      }
      expect(marked()).toHaveLength(3);
      click('Look at the change');
      await settle();
      expect(marked()).toHaveLength(3);
      click('Roll back');
      expect(start).toHaveBeenCalledTimes(1);
      const [{ input }] = sentTo(start) as unknown as [{ input: { plan: string } }];
      expect(input.plan).toBe(`PLAN-${serial}`);
    });

    it('waits for the look at the first of two as well, and says all that is new since', async () => {
      answerPlans(fresh(first), fresh(answers.plan({ ...other, expires: '2026-12-23T19:45:00Z', objects: [...first.objects, added[0]!] })), fresh(answers.plan({ ...other, basis: 'three', digest: 'three' })));
      await show('helm-rollback', { to: 'r3' });
      await later(15 * 60_000 + 30_000);
      await later(20 * 60_000 + 30_000);
      expect(call).toHaveBeenCalledTimes(3);
      expect(said()).toContain('Plan changed: ConfigMap x and 2 more');
      expect(isOff('Roll back')).toBe(true);
    });

    const stands = () => [call.mock.calls.length, isOff('Roll back'), said().includes('Plan changed: ConfigMap x and 2 more')];

    it('stays news when a person changes an option instead of looking', async () => {
      const options = { ...first.options, wait: 'hooks' };
      answerPlans(fresh(first), fresh(answers.plan(other)), fresh(answers.plan({ ...other, digest: 'a', options })), fresh(answers.plan({ ...other, digest: 'b', options: { ...options, onFailure: 'removeCreated' } })));
      await show('helm-rollback', { to: 'r3' });
      await later(15 * 60_000 + 30_000);
      expect(stands()).toEqual([2, true, true]);
      await limitTo('10');
      expect(stands()).toEqual([2, true, true]);
      await waitFor('hooks');
      expect(stands()).toEqual([3, true, true]);
      fireEvent.change([...document.querySelectorAll('select')].find(item => item.textContent.includes('Delete created objects'))!, { target: { value: 'removeCreated' } });
      await settle();
      expect(stands()).toEqual([4, true, true]);
      await press('Roll back');
      expect(start).not.toHaveBeenCalled();
      await press('Look at the change');
      expect(isOff('Roll back')).toBe(false);
    });

    it('is news where the cluster changed together with what is waited for, which changes no object', async () => {
      answerPlans(fresh({ ...first, basis: 'one' }), fresh(answers.plan({ basis: 'one', digest: 'a', options: { ...first.options, wait: 'hooks' } })), fresh(answers.plan(other)));
      await show('helm-rollback', { to: 'r3' });
      await waitFor('hooks');
      expect([call.mock.calls.length, isOff('Roll back'), said().includes('Plan changed')]).toEqual([2, false, false]);
      await waitFor('workloads');
      expect(stands()).toEqual([3, true, true]);
    });

    it('takes no look that was meant for the plan before it', async () => {
      answerPlans(fresh(first), fresh(answers.plan({ ...other, expires: '2026-12-23T19:45:00Z' })), fresh(answers.plan({ ...other, basis: 'three', digest: 'three' })));
      await show('helm-rollback', { to: 'r3' });
      await later(15 * 60_000 + 30_000);
      const [look] = buttons('Look at the change');
      fireEvent.pointerDown(look!);
      await later(20 * 60_000 + 30_000);
      expect(call).toHaveBeenCalledTimes(3);
      fireEvent.click(look!);
      expect(isOff('Roll back')).toBe(true);
      await press('Look at the change');
      expect(isOff('Roll back')).toBe(false);
    });

    it('is compared only with a plan that was on this review: not with one of the values, of an earlier text or of an earlier visit', async () => {
      const plan = (basis: string, tag: string, more: object = {}) => upgrades.plan({ basis, digest: basis, expires: '2026-12-23T23:45:00Z', objects: [...upgrades.plan().objects, { ...upgrades.plan().objects[0]!, id: `/ConfigMap//${tag}`, kind: 'ConfigMap', name: tag }], ...more });
      answerPlans(fresh(plan('empty', 'a')), fresh(plan('typed', 'b')), fresh(plan('retyped', 'c', { expires: '2026-12-23T19:45:00Z' })), fresh(plan('cluster', 'd')));
      const type = async (text: string) => { fireEvent.change(document.querySelector('textarea[aria-label="Your values"]')!, { target: { value: text } }); await settle(); };
      const plans = () => call.mock.calls.filter(([{ request }]) => request.action === 'helm.release.upgrade.plan').length, stands = () => [plans(), isOff('Upgrade'), said().includes('Plan changed')];
      await show('helm-upgrade');
      await press('Values');
      expect(plans()).toBe(1);
      // Typed, and to the review at once: the plan of the values without it is still there as the page opens.
      await type('tag: one');
      await press('Review');
      expect(stands()).toEqual([2, false, false]);
      fireEvent.click([...document.querySelectorAll('[aria-label="Upgrade steps"] button')].find(item => item.textContent.includes('Values'))!);
      await settle();
      await type('tag: two');
      await press('Review');
      expect(stands()).toEqual([3, false, false]);
      await later(40 * 60_000);
      expect(stands()).toEqual([4, true, true]);
      expect(said()).toContain('Plan changed: ConfigMap');
    });
  });

  describe('of a plan that deletes a definition', () => {
    const { rollback, rollbackAccepted, rollbackOfTwo, upgrade, upgradeAccepted, upgradeMakesOne } = definitions, plenty = 'Deletes every Widget in the cluster';
    const field = (word: string) => [...document.querySelectorAll('label')].find(item => item.textContent.startsWith(`Type ${word} to confirm`))?.control as HTMLInputElement | null | undefined;
    const type = async (word: string, value: string) => { fireEvent.change(field(word)!, { target: { value } }); await settle(); };
    const open = async (page: 'helm-rollback' | 'helm-upgrade', ...plans: readonly { readonly head: { readonly revision: number } }[]) => {
      const newest = plans[0]!.head.revision;
      vi.setSystemTime(Date.parse(rollback.made) + 10_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(rollback.release, ...([[3, 'superseded'], [2, 'superseded'], [1, 'superseded']] as const).filter(([revision]) => revision <= newest).map(([revision, state]) => [revision, revision === newest ? 'deployed' : state] as const)))];
      fake.rows[RUN] = [];
      answerPlans(...plans.map(plan => fresh(plan as object)));
      await show(page, { ...rollback.release, ...(page === 'helm-rollback' ? { to: 'r1' } : {}) });
      if (page === 'helm-upgrade') { await press('Values'); await press('Review'); }
    };

    const accepts = () => call.mock.calls.map(([{ request }]) => (valueToJSON(request.input!) as { readonly accept?: readonly string[] }).accept);

    it.each([['Roll back', 'helm-rollback', rollback, rollbackAccepted], ['Upgrade', 'helm-upgrade', upgrade, upgradeAccepted]] as const)('takes its typed name as the one yes, and takes it back with the text: %s', async (verb, page, plan, accepted) => {
      await open(page, plan, accepted, plan, accepted);
      expect(rowsIn('Deleted definitions')).toEqual([`widgets.x.test${plenty}`]);
      expect([ticks().length, said().includes('Delete the data of')]).toEqual([0, false]);
      for (const wrong of ['w', 'widgets', 'web', 'Widgets.x.test']) {
        await type('widgets.x.test', wrong);
        await press(verb);
      }
      expect(accepts()).toEqual([undefined]);
      await type('widgets.x.test', 'widgets.x.test');
      expect([accepts().at(-1), isOff(verb), field('widgets.x.test')!.value]).toEqual([[YES], false, 'widgets.x.test']);
      expect(said()).not.toMatch(/Plan (un)?changed/);
      await type('widgets.x.test', 'widgets.x.tes');
      expect([accepts().at(-1), isOff(verb)]).toEqual([undefined, true]);
      await type('widgets.x.test', 'widgets.x.test');
      expect(isOff(verb)).toBe(false);
      await enterEverywhere();
      expect(start).not.toHaveBeenCalled();
      question();
      await press(verb);
      expect(start).toHaveBeenCalledTimes(1);
    });

    it('is typed again where a person comes back to the review, though the plan has the yes', async () => {
      await open('helm-upgrade', upgrade, upgradeAccepted);
      await type('widgets.x.test', 'widgets.x.test');
      expect(isOff('Upgrade')).toBe(false);
      fireEvent.click([...document.querySelectorAll('[aria-label="Upgrade steps"] button')].find(item => item.textContent.includes('Values'))!);
      await settle();
      await press('Review');
      expect([field('widgets.x.test')!.value, isOff('Upgrade')]).toEqual(['', true]);
      await type('widgets.x.test', 'wrong');
      await press('Upgrade');
      expect(start).not.toHaveBeenCalled();
      await type('widgets.x.test', 'widgets.x.test');
      expect(isOff('Upgrade')).toBe(false);
    });

    it('is typed again where the plan that has the yes is about something else', async () => {
      await open('helm-rollback', rollback, { ...rollbackAccepted, basis: 'other' });
      await type('widgets.x.test', 'widgets.x.test');
      await press('Look at the change');
      expect([field('widgets.x.test')!.value, isOff('Roll back')]).toEqual(['', true]);
    });

    it('is asked for once more when the plan was made again', async () => {
      await open('helm-rollback', rollback, rollbackAccepted, { ...rollback, expires: '2026-12-24T18:15:00Z' });
      await type('widgets.x.test', 'widgets.x.test');
      expect(isOff('Roll back')).toBe(false);
      await later(16 * 60_000);
      expect([call.mock.calls.length, field('widgets.x.test')!.value, isOff('Roll back')]).toEqual([3, '', true]);
    });

    it('keeps the tick of what else goes, without the definition, and needs both', async () => {
      const claim = '/PersistentVolumeClaim//data', more = <T extends typeof rollback | typeof rollbackAccepted>(plan: T) => ({ ...plan, basis: 'more', checks: plan.checks.map(item => item.id === 'deletesData' ? { ...item, objects: [...item.objects, claim] } : item) });
      await open('helm-rollback', more(rollback), more(rollbackAccepted));
      expect(rowsIn('Delete the data of')).toEqual(['PersistentVolumeClaim data']);
      await tick('Delete the data of');
      expect(isOff('Roll back')).toBe(true);
      await type('widgets.x.test', 'widgets.x.test');
      expect(isOff('Roll back')).toBe(false);
    });

    it('takes the number of several', async () => {
      await open('helm-rollback', { ...rollbackOfTwo, ready: false, execute: undefined, options: rollback.options, checks: rollbackOfTwo.checks.map(item => item.id === 'deletesData' ? { ...item, state: 'fail', blocks: true } : item) } as unknown as typeof rollback, rollbackOfTwo);
      expect(rowsIn('Deleted definitions')).toHaveLength(2);
      expect(isOff('Roll back')).toBe(true);
      await type('2', '2');
      expect(isOff('Roll back')).toBe(false);
    });

    it('says before an upgrade what the rollback after its failure deletes, and takes the tick for that', async () => {
      await open('helm-upgrade', upgradeMakesOne);
      expect(rowsIn('Delete the data of')).toEqual([`CustomResourceDefinition widgets.x.test${plenty}On rollback`]);
      expect([field('widgets.x.test'), isOff('Upgrade')]).toEqual([undefined, false]);
    });

    it('says of a rollback that takes away what it made which definition goes when it fails', async () => {
      await open('helm-rollback', { ...rollback, ready: true, execute: rollbackAccepted.execute, checks: rollback.checks.filter(({ id }) => id !== 'deletesData'), options: { ...rollback.options, onFailure: 'removeCreated' }, objects: rollback.objects.map(item => ({ ...item, action: item.kind === 'CustomResourceDefinition' ? 'create' : item.action })) } as unknown as typeof rollback);
      expect(rowsIn('Definitions deleted after a failure')).toEqual([`widgets.x.test${plenty}`]);
      expect(isOff('Roll back')).toBe(false);
    });
  });

  it('calls a plan the same whose chart only drew other names and passwords', () => {
    const { objects: [first, ...others], hooks } = upgrades.plan(), drawn = (name: string) => ({ ...first, id: `/ConfigMap//${name}`, name, renders: 'once' });
    const plan = (name: string, more: object = {}) => upgradePlanOf(jsonToValue({ ...upgrades.plan(), digest: name, basis: 'same', objects: [first, ...others, drawn(name)], hooks: [...hooks, { ...hooks[0], id: `batch/Job//${name}`, name, renders: 'once' }], ...more }), answers.release, '2.10.0')!.plan;
    expect(movedBetween(plan('one'), plan('two'))).toEqual([]);
    expect(movedBetween(plan('one'), plan('two', { basis: 'other', objects: [...others, drawn('two')] }))).toEqual([titleIn(first!.id)]);
    expect(movedBetween(plan('one'), plan('two', { basis: 'other' }))).toEqual(['a hidden value']);
  });

  it('cannot start while the connection is closed', async () => {
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3' });
    fake.connection = 'disconnected';
    await act(async () => { deliver(); });
    expect(isOff('Roll back')).toBe(true);
    expect(said()).toContain('Not connected');
  });

  it('cannot start while the cluster does not answer, and can again when it does', async () => {
    answerPlans(fresh(answers.plan()));
    await show('helm-rollback', { to: 'r3' });
    await tell(DETAIL, undefined, { phase: 'ready', coverage: 'unknown' });
    expect(said()).toContain('Cluster not responding');
    expect(isOff('Roll back')).toBe(true);
    await tell(DETAIL, undefined);
    expect(isOff('Roll back')).toBe(false);
  });
});

describe('the run', () => {
  type Told = { readonly metadata: typeof answers.release; readonly started?: string; readonly record?: object | null };
  /** The page of the release that a record is about, ten seconds after its run began. */
  async function open(run: Told, newest: readonly (readonly [number, string])[] = [[3, 'failed'], [2, 'deployed'], [1, 'superseded']], more: Record<string, string> = {}) {
    if (run.started) vi.setSystemTime(Date.parse(run.started) + 10_000);
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(run.metadata, ...newest))];
    fake.rows[RUN] = [record('helm:runs', run)];
    return show('helm-run', { ...run.metadata, ...more });
  }
  const pending = [[3, 'pending-rollback'], [2, 'deployed'], [1, 'superseded']] as const;

  it('shows the step in progress, what it waits for with its limit, and the time that passes', async () => {
    await open(runs.waiting, pending);
    expect(status()).toContain('Readiness0:09 / 1:00');
    expect(status()).toContain('Deployment web');
    expect(document.querySelector('header')?.textContent ?? said()).toContain('0:10');
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(document.querySelector('header')?.textContent ?? said()).toContain('0:13');
    expect(status()).toContain('0:12 / 1:00');
  });

  it('claims no success before the record does', async () => {
    const { metadata } = runs.succeeded;
    await open({ ...runs.waiting, metadata }, pending);
    expect(said()).not.toContain('Deployed');
    await tell(RUN, runs.succeeded);
    expect(said()).toContain('Deployed');
    for (const fact of ['4/4', 'r3 deployed', 'r2 superseded']) expect(status()).toContain(fact);
    expect(buttons('Stop rollback…')).toHaveLength(0);
  });

  it('comes back to the same run after a person left the page', async () => {
    const { unmount } = await open(runs.applying, pending);
    expect(status()).toContain('ConfigMap web-many-21');
    unmount();
    fake.rows[RUN] = [record('helm:runs', runs.stoppedInApply)];
    await show('helm-run', runs.applying.metadata);
    expect(status()).toContain('24/153');
  });

  it('asks for a stop on the run itself, says that it was asked for only when the run does, and then what was applied', async () => {
    await open(runs.applying, pending);
    const answer = question();
    await stops('Stop rollback…');
    expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: runs.applying.run } }]);
    expect(status()).not.toContain('Stop requested');
    await tell(RUN, { ...runs.applying, state: 'stopping', text: runs.stopping.text, stop: runs.stopping.stop });
    expect(status()).toContain('Stop requested');
    expect(isOff('Stop rollback…')).toBe(true);
    await answer({ status: 'ok', value: jsonToValue({ state: 'stopping' }) });
    expect(status()).toContain('Stop requested');
    await tell(RUN, runs.stoppedInApply);
    for (const fact of ['Stopped in Omniview', '24/153', 'r3 failed', 'r2 superseded']) expect(status()).toContain(fact);
    expect(status()).not.toContain('Failed');
  });

  it.each([
    ['before the first change', runs.stoppedBefore, ['Stopped before the first change', '0/4', 'r3 not stored'], []],
    ['in a hook', runs.stoppedInHook, ['0/4', 'May still run: Job web-hook', 'r2 deployed'], []],
    ['in the wait', runs.stoppedInWait, ['4/4', 'r3 failed'], ['May still run']],
  ] as const)('says exactly what a stop %s left', async (_, run, told, never) => {
    await open(run);
    for (const line of told) expect(status()).toContain(line);
    for (const line of [...never, 'Failed']) expect(status()).not.toContain(line);
  });

  it('keeps its view and its places from the start to the end, and an end that failed calls at the other view', async () => {
    const { hookFailed: end } = runs, chosen = () => document.querySelector('[aria-label="Evidence"] [aria-checked="true"]')!.textContent, places = () => [...document.querySelector('[aria-label="Run status"]')!.parentElement!.children].map(item => item.getAttribute('aria-label')), lines = () => document.querySelector('[aria-label="Run status"]')!.childElementCount;
    const queued = end.steps.map(step => ({ ...step, state: 'queued', result: '', text: '', started: '', ended: '' }));
    await open({ ...end, state: 'checking', ended: '', outcome: null, steps: queued } as unknown as Told, pending);
    const first = [chosen(), places(), lines()];
    expect(first).toEqual(['Rollout', ['Run status', 'Run steps'], 2]);
    await tell(RUN, runs.hookActive);
    expect([chosen(), places(), lines()]).toEqual(first);
    await tell(RUN, end);
    expect([chosen(), places(), lines()]).toEqual(first);
    expect([...document.querySelectorAll('[aria-label="Evidence"] [role="radio"]')].map(item => item.textContent)).toContain('Events1');
  });

  it('says that nothing changed only where no object, hook, data or revision came of the run', async () => {
    const { internal, hookFailed } = runs, { outcome } = internal;
    await open({ ...internal, record: null }, pending);
    expect(status()).toContain('Nothing changed');
    for (const more of [{ record: hookFailed.record }, { steps: hookFailed.steps }, { outcome: { ...outcome, lostData: ['PersistentVolumeClaim/a'] } }, { outcome: { ...outcome, left: ['Secret/a'] } }, { outcome: { ...outcome, stillRunning: ['batch/Job//a'] } }, { outcome: { ...outcome, applied: 1 } }]) {
      await tell(RUN, { ...internal, record: null, ...more });
      expect([JSON.stringify(more).slice(0, 60), status().includes('Nothing changed'), /\d\/\d/.test(status())]).toEqual([JSON.stringify(more).slice(0, 60), false, true]);
    }
  });

  it.each([['stopped', 'Rollback stopped'], ['refused', 'Rollback refused'], ['unknown', 'Rollback result unknown'], ['failed', 'Rollback failed']])('says before everything else that the rollback %s', async (how, words) => {
    const end = upgrades.rolledBack(how), { outcome } = end as unknown as { outcome: object };
    await open(upgrades.run('running'), pending);
    await tell(RUN, { ...end, outcome: { ...outcome, lostData: ['PersistentVolumeClaim/a'] } });
    expect(status()).toMatch(new RegExp(`${words}.*Data deleted: .*r8 failed`));
  });

  it('says first what a person has to act on, and leads from a view without Pods to why', async () => {
    const end = upgrades.rolledBack('failed'), { outcome } = end as unknown as { outcome: object };
    await open(upgrades.run('running'), pending);
    await tell(RUN, { ...end, outcome: { ...outcome, lostData: ['PersistentVolumeClaim/a', 'PersistentVolumeClaim/b'], stillRunning: ['batch/Job//migrate'], left: ['Secret/token'] } });
    expect(status()).toMatch(/Rollback failed: .*Data deleted: PersistentVolumeClaim\/a and PersistentVolumeClaim\/b.*May still run: Job migrate.*1 left in cluster.*r8 failed.*r9 failed/);
    expect(status()).not.toContain('Nothing changed');
    await press('Show events');
    expect(document.querySelector('[aria-label="Evidence"] [aria-checked="true"]')!.textContent).toMatch(/^Events/);
  });

  it.each([['create', 0], ['change', 1]])('leads to an object that could not be applied only when it was there, planned as %s', async (planned, open_) => {
    const step = { id: 'apply:apps/Deployment//checkout', phase: 'apply', kind: 'object', object: 'apps/Deployment//checkout', name: 'Deployment/checkout', planned, state: 'failed', result: 'failed', text: 'This login may not create deployments.apps in shop.', started: '2026-12-23T19:10:01Z', ended: '2026-12-23T19:10:02Z' };
    await open(upgrades.run('failed', { ended: '2026-12-23T19:10:09Z', steps: [step], record: { revision: 8, status: 'failed', settled: true }, outcome: { code: 'denied', text: 'This login may not create deployments.apps in shop: Deployment/checkout.', applied: 0, notApplied: 1, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no', rollbackReason: '', lostData: [] } }));
    expect(buttons('Open Deployment')).toHaveLength(open_);
  });

  // The page has the sign-in of every page of a release, and none of its own: one press begins one login.
  it.each([['the connection', undefined], ['the cluster', { phase: 'denied', error: { code: 'UNAUTHORIZED', message: 'x' } }]])('has the way to sign in while %s wants a login, and one press begins one', async (_, refused) => {
    await open(upgrades.run('running'), pending);
    expect(buttons('Sign in')).toHaveLength(0);
    fake.pressed = 0;
    if (refused) { fake.state[DETAIL] = refused; fake.state[RUN] = refused; } else fake.connection = 'unauthorized';
    await act(async () => { deliver(); });
    expect(buttons('Sign in')).toHaveLength(1);
    await press('Sign in');
    await settle();
    expect(fake.pressed).toBe(1);
    fake.connection = 'connected';
    delete fake.state[DETAIL]; delete fake.state[RUN];
  });

  it('keeps the word for how a run ended at the top when the cluster goes away after it, and for one that goes on says none', async () => {
    const state = () => drawnIn(document.querySelector('header'));
    await open(runs.stoppedInHook, pending);
    expect(state()).toContain('Stopped');
    await tell(RUN, undefined, { phase: 'unavailable' } as Partial<DataState>);
    expect(state()).toContain('Stopped');
    expect(state()).not.toContain('Unknown');
    expect(status()).toContain('Stopped in Omniview');
    expect(status()).toContain('May still run: Job web-hook');
    cleanup();
    fake.state[RUN] = undefined;
    await open(runs.applying, pending);
    await tell(RUN, undefined, { phase: 'unavailable' } as Partial<DataState>);
    expect(state()).toContain('Unknown');
  });

  describe('while the login is gone', () => {
    const refused = { phase: 'denied', error: { code: 'UNAUTHORIZED', message: 'x' } };
    async function signedOut(run: string) {
      await open(upgrades.run('running', { run, plan: `PLAN-${run}` }), pending);
      fake.rows[RUN] = []; fake.state[DETAIL] = refused; fake.state[RUN] = refused;
      await act(async () => { deliver(); });
      expect(buttons('Sign in')).toHaveLength(1);
    }
    afterEach(() => { delete fake.state[DETAIL]; delete fake.state[RUN]; });

    it('has the host stop the run that was started here, by its record in Activity', async () => {
      const stopRun = fake.stopRun = vi.fn(async (_: StopRunTargetV1) => 'reached' as const), release = record('helm:releases', answers.detail([6, 'deployed']));
      start.mockResolvedValueOnce({ status: 'ok', value: jsonToValue(null), activityId: 'activity-1' });
      send('kubernetes', release, 'PLAN-RUN-MINE', { action: 'helm.release.upgrade', input: jsonToValue({}) });
      await signedOut('RUN-MINE');
      await press('Stop upgrade…');
      expect(stopRun.mock.calls).toEqual([[{ reference: release.record.reference, activityId: 'activity-1' }]]);
      expect(status()).toContain('Stop sent');
    });

    // The one that was seen can be over, and the host would find a newer one by the release.
    // The runtime answers a login that is refused before anything is sent as `denied`, in the word of a no.
    it.each([[true, { status: 'error', code: 'UNAUTHORIZED', message: 'x' }], [false, { status: 'error', code: 'UNAUTHORIZED', message: 'x' }], [true, { status: 'denied' }]] as const)('names a run that was only seen by its own id, and not by its release, where the host stops runs: %s, and the answer is %o', async (hosts, refusal) => {
      const stopRun = vi.fn(async (_: StopRunTargetV1) => 'reached' as const);
      if (hosts) fake.stopRun = stopRun;
      await signedOut(`RUN-SEEN-${hosts}-${refusal.status}`);
      const answer = question();
      await stops('Stop upgrade…');
      await answer(refusal);
      expect(stopRun).not.toHaveBeenCalled();
      expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: `RUN-SEEN-${hosts}-${refusal.status}` } }]);
      expect(status()).toContain('Stop it in Activity');
      expect(status()).not.toContain('not approved');
      expect(isOff('Stop upgrade…')).toBe(false);
    });
  });

  it('offers no way back into a namespace that is being deleted', async () => {
    const end = (code: string, text: string) => upgrades.run('failed', { ended: '2026-12-23T19:10:09Z', steps: [], record: { revision: 8, status: 'failed', settled: true, previous: { revision: 6, status: 'deployed' } }, outcome: { code, text, applied: 0, notApplied: 1, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no', rollbackReason: '', lostData: [] } });
    await open(end('hookFailed', 'The hook Job/hook failed.'));
    expect(buttons('Review rollback to r6…')).toHaveLength(1);
    await tell(RUN, end('namespaceGoes', 'The namespace is being deleted. The hook Job/hook failed.'));
    expect(status()).toContain('The namespace is being deleted');
    expect(buttons('Review rollback to r6…')).toHaveLength(0);
    expect(buttons('Plan again…')).toHaveLength(0);
  });

  it('tells apart what is left and what nobody could look for', async () => {
    const left = (more: { readonly code?: string; readonly applied?: number; readonly notApplied?: number; readonly left?: readonly string[]; readonly unread?: readonly string[] }) => ({ metadata: answers.release, source: 'live', run: 'RUN-ONE', plan: 'PLAN', operation: 'uninstall', state: 'stopped', phase: 'result', text: '', from: 8, result: 8, options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'leave' }, started: '2026-12-23T19:10:00Z', ended: '2026-12-23T19:10:09Z', steps: [], waiting: null, stop: { possible: false }, record: null, rollout: null,
      outcome: { code: 'takenOver', text: 'Another client changed the release, so Omniview stopped.', applied: 0, notApplied: 2, unknown: 0, stillRunning: [], notReady: [], lostData: [], left: [], unread: [], ...more } });
    await open(left({}));
    expect(said()).not.toMatch(/left in cluster|Left in cluster|not read/i);
    await tell(RUN, left({ left: ['ConfigMap/a'], unread: ['Secret/token'] }));
    expect(said()).toContain('1 left in cluster');
    expect(said()).toContain('1 not read');
    expect(said()).toMatch(/ConfigMap a.*Secret token.*Not read/);
    expect(status()).toContain('Nothing deleted');
    await tell(RUN, left({ applied: 1 }));
    expect(status()).not.toContain('Nothing deleted');
    // After an error inside Omniview nobody knows what went out.
    await tell(RUN, left({ code: 'internal' }));
    expect(status()).not.toContain('Nothing deleted');
    // Only records were to go, and one of them may have.
    await tell(RUN, left({ code: 'historyLeft', notApplied: 0 }));
    expect(status()).not.toContain('Nothing deleted');
  });

  it('has a place for the rollback after a failure from the start, and goes there by no step', async () => {
    const parts = () => [...document.querySelectorAll('[aria-label="Part of the run"] [role="radio"]')].map(item => `${item.getAttribute('aria-checked') === 'true' ? '*' : ''}${item.textContent.replace(/:.*|Only after a failure/, '')}`);
    await open(upgrades.run('running', { options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback' } }), pending);
    expect(parts()).toEqual(['*Upgrade', 'Rollback']);
    await tell(RUN, upgrades.rollingBack());
    expect(parts()).toEqual(['*Upgrade', 'Rollback to r6']);
    await tell(RUN, upgrades.rolledBack('succeeded'));
    expect(parts()).toEqual(['*Upgrade', 'Rollback to r6']);
  });

  it('calls a hook that a person stopped no problem', async () => {
    await open(runs.stopping, pending);
    expect(status()).toContain('Stop requested');
    expect(document.querySelectorAll('[aria-label="Run status"] [data-ov-tone="error"], [aria-label="Run status"] [role="img"]')).toHaveLength(0);
    expect(status()).toMatch(/0\/4$/);
  });

  describe('in a host that stops a run whatever its connection is in', () => {
    const release = expect.objectContaining({ address: expect.objectContaining({ type: 'helm:releases', id: runs.applying.metadata.name }) });
    /** Presses Stop once and answers for the host, which asks the person itself. */
    async function host(answers: StopRunResultV1, run: object = {}) {
      const { promise, resolve } = Promise.withResolvers<StopRunResultV1>(), stopRun = fake.stopRun = vi.fn(async (_: StopRunTargetV1) => promise);
      await open({ ...runs.applying, ...run } as Told, pending);
      await press('Stop rollback…');
      const before = status(), waits = buttons('Stop rollback…')[0]!.getAttribute('aria-busy') === 'true';
      await act(async () => { resolve(answers); });
      return { stopRun, before, waits };
    }

    it('leaves the question to the host, and says no more of the stop than the host knows', async () => {
      const lines: readonly (readonly [string, string, boolean])[] = [['reached', 'Stop sent', true], ['asked', 'Stop asked', false], ['several', 'Stop it in Activity', false], ['failed', 'Stop unconfirmed', false], ['unfollowed', 'Stop unconfirmed', false], ['a later word', 'Stop unconfirmed', false]];
      for (const [index, [word, line, off]] of lines.entries()) {
        const { stopRun, before, waits } = await host(word as StopRunResultV1, { run: `RUN-HOST-${index}` });
        expect(stopRun.mock.calls).toEqual([[{ reference: release }]]);
        // Nobody has said yes yet, or a plugin that hangs keeps the answer back.
        expect(before).not.toMatch(/Stopp|Stop (sent|asked|unconfirmed)/);
        expect(waits).toBe(true);
        expect(document.querySelector('dialog')).toBeNull();
        expect(status()).toContain(line);
        expect(status()).not.toMatch(/Stopped|Stopping/);
        expect(isOff('Stop rollback…')).toBe(off);
        expect(buttons('Stop rollback…')[0]!.getAttribute('aria-busy')).not.toBe('true');
        cleanup();
        fake.cluster += 1;
      }
      expect(start).not.toHaveBeenCalled();
    });

    it('says nothing after a no, and can be asked again', async () => {
      const { stopRun } = await host('cancelled', { run: 'RUN-NO' });
      expect(status()).not.toMatch(/Stop (sent|asked|unconfirmed)/);
      await press('Stop rollback…');
      expect(stopRun).toHaveBeenCalledTimes(2);
      expect(start).not.toHaveBeenCalled();
    });

    // Its record in Activity ends too when the host loses the run, which goes on then.
    it.each(['none', 'ended'] as const)('goes its own way, with its own question, for a run that is on although the host says %s', async word => {
      await host(word, { run: `RUN-${word}` });
      expect(start).not.toHaveBeenCalled();
      expect(document.querySelector('dialog')).not.toBeNull();
      expect(status()).not.toMatch(/ended/i);
      question();
      await press('Stop');
      expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: `RUN-${word}` } }]);
    });

    it('names no run by its release while the cluster is away: the one on screen can be over', async () => {
      const stopRun = fake.stopRun = vi.fn(async () => 'reached' as const);
      await open({ ...runs.applying, run: 'RUN-STALE' } as Told, pending);
      await tell(RUN, undefined, { phase: 'unavailable' } as Partial<DataState>);
      question();
      await stops('Stop rollback…');
      expect(stopRun).not.toHaveBeenCalled();
      expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: 'RUN-STALE' } }]);
    });

    it('stops while the cluster is away', async () => {
      const stopRun = fake.stopRun = vi.fn(async () => 'asked' as const);
      start.mockResolvedValueOnce({ status: 'ok', value: jsonToValue(null), activityId: 'activity-1' });
      send('kubernetes', record('helm:releases', { metadata: runs.applying.metadata }), runs.applying.plan, { action: 'helm.release.rollback', input: jsonToValue({}) });
      await open({ ...runs.applying, run: 'RUN-AWAY' } as Told, pending);
      await tell(RUN, undefined, { phase: 'unavailable' } as Partial<DataState>);
      expect(status()).toContain('Was at');
      await press('Stop rollback…');
      expect(stopRun).toHaveBeenCalledTimes(1);
      expect(status()).toContain('Stop asked');
      const stopping = { ...runs.applying, run: 'RUN-AWAY', state: 'stopping', text: runs.stopping.text, stop: runs.stopping.stop } as Told;
      expect(runs.stopping.stop.possible).toBe(false);
      await tell(RUN, stopping, { phase: 'unavailable' } as Partial<DataState>);
      expect(status()).toMatch(/Was at.*Stop requested/);
      expect(isOff('Stop rollback…')).toBe(true);
      await tell(RUN, stopping);
      expect(status()).toContain('Stop requested');
      expect(status()).not.toContain('Stop asked');
    });
  });

  it('leads to Activity where its own stop did not get through to a cluster that is away', async () => {
    await open({ ...runs.applying, run: 'RUN-OLD-HOST' } as Told, pending);
    await tell(RUN, undefined, { phase: 'unavailable' } as Partial<DataState>);
    const answer = question();
    await stops('Stop rollback…');
    await answer({ status: 'error', code: 'UNAVAILABLE', message: 'The connection is not ready' });
    expect(status()).toContain('Stop it in Activity');
  });

  it('says when a stop was declined, could not be asked for or came too late, and offers none while the result is written', async () => {
    const outcomes: readonly (readonly [ActionOutcome, string])[] = [
      [{ status: 'denied' }, 'Stop not approved'], [{ status: 'error', code: 'UNAVAILABLE', message: 'The confirmation window is unavailable.' }, 'Not stopped: needs the desktop app'],
      [{ status: 'error', code: 'RESOURCE_LIMIT', message: 'Too many confirmations are waiting.' }, 'Not stopped: too many open questions'],
      [{ status: 'error', code: 'CONFLICT', message: 'x', fields: { '/run': 'This run ended already, or it writes its result now.' } }, 'Stop unconfirmed: This run ended already'],
    ];
    for (const [index, [outcome, line]] of outcomes.entries()) {
      await open({ ...runs.waiting, run: `RUN-${index}` } as Told, pending);
      const answer = question();
      await stops('Stop rollback…');
      await answer(outcome);
      expect(status()).toContain(line);
      expect(isOff('Stop rollback…')).toBe(outcome.status === 'denied');
      cleanup();
      fake.cluster += 1;
    }
    await open({ ...runs.waiting, stop: { possible: false, requested: '', reason: '' } } as Told, pending);
    expect(isOff('Stop rollback…')).toBe(true);
  });

  it('says of a failed hook what is still deployed and what to look at, and leads there', async () => {
    const { opened } = await open(runs.hookFailed);
    for (const fact of ['Hook web-hook failed', '0/4', 'r3 failed', 'r2 still deployed']) expect(status()).toContain(fact);
    expect(status()).not.toContain('Nothing changed');
    await press('Open Job');
    await press('Review rollback to r2…');
    expect(opened.map(({ page }) => page)).toEqual(['job', 'helm-rollback']);
    expect(opened.at(-1)?.params).toMatchObject({ to: 'r2' });
  });

  it('says of a hook that did not end in time that it can still run', async () => {
    await open(runs.hookTimedOut);
    expect(status()).toContain('did not end within 1 minute');
    expect(status()).toContain('May still run: Job web-hook');
    expect(said()).toContain('Timed out');
  });

  /** What the stage and the row of the tree say of a part of the run. */
  const stage = (name: string) => [...document.querySelectorAll('[aria-label="Stages"] button, [aria-label="Steps"] [role="treeitem"][aria-level="1"]')].map(item => item.textContent).filter(text => text.startsWith(name));

  it.each([['running', () => runs.applying, '23 of 153', pending], ['stopped', () => runs.stoppedInApply, '24 of 153', undefined], ['failed', () => runs.failedInApply, 'Failed, 77 of 153', undefined]] as const)('counts every object of a large run that is %s, in the stage as in the tree', async (_, run, count, newest) => {
    await open(run(), newest);
    if (newest) await pick('Events');
    const told = stage('Apply');
    expect(told).toHaveLength(2);
    for (const text of told) expect(text).toContain(count);
    expect(marks('Objects not listed')).toEqual([undefined]);
  });

  /** Chooses what of the run is on screen. */
  const pick = async (name: string) => { fireEvent.click([...document.querySelectorAll('[role="radio"]')].find(item => item.textContent.startsWith(name))!); await settle(); };

  it('counts by the totals of the record where some steps are missing, and says that they are', async () => {
    const { stoppedInApply: run } = runs, kept = run.steps.filter(({ kind }, index) => kind !== 'object' || index < 8);
    await open({ ...run, steps: kept });
    expect(stage('Apply')).toEqual([expect.stringContaining('24 of 153'), expect.stringContaining('24 of 153')]);
    expect(marks('Objects not listed')).toEqual(['147']);
  });

  it('counts hooks and not objects in the stage of the hooks', async () => {
    const { hookActive: run } = runs, hook = run.steps.find(({ kind }) => kind === 'hook')!;
    const steps = run.steps.flatMap(step => step === hook ? [{ ...step, id: `${step.id}-first`, state: 'passed', result: 'succeeded', ended: step.started }, step] : [step]);
    await open({ ...run, steps }, pending);
    await pick('Events');
    expect(stage('Pre-rollback')).toEqual([expect.stringContaining('1 of 2'), expect.stringContaining('1 of 2')]);
  });

  it('has one event for each step that began, and more than its result only for one that went wrong', async () => {
    await open(runs.hookTimedOut);
    const events = rowsIn('Events');
    expect(events).toHaveLength(runs.hookTimedOut.steps.filter(({ started }) => started).length);
    expect(events.filter(text => text.includes('Did not end within 1 minute'))).toHaveLength(1);
    expect(events.at(-1)).toMatch(/^\d\d:\d\d:\d\dCheck planPassed$/);
  });

  it('draws no step of a run that succeeded as failed', async () => {
    await open(runs.succeeded, [[3, 'deployed'], [2, 'superseded'], [1, 'superseded']]);
    expect(said()).not.toContain('Failed');
  });

  it.each([
    ['helm-rollback', 'Roll back', { ...answers.plan(), plan: 'PLAN-REFUSED-ROLLBACK' }, { to: 'r3' }],
    ['helm-uninstall', 'Uninstall', { ...gone.plan, plan: 'PLAN-REFUSED-UNINSTALL', expires: '2026-12-23T19:25:00Z' }, {}],
  ] as const)('leads from %s to the run also when that refused the plan', async (page, start, plan, params) => {
    const release = plan.release, refused = { ...runs.refused, metadata: release, plan: plan.plan };
    vi.setSystemTime(Date.parse('2026-12-23T19:10:10Z'));
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(release, [plan.head.revision, plan.head.status]))];
    fake.rows[RUN] = [];
    answerPlans(plan as Parameters<typeof answerPlans>[0]);
    const answer = question();
    const { opened } = await show(page, { ...release, ...params });
    await press(start);
    await answer({ status: 'ok', output: {} });
    await tell(RUN, refused);
    expect(opened.at(-1)).toEqual({ page: 'helm-run', params: { ...release, plan: plan.plan } });
  });

  it('says that nothing was changed when the check refused, and offers another plan only', async () => {
    const { opened } = await open(runs.refused, [[2, 'deployed'], [1, 'superseded']]);
    expect(status()).toContain('ConfigMap/a changed since the plan was made');
    expect(status()).toContain('r3 not stored');
    expect(buttons('Review rollback to r2…')).toHaveLength(0);
    await press('Plan again…');
    expect(opened.at(-1)).toEqual({ page: 'helm-rollback', params: { ...runs.refused.metadata, to: 'r1' } });
  });

  it('says what a stop leaves behind, and stops at once while nothing was changed', async () => {
    await open({ ...runs.waiting, run: 'RUN-LEAVES' }, pending);
    question();
    await press('Stop rollback…');
    expect(dialogTitle()).toBe('Stop rollback');
    expect(drawnIn(document.querySelector('dialog'))).toContain('4 of 4 objects applied, and nothing is rolled back');
    expect(document.activeElement?.textContent).toBe('Cancel');
    // It has no field, and Enter is on the safe answer.
    expect(await enterEverywhere(document.querySelector('dialog')!)).toBe(0);
    await press('Cancel');
    await press('Stop rollback…');
    // The second press of a double press lands on the dialog.
    fireEvent.click(buttons('Stop')[0]!);
    expect(start).not.toHaveBeenCalled();
    await press('Stop');
    expect(start).toHaveBeenCalledTimes(1);
    cleanup(); start.mockClear();
    const steps = runs.waiting.steps.map(step => step.kind === 'check' ? { ...step, state: 'active', result: '', ended: '' } : { ...step, state: 'queued', result: '', started: '', ended: '' });
    await open({ ...runs.waiting, run: 'RUN-CHECKING', state: 'checking', phase: 'check', waiting: null, record: null, steps } as unknown as Told, [[2, 'deployed'], [1, 'superseded']]);
    question();
    await press('Stop rollback');
    expect(document.querySelector('dialog')).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('shows the success of a run for which the stop came too late', async () => {
    await open(runs.waiting, pending);
    const answer = question();
    await stops('Stop rollback…');
    await answer({ status: 'ok', value: jsonToValue({ state: 'stopping' }) });
    expect(status()).toContain('Stop sent');
    expect(said()).not.toContain('Stopped');
    await tell(RUN, { ...runs.succeeded, metadata: runs.waiting.metadata });
    expect(said()).toContain('Deployed');
  });

  it.each([
    ['the new revision', runs.recordUnknownBefore, [[2, 'deployed'], [1, 'superseded']], ['r3Unknown', '0/4']],
    ['the result', runs.recordUnknownEnd, pending, ['r3Unknown', '4/4']],
  ] as const)('says that nobody knows whether %s was stored, and takes the result when it is read', async (_, run, newest, told) => {
    const { opened } = await open(run, newest);
    expect(said()).toContain('Result unknown');
    for (const line of told) expect(status()).toContain(line);
    for (const line of ['Failed', 'Stopped', 'not stored', 'unknown state', 'pending']) expect(status()).not.toContain(line);
    expect(buttons('Read again')).toHaveLength(1);
    await press('Review recovery…');
    expect(opened.at(-1)?.page).toBe('helm-recovery');
    await tell(RUN, { ...runs.succeeded, metadata: run.metadata });
    expect(status()).toContain('r3 deployed');
  });

  it('offers no recovery of a revision that another client made', async () => {
    await open(runs.recordUnknownReplaced);
    expect(said()).toContain('Result unknown');
    expect(status()).toContain('r3Unknown');
    for (const name of ['Read again', 'Review recovery…']) expect(buttons(name)).toHaveLength(0);
  });

  it('says that Omniview itself failed, and claims nothing of the store', async () => {
    await open(runs.internal, [[2, 'deployed'], [1, 'superseded']]);
    for (const line of ['Omniview failed while it worked on this', 'r3Unknown']) expect(status()).toContain(line);
    expect(status()).not.toContain('not stored');
  });

  it('keeps what the run did when the release is uninstalled in the middle', async () => {
    const { metadata } = runs.takenOverGone;
    await open({ ...runs.waiting, metadata }, pending);
    await tell(DETAIL, undefined);
    await tell(RUN, runs.takenOverGone);
    expect(said()).toContain('Stopped');
    for (const line of ['The release was uninstalled', '0/4', 'r3 not stored']) expect(status()).toContain(line);
    expect(status()).not.toContain('Failed');
  });

  // The window's store has the visual of a record for as long as the record is there. The run has said how its chart looks since it started.
  it('draws the logo of an uninstall from its start to its end, and when the page is opened again', async () => {
    const { metadata } = gone.uninstalled, look = { name: 'web', icon: 'https://icons.test/web.svg', sources: [] };
    const icon = () => document.querySelector('[data-ov-header-tile] img')?.getAttribute('src');
    logos.set('res:', { src: '/_visuals/record.png', mode: 'image' }).set('like:kubernetes/helm:releases?{"chart":"web","chartIcon":"https://icons.test/web.svg"}', { src: '/_visuals/run.png', mode: 'image' });
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(metadata, [1, 'uninstalling']))];
    fake.rows[RUN] = [record('helm:runs', { ...gone.uninstalled, state: 'running', ended: '', outcome: null, look })];
    const { unmount } = await show('helm-run', metadata);
    expect(icon()).toBe('/_visuals/record.png');
    fake.rows[DETAIL] = [];
    await tell(DETAIL, undefined);
    expect(icon()).toBe('/_visuals/run.png');
    await tell(RUN, { ...gone.uninstalled, look } as Real);
    expect(said()).toContain('Uninstalled');
    expect(icon()).toBe('/_visuals/run.png');
    unmount();
    await show('helm-run', metadata);
    expect(icon()).toBe('/_visuals/run.png');
  });

  it('names the object that somebody else has now', async () => {
    await open(runs.objectTaken);
    for (const line of ['ConfigMap/new belongs to release shop/other now', '3/4']) expect(status()).toContain(line);
  });

  it('calls an object with a lost answer not known, and neither failed nor untouched', async () => {
    await open(runs.objectUnknown);
    expect(status()).toContain('2/4');
    expect(marks('Unknown: ')).toEqual(['1']);
  });

  it('offers the recovery when the result could not be stored', async () => {
    const { opened } = await open(runs.notSettled, pending);
    expect(status()).toContain('r3 pending rollback');
    await press('Review recovery…');
    expect(opened.at(-1)?.page).toBe('helm-recovery');
  });

  it('keeps the last steps with their age when the source is lost, and calls none of them current', async () => {
    await open(runs.waiting, pending);
    await tell(RUN, undefined, { phase: 'failed' });
    expect(document.querySelector('header')?.textContent).toContain('Unknown');
    expect(said()).toContain('Was running');
    expect(status()).toContain('Was at Readiness');
    // The plugin has the run all the same.
    expect(buttons('Stop rollback…')).toHaveLength(1);
    await tell(RUN, runs.stoppedInWait);
    expect(said()).not.toContain('Was running');
    expect(status()).toContain('4/4');
  });

  it('says after a restart of the plugin what storage knows, and that the steps are lost', async () => {
    const { metadata } = runs.storedPending;
    await open({ ...runs.waiting, metadata }, pending);
    await tell(RUN, runs.storedPending);
    expect(said()).toContain('Steps lost');
    expect(status()).toContain('r3 pending rollback');
    expect(buttons('Review recovery…')).toHaveLength(1);
    cleanup();
    await open(runs.storedRecorded, [[2, 'deployed'], [1, 'superseded']]);
    expect(said()).toContain('Run unknown');
    expect(status()).toContain('Steps are not kept after a restart');
    expect(buttons('Review recovery…')).toHaveLength(0);
    expect(document.querySelector('[aria-label="Run steps"]')).toBeNull();
  });

  describe('after a restart', () => {
    const at = '2026-12-23T19:00:02Z', name = answers.release;
    type Row = readonly [number, string, { readonly updated?: string; readonly description?: string; readonly chartVersion?: string }?];
    const told = (...rows: readonly Row[]) => { const body = answers.detail(...rows.map(([number, status]) => [number, status] as const)), history = body.history.map((row, index) => ({ ...row, ...rows[index]![2] })); return { ...body, ...history[0], history }; };
    const upgrade = (state: string, more: object = {}) => answers.run(state, { operation: 'upgrade', to: null, base: 6, from: 7, result: 8, chart: { name: 'checkout', from: '2.7.0', to: '2.8.1' }, started: '2026-12-23T19:00:01Z', steps: [], ...more });
    const before: Row = [7, 'failed'], base: Row = [6, 'deployed', { chartVersion: '2.7.0' }];
    const past = (rows: readonly Row[], params: Record<string, string> = {}, more: object = {}) => {
      const [[revision, status]] = rows as readonly [Row];
      fake.rows[DETAIL] = [record('helm:releases', told(...rows))];
      fake.rows[RUN] = [record('helm:runs', answers.stored(status, { record: { revision, status }, ...more }))];
      return show('helm-run', params);
    };
    const own = { did: 'upgrade', rev: 'r8', at: new Date(at).toISOString(), from: 'r6' };
    const header = () => drawnIn(document.querySelector('header'));

    it('keeps in its address which record is of the run, and how it ended', async () => {
      fake.rows[DETAIL] = [record('helm:releases', told([8, 'pending-upgrade', { updated: at, chartVersion: '2.8.1' }], before, base))];
      fake.rows[RUN] = [record('helm:runs', upgrade('running', { record: { revision: 8, status: 'pending-upgrade', settled: false } }))];
      const page = await show('helm-run', { plan: 'PLAN-ONE' });
      expect(page.params()).toEqual({ ...name, plan: 'PLAN-ONE', ...own });
      await tell(RUN, { ...runs.stoppedInWait, ...upgrade('stopped', { ended: '2026-12-23T19:00:09Z', outcome: runs.stoppedInWait.outcome, record: { revision: 8, status: 'failed', settled: true } }) });
      expect(page.params()).toEqual({ ...name, plan: 'PLAN-ONE', ...own, end: 'stopped' });
    });

    it.each([
      ['a record from before the run', { updated: '2026-12-23T18:00:00Z' }], ['a record from after its end', { updated: '2026-12-23T19:30:00Z' }],
    ])('takes %s for none of it', async (_, more) => {
      fake.rows[DETAIL] = [record('helm:releases', told([8, 'failed', more], before, base))];
      fake.rows[RUN] = [record('helm:runs', upgrade('failed', { ended: '2026-12-23T19:00:09Z', outcome: runs.hookFailed.outcome, record: { revision: 8, status: 'failed', settled: true } }))];
      expect((await show('helm-run')).params()).toEqual(name);
    });

    it('forgets the run before when a newer one begins, also before that has a record', async () => {
      fake.rows[DETAIL] = [record('helm:releases', told([8, 'deployed', { updated: at }], before, base))];
      fake.rows[RUN] = [record('helm:runs', upgrade('checking', { base: 8, from: 8, result: 9, record: null }))];
      expect((await show('helm-run', { ...own, end: 'succeeded' })).params()).toEqual(name);
    });

    it.each([
      ['deployed', { updated: at }, {}, 'Deployed'], ['superseded', { updated: at }, {}, 'Deployed'],
      ['failed', { updated: at, description: 'Upgrade "checkout" failed: context deadline exceeded' }, {}, 'Failed'],
      ['failed', { updated: at, description: 'Upgrade "checkout" failed: stopped in Omniview' }, {}, 'Stopped'],
      ['failed', { updated: at, description: 'Upgrade "checkout" failed: stopped before it was ready: Deployment web' }, {}, 'Stopped'],
      ['failed', { updated: at, description: 'Upgrade "checkout" failed: the connection was closed in Omniview' }, { end: 'stopped' }, 'Interrupted'],
      ['failed', { updated: at, description: 'Upgrade "checkout" failed: marked as failed in Omniview' }, {}, 'Interrupted'],
      ['pending-upgrade', { updated: at }, {}, 'Interrupted'], ['pending-upgrade', { updated: at }, { end: 'failed' }, 'Failed'],
      ['uninstalled', { updated: at }, {}, 'Result unknown'],
      // The number is that of another release of this name.
      ['deployed', { updated: '2026-12-23T19:05:00Z' }, {}, 'Result unknown'],
    ])('says how a run ended whose record is %s %j %j: %s', async (state, more, end, word) => {
      await past([[8, state, { chartVersion: '2.8.1', ...more }], before, base], { ...own, ...end });
      expect(header()).toContain(word);
      expect(status()).toContain('Steps are not kept after a restart');
      expect(header()).toContain(`Upgrade checkout${word === 'Result unknown' && state === 'deployed' ? '' : ' to 2.8.1'}`);
      expect(header()).toContain('r6 → r8');
    });

    it('leads to the release, to what changed and to the recovery', async () => {
      const { opened } = await past([[8, 'pending-upgrade', { updated: at }], before, base], own);
      await press('Review recovery…');
      expect(opened.at(-1)?.page).toBe('helm-recovery');
      await press('Compare with r6');
      expect(opened.at(-1)).toEqual({ page: 'helm-release', params: { ...name, tab: 'history', to: 'r8', from: 'r6' } });
      await press('Open release');
      expect(opened.at(-1)).toEqual({ page: 'helm-release', params: name });
      cleanup();
      // The operation without a result is a later one, so its recovery is not that of this run.
      await past([[9, 'pending-upgrade'], [8, 'superseded', { updated: at }], base], own);
      expect(status()).toContain('r9 is newer');
      expect(buttons('Review recovery…')).toHaveLength(0);
    });

    it('says from when an interrupted run can be recovered, and offers it then by itself', async () => {
      const last = '2026-12-23T19:10:02Z', young = { ...own, at: new Date(last).toISOString() };
      await past([[8, 'pending-upgrade', { updated: last }], before, base], young);
      expect(header()).toContain('Interrupted');
      expect(status()).toContain(`Recovery from ${clock('2026-12-23T19:20:02Z')}`);
      expect(buttons('Review recovery…')).toHaveLength(0);
      await act(async () => { vi.advanceTimersByTime(10 * 60_000 + 30_000); });
      expect(status()).not.toContain('Recovery from');
      expect(buttons('Review recovery…')).toHaveLength(1);
    });

    it('offers the recovery of an interrupted run also while its Pods still move', async () => {
      const health = { state: 'known', value: { word: 'progressing', ready: 1, desired: 2, failing: [] } }, none = { state: 'known', value: { items: [], more: 0 } };
      fake.rows['helm.release.live'] = [record('helm:releases', { metadata: name, revision: 8, status: 'pending-upgrade', at, health, services: none, ingresses: none, budgets: none, autoscalers: none, objects: [] })];
      await past([[8, 'pending-upgrade', { updated: at }], before, base], own);
      expect(buttons('Review recovery…')).toHaveLength(1);
      delete fake.rows['helm.release.live'];
    });

    it('names a rollback by its target, and judges an uninstall by nothing but its own status', async () => {
      await past([[8, 'deployed', { updated: at }], before, base], { ...own, did: 'rollback', back: 'r3' });
      expect(header()).toContain('Roll back checkout to r3');
      cleanup();
      for (const [state, word] of [['uninstalled', 'Uninstalled'], ['uninstalling', 'Interrupted'], ['failed', 'Result unknown'], ['deployed', 'Result unknown']] as const) {
        await past([[8, state, { updated: at, description: 'Upgrade "checkout" failed: stopped in Omniview' }], before, base], { did: 'uninstall', rev: 'r8', at: own.at });
        expect(header()).toContain('Uninstall checkout');
        expect(header()).toContain(word);
        cleanup();
      }
    });

    it.each([{ did: 'explode' }, { rev: 'r0' }, { at: 'soon' }, { rev: '' }])('says only what is sure of an address that it does not understand: %j', async wrong => {
      await past([[8, 'failed', { updated: at }], before, base], { ...own, ...wrong });
      expect(header()).toContain('Run of checkout');
      expect(header()).toContain('Run unknown');
      expect(status()).toContain('r8 failed');
    });
  });

  it('says when another run took the place of the one that the page was opened for', async () => {
    await open(runs.waiting, pending, { plan: 'PLAN-GONE' });
    expect(said()).toContain('Newer run shown');
  });

  it('understands no state that it does not know, and no end without an outcome', () => {
    const { metadata } = runs.waiting;
    expect(runOf({ ...runs.waiting, state: 'paused' }, metadata)).toBeUndefined();
    expect(runOf({ ...runs.succeeded, outcome: null }, runs.succeeded.metadata)).toBeUndefined();
    expect(runOf(runs.waiting, { ...metadata, name: 'other' })).toBeUndefined();
  });

  it('reads the plans of a real cluster with everything that starts them', () => {
    const { plan, recoveryPlan } = runs, answer = jsonToValue(plan);
    expect(rollbackPlanOf(answer, plan.release, 1)?.plan).toMatchObject({ ready: true, result: 3, hooks: [{ event: 'pre-rollback', ref: { group: 'batch', version: 'v1', kind: 'Job' } }] });
    expect(valueToJSON(rollbackPlanOf(answer, plan.release, 1)!.execute!.input)).toEqual(plan.execute.input);
    expect(recoveryPlanOf(jsonToValue(recoveryPlan), recoveryPlan.release)).toMatchObject({ execute: undefined, plan: { ready: false, record: { revision: 3, status: 'Pending rollback' }, hooks: [{ state: 'active' }] } });
  });
});
describe('the recovery', () => {
  beforeEach(() => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'pending-rollback'], [6, 'deployed']))];
    fake.rows[RUN] = [record('helm:runs', answers.stored('pending-rollback'))];
  });

  it('shows what is known of the operation, and that other clients are not', async () => {
    answerPlans(answers.recovery());
    await show('helm-recovery');
    expect(sentTo(call as unknown as typeof start)).toEqual([{ action: 'helm.release.recovery.plan', type: 'helm:releases', input: { storage: 'secret' } }]);
    for (const line of ['Only whenNo helm command still works on this release', 'Clienthelm', 'Job checkout-restore', 'r8 Pending rollback', 'r6 deployed']) expect(said()).toContain(line);
    expect(rowsIn('Checks to look at')).toHaveLength(1);
  });

  it('marks the record only as the plan says, and offers the way back when it is stored', async () => {
    const plan = fresh(answers.recovery());
    answerPlans(plan);
    question();
    const { opened } = await show('helm-recovery');
    await press('Mark r8 as failed');
    expect(sentTo(start)).toEqual([{ action: 'helm.release.recover', type: 'helm:releases', input: (plan as unknown as { execute: { input: object } }).execute.input }]);
    expect(said()).not.toContain('marked as failed');
    await tell(DETAIL, answers.detail([8, 'failed'], [6, 'deployed']));
    expect(said()).toContain('r8 marked as failed');
    await press('Review rollback to r6…');
    expect(opened.at(-1)).toEqual({ page: 'helm-rollback', params: { ...answers.release, to: 'r6' } });
  });

  it('marks no record that changed after a person read it, until they looked', async () => {
    answerPlans(fresh(answers.recovery()), fresh({ ...answers.recovery(), digest: 'two', expires: '2027-12-23T00:00:00Z', lastWrite: '2026-12-23T19:11:00Z' }));
    question();
    await show('helm-recovery');
    await later(16 * 60_000);
    expect(call).toHaveBeenCalledTimes(2);
    expect(said()).toContain('Plan changed: last write');
    await press('Mark r8 as failed');
    expect(start).not.toHaveBeenCalled();
    await press('Look at the change');
    await press('Mark r8 as failed');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('is blocked while its hook runs, names the hook and what to do, and starts once the hook ended', async () => {
    const hooks = answers.check('hooks', 'fail', { title: 'Hooks', blocks: true, objects: ['batch/Job//checkout-restore'], text: 'Hook Job/checkout-restore has not ended: wait, or delete it if stuck.' });
    answerPlans(answers.recovery({ ready: false, execute: undefined, hooks: [{ id: 'batch/Job//checkout-restore', event: 'pre-rollback', state: 'active' }], checks: [answers.check('record'), hooks] }), fresh(answers.recovery()));
    await show('helm-recovery');
    for (const line of ['Blocked', 'Hook Job checkout-restore has not ended: wait, or delete it if stuck']) expect(said()).toContain(line);
    expect(isOff('Mark r8 as failed')).toBe(true);
    await press('Check again');
    expect(said()).not.toContain('has not ended');
    expect(isOff('Mark r8 as failed')).toBe(false);
  });

  it.each([
    ['Nobody knows whether hook Job/checkout-restore has ended.', 'Nobody knows whether hook Job checkout-restore has ended'],
    ['This login may not read hook Job/checkout-restore: look at it with one that may.', 'This login may not read hook Job checkout-restore: look at it with one that may'],
    ['Hook Job/restore is not there: it ended and was deleted, or it is about to start.', 'Hook Job restore is not there: it ended and was deleted, or it is about to start'],
  ])('shows what nobody knows of a hook on the page, which can start: %s', async (text, line) => {
    answerPlans(answers.recovery({ checks: [answers.check('record'), answers.check('hooks', 'unknown', { title: 'Hooks', objects: ['batch/Job//checkout-restore'], text })] }));
    await show('helm-recovery');
    expect(rowsIn('Checks to look at')).toEqual([`Hooks${line}Unknown`]);
    expect(isOff('Mark r8 as failed')).toBe(false);
  });

  it('says that a hook which began after the plan stopped it, and asks for another plan', async () => {
    answerPlans(fresh(answers.recovery()));
    const answer = question(), message = 'Hook Job/checkout-restore has not ended: wait, or delete it if stuck. Nothing was changed.';
    await show('helm-recovery');
    await press('Mark r8 as failed');
    await answer({ status: 'error', code: 'CONFLICT', message: 'The request conflicts.', fields: { '/hooks': message } });
    expect(said()).toContain('Refused: Hook Job/checkout-restore has not ended: wait, or delete it if stuck');
    expect(isOff('Mark r8 as failed')).toBe(true);
    expect(buttons('Plan again')).toHaveLength(1);
  });

  it('is blocked while a run of Omniview holds the release', async () => {
    fake.rows[RUN] = [record('helm:runs', answers.run('running'))];
    answerPlans(answers.recovery());
    await show('helm-recovery');
    expect(said()).toContain('Run in progress');
    expect(buttons('Open run')).toHaveLength(1);
    expect(isOff('Mark r8 as failed')).toBe(true);
  });
});


describe('an upgrade and an install', () => {
  const TYPED = 'image:\n  tag: "s3cret-tag"\n';
  /** The repositories of Helm. The index of the first one has two charts. */
  const repositories = (...items: readonly ReturnType<typeof upgrades.repository>[]) => {
    fake.rows['helm-native-v1'] = items.map(item => ({ ...record('helm:repositories', { ...item, metadata: { ...answers.release, name: item.name } }), key: `row:${item.name}` }));
    fake.rows.charts = ['checkout', 'other'].map(name => ({ ...record('helm:charts', { metadata: { ...answers.release, name: `${items[0]!.name}/${name}` } }), key: `row:${name}` }));
  };
  const helps = {
    chart: { name: 'checkout', version: '2.10.0', fields: [
      { path: 'persistence.storageClass', type: 'string', typed: false, description: 'The class of the disk.', required: false, default: '""', enum: [], line: 3, from: 'values' },
      { path: 'mode', type: 'string', typed: true, only: true, description: '', required: false, default: '"slow"', enum: ['"slow"', '"fast"'], line: 5, from: 'schema' },
    ], closed: ['persistence'], remoteSchema: false, trust: { digest: 'sha256:a' } },
    names: { storageClasses: ['fast-ssd'], ingressClasses: ['nginx'], secrets: ['login'] },
  };
  /** Plans in turn, and the versions of every chart. */
  function serve(...plans: readonly (object | Error)[]) {
    let at = 0;
    call.mockImplementation(async ({ request }) => {
      if (request.action === 'get-versions') return jsonToValue(upgrades.versions());
      if (request.action === 'list-charts') return jsonToValue(installs.charts());
      if (request.action === 'helm.charts.read') return jsonToValue(helps.chart);
      if (request.action === 'helm.release.choices') return jsonToValue(helps.names);
      const next = plans[Math.min(at++, plans.length - 1)]!;
      if (next instanceof Error) throw next;
      return jsonToValue(JSON.parse(JSON.stringify(next)));
    });
  }
  const planned = () => call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'helm.release.upgrade.plan').map(({ input }) => valueToJSON(input!) as Record<string, unknown>);
  const editor = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your values"]')!;
  const type = async (text: string) => { fireEvent.change(editor(), { target: { value: text } }); await settle(); };
  /** A step of the page by its name in the row of steps. */
  const goTo = async (name: string) => { fireEvent.click([...document.querySelectorAll('[aria-label="Upgrade steps"] button, [aria-label="Install steps"] button')].find(item => item.textContent.includes(name))!); await settle(); };
  const pick = async (name: string) => { const [card] = [...document.querySelectorAll('[role="radio"]')].filter(item => item.textContent.startsWith(name)); fireEvent.click(card!); await settle(); };
  const choose = async (label: string, value: string) => { fireEvent.change(document.querySelector(`select[aria-label="${label}"]`) ?? [...document.querySelectorAll('label')].find(item => item.textContent === label)!.control!, { target: { value } }); await settle(); };
  const field = async (label: string, value: string) => { const input = [...document.querySelectorAll('label')].find(item => item.textContent.startsWith(label))!.control!; fireEvent.change(input, { target: { value } }); await settle(); };
  /** Opens the values with the chart that is stored, or the review. */
  async function open(...plans: readonly (object | Error)[]) {
    serve(...plans);
    const page = await show('helm-upgrade');
    await press('Values');
    return page;
  }

  describe('its room', () => {
    const Gi = 2 ** 30, cpu = { allocatable: 24000, requested: 15100, largest: 2400, asks: 500, set: true }, memory = { allocatable: 96 * Gi, requested: 71 * Gi, largest: Math.round(1.6 * Gi), asks: 2 * Gi, set: true };
    const bar = (name: string) => document.querySelector(`[role="img"][aria-label^="${name}"]`)?.getAttribute('aria-label');
    const at = async (room: unknown) => { serve(fresh(upgrades.plan({ room }))); await show('helm-upgrade'); await press('Values'); await press('Review'); const text = said(); return text.includes('Room') ? text.slice(text.indexOf('Room')) : ''; };

    it('says what is free, what the change asks for, and the most that one node has', async () => {
      const text = await at({ nodes: 6, storage: 50 * Gi, read: new Date(Date.now() - 20_000).toISOString(), cpu, memory });
      for (const part of ['6 nodes · 21', '+0.5', '8.9 free of 24', 'At most 2.4 on one node', '+2 Gi', '25 Gi free of 96 Gi', 'At most 1.6 Gi on one node', 'Storage+50 Gi']) expect(text).toContain(part);
      expect(bar('CPU')).toContain('This change 0.5');
    });

    it('draws no bar of what nobody could read, and calls nothing zero that is not set', async () => {
      const text = await at({ nodes: 1, storage: 0, cpu: { ...cpu, requested: null, largest: null, asks: 0, set: false }, memory: { ...memory, requested: null, largest: null, asks: -256 * 2 ** 20 } });
      for (const part of ['1 node', 'Not set', '24 in all', '−256 Mi', '96 Gi in all']) expect(text).toContain(part);
      expect(text).not.toMatch(/free|At most|Storage/);
      expect([bar('CPU'), bar('Memory')]).toEqual([undefined, undefined]);
    });

    it('moves by itself, which is no news and turns no button off, also where the change does not fit', async () => {
      const room = (requested: number) => ({ nodes: 6, storage: 0, cpu: { ...cpu, requested }, memory }), full = upgrades.check('room', 'fail', { title: 'Room', missing: [], text: 'No node has room.' });
      serve(fresh(upgrades.plan({ basis: 'one', room: room(15100) })), fresh(upgrades.plan({ basis: 'one', digest: 'two', room: room(23900), checks: [...upgrades.plan().checks, full], expires: '2026-12-23T23:45:00Z' })));
      await show('helm-upgrade');
      await press('Values');
      await press('Review');
      expect(said()).toContain('8.9 free of 24');
      await later(16 * 60_000);
      expect([planned().length, said().includes('0.1 free of 24'), said().includes('Plan changed'), isOff('Upgrade')]).toEqual([2, true, false, false]);
    });

    it.each([null, undefined, { nodes: 2, cpu: {}, memory }, 'much'])('is not there for %j', async room => { expect(await at(room)).toBe(''); });
  });

  describe('its entries', () => {
    it('stands on the release page, and says why it cannot apply', async () => {
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
      const { opened } = await show('helm-release');
      await press('Upgrade…');
      expect(opened).toEqual([{ page: 'helm-upgrade', params: answers.release }]);
      for (const [status, why] of [['uninstalled', 'Release is uninstalled'], ['pending-upgrade', 'has no result']] as const) {
        cleanup();
        fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, status]))];
        await show('helm-release');
        await press('More actions for checkout');
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(entry => entry.textContent.includes('Upgrade…'));
        expect(item?.getAttribute('aria-disabled')).toBe('true');
        expect(document.body.innerHTML).toContain(why);
      }
    });
  });

  describe('what the editor offers', () => {
    const helped = () => JSON.parse(editor().dataset.schema ?? 'null') as unknown;
    const reads = () => call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'helm.charts.read' || action === 'helm.release.choices').map(({ action, input }) => [action, valueToJSON(input!)]);
    beforeEach(() => { repositories(upgrades.repository('northstar'), upgrades.repository('registry', 'oci')); });

    it('comes from the chosen chart and the cluster, is read once, and sends nothing that is typed', async () => {
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      expect(helped()).toMatchObject({ properties: { mode: { type: ['string', 'null'], enum: ['slow', 'fast', null] }, persistence: { additionalProperties: false, properties: { storageClass: { examples: ['', 'fast-ssd'], description: 'The class of the disk.\n\nDefault is of type string · Default: ""' } } } } });
      expect(editor().dataset.suggestions).toBe('chosen'); // Enter writes no value that nobody chose.
      await type(TYPED);
      await goTo('Review');
      await goTo('Values');
      expect(reads().map(([action]) => action).sort()).toEqual(['helm.charts.read', 'helm.release.choices']);
      expect(JSON.stringify(reads())).not.toContain('s3cret');
    });

    it('is nothing in a host whose editor would write a value that nobody chose', async () => {
      fake.old = true;
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      expect(helped()).toBeNull();
      expect(reads()).toEqual([]);
    });

    it('is nothing for the chart of the record', async () => {
      await open(fresh(upgrades.plan()));
      expect(helped()).toBeNull();
      expect(reads()).toEqual([]);
    });
  });

  describe('its chart', () => {
    beforeEach(() => { repositories(upgrades.repository('northstar'), upgrades.repository('registry', 'oci')); });

    it('plans with the stored chart, a version of a repository or a reference, and with nothing that is not exact', async () => {
      serve(fresh(upgrades.plan({ chart: upgrades.chart({ source: 'release', version: '2.9.0' }) })), fresh(upgrades.plan()), fresh(upgrades.plan({ chart: upgrades.chart({ source: 'oci' }) })));
      await show('helm-upgrade');
      expect(planned()).toEqual([]);
      await press('Values');
      const rest = { values: '', strategy: 'resetThenReuse', wait: 'workloads', onFailure: 'leave', storage: 'secret' };
      expect(planned()).toEqual([{ source: 'release', ...rest }]);
      await goTo('Chart');
      await pick('Repository');
      expect(isOff('Values')).toBe(true);
      await choose('Repository', 'northstar');
      const [asked] = call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'get-versions');
      expect(asked).toMatchObject({ reference: { address: { type: 'helm:charts', id: 'northstar/checkout' } } });
      expect(isOff('Values')).toBe(true);
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      expect(planned().at(-1)).toEqual({ source: 'repository', repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0', ...rest });
      await goTo('Chart');
      await pick('Registry');
      await field('Reference', 'oci://registry.example.com/charts/checkout');
      for (const version of ['latest', '^2.10.0', '2.x', '>=2']) { await field('Version', version); expect(isOff('Values')).toBe(true); }
      expect(said()).toContain('Exact version, such as 2.10.0');
      await field('Version', '2.10.0');
      await field('Reference', 'oci://me:pw@registry.example.com/charts/checkout');
      expect(said()).toContain('No login or digest here');
      expect(isOff('Values')).toBe(true);
      await field('Reference', 'oci://registry.example.com/charts/checkout');
      await press('Values');
      expect(planned().at(-1)).toEqual({ source: 'oci', reference: 'oci://registry.example.com/charts/checkout', version: '2.10.0', ...rest });
      expect(planned()).toHaveLength(3);
    });

    it('asks the plan of a held draft with the chart of the release, which is read only after the page is drawn', async () => {
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      // The chart is the release's own, so only its version is chosen.
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      await type('color: green');
      // A new load of the plugin: the host's draft is all that is left, and the address says the step.
      cleanup();
      call.mockClear();
      serve(fresh(upgrades.plan()));
      const facts = fake.rows[DETAIL];
      fake.rows[DETAIL] = undefined;
      fake.state[DETAIL] = { phase: 'loading' };
      await show('helm-upgrade', { step: 'values' });
      fake.rows[DETAIL] = facts;
      delete fake.state[DETAIL];
      await act(async () => { deliver(); await vi.advanceTimersByTimeAsync(20); });
      expect(editor().value).toBe('color: green');
      expect(planned().at(-1)).toMatchObject({ source: 'repository', repository: 'northstar', chart: 'checkout', version: '2.10.0', values: 'color: green' });
      expect(planned().every(({ chart }) => chart === 'checkout')).toBe(true);
    });

    it('plans no upgrade with a source whose name another address took, until a person chooses again', async () => {
      serve(fresh(upgrades.plan()));
      const link = { source: 'repo:northstar', chart: 'checkout', version: '2.10.0' }, mark = upgrades.repository('northstar').mark;
      await show('helm-upgrade', { ...link, mark: 'mark-of-another' });
      expect([isOff('Values'), said().includes('Source changed')]).toEqual([true, true]);
      expect(planned()).toEqual([]);
      await choose('Repository', 'northstar');
      expect(said()).not.toContain('Source changed');
      cleanup();
      // The chart is chosen, so it begins at the values.
      await show('helm-upgrade', { ...link, mark });
      expect(planned()).toMatchObject([{ repository: 'northstar', chart: 'checkout', version: '2.10.0', mark }]);
    });

    it('asks for the version where a repository is a registry, and refuses a range there', async () => {
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'registry');
      await field('Version', '2.x');
      expect(isOff('Values')).toBe(true);
      await field('Version', '2.10.0');
      expect(isOff('Values')).toBe(false);
      expect(call).not.toHaveBeenCalled();
    });

    it('says when the repository has no chart of this name, and offers the ones it has', async () => {
      serve(fresh(upgrades.plan()));
      fake.rows.charts = [{ ...record('helm:charts', { metadata: { ...answers.release, name: 'northstar/other' } }), key: 'row:other' }];
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      expect(said()).toContain('No checkout here');
      fireEvent.click([...document.querySelectorAll('ul[aria-label="Charts"] button')].find(item => item.textContent.includes('other'))!);
      await settle();
      expect(call.mock.calls.at(-1)?.[0].request).toMatchObject({ action: 'get-versions', reference: { address: { id: 'northstar/other' } } });
    });

    it('fetches the index again when asked, and says when that failed', async () => {
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      start.mockResolvedValueOnce({ status: 'ok' } as ActionOutcome).mockResolvedValueOnce({ status: 'error', code: 'CONNECTION_ERROR', message: 'Unable to connect to the cluster.' });
      await press('Refresh index');
      expect(start.mock.calls[0]?.[0].request).toMatchObject({ action: 'refresh-repository', reference: { address: { type: 'helm:repositories', id: 'northstar' } } });
      expect(call).toHaveBeenCalledTimes(2);
      await press('Refresh index');
      expect(said()).toContain('Index not refreshed: Repository not responding');
      expect(said()).toContain('2.10.0');
    });

    it('says who refused a login, because the host does not', async () => {
      serve(rejection('UNAUTHORIZED', 'The provider requires authentication.'));
      await show('helm-upgrade');
      await pick('Registry');
      await field('Reference', 'oci://registry.example.com/charts/checkout');
      await field('Version', '2.10.0');
      await press('Values');
      expect(said()).toContain('No plan: Registry login refused');
    });

    it('says that a login is needed where none was sent', async () => {
      serve(rejection('UNAVAILABLE', 'Login needed', { '/login': 'Login needed' }));
      await show('helm-upgrade');
      await pick('Registry');
      await field('Reference', 'oci://registry.example.com/charts/checkout');
      await field('Version', '2.10.0');
      await press('Values');
      expect(said()).toContain('No plan: Login needed');
      expect(said()).not.toContain('refused');
    });

    it('leads back to the chart when the version is not in the index', async () => {
      serve(rejection('NOT_FOUND', 'x', { '/version': 'northstar has no checkout 2.10.0.' }));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      expect(said()).toContain('No plan: northstar has no checkout 2.10.0');
      expect(buttons('Refresh index')).toHaveLength(1);
      await press('Choose chart');
      expect(document.querySelector('[aria-label="Chart source"]')).not.toBeNull();
    });
  });

  describe('its values', () => {
    it('shows what each way to start costs, and who sets each value, and never a value', async () => {
      await open(fresh(upgrades.plan()));
      for (const line of ['5 kept · 2 changed', '5 dropped · 6 changed', 'image.tag', 'Chart default']) expect(said()).toContain(line);
      await pick('Reset values');
      expect(planned().map(({ strategy }) => strategy)).toEqual(['resetThenReuse', 'reset']);
    });

    const setBy = () => [...document.querySelectorAll('[aria-label="Value changes"] [role="row"], [aria-label="Value changes"] tr')].slice(1).map(row => [...row.querySelectorAll('[role="cell"], [role="gridcell"], [role="rowheader"], td, th')].map(cell => cell.textContent));
    const sides = [
      { path: 'replicas', change: 'changes', before: 'chart', after: 'edit', beforeType: 'number', afterType: 'number', hidden: true },
      { path: 'probe.path', change: 'changes', before: 'chart', after: 'chart', beforeType: 'string', afterType: 'string', hidden: true },
      { path: 'port', change: 'changes', before: 'release', after: 'formerChart', beforeType: 'number', afterType: 'number', hidden: true },
    ];

    it('tells a default of the chart of the release from one of the new chart', async () => {
      serve(fresh(upgrades.plan({ chart: upgrades.chart({ source: 'oci' }), values: upgrades.values({ fields: sides }) })));
      await show('helm-upgrade');
      await pick('Registry');
      await field('Reference', 'oci://registry.example.com/charts/checkout');
      await field('Version', '2.10.0');
      await press('Values');
      expect(setBy()).toEqual([['replicas', 'Chart default', 'Your values'], ['probe.path', 'Chart default', 'New chart default'], ['port', 'Release', 'Old chart default']]);
      expect(document.querySelectorAll('[aria-label="Value changes"] [aria-label="Changed"]')).toHaveLength(3);
      expect(said()).toContain('r6 sourcer8 source');
    });

    it('calls no chart new when the stored one is used again', async () => {
      await open(fresh(upgrades.plan({ chart: upgrades.chart({ source: 'release', version: '2.9.0' }), values: upgrades.values({ fields: [{ ...sides[1], before: 'release' }] }) })));
      expect(setBy()).toEqual([['probe.path', 'Release', 'Chart default']]);
      expect(said()).not.toMatch(/new chart/i);
    });

    it('sends the text only when a person asks for a check or goes on', async () => {
      const { params } = await open(fresh(upgrades.plan()), fresh(upgrades.plan({ digest: 'two' })));
      await type(TYPED);
      expect(planned()).toHaveLength(1);
      expect(document.querySelector('[aria-label^="Not checked"]')).not.toBeNull();
      expect(document.querySelector('[aria-label^="For the last checked values"]')).not.toBeNull();
      await press('Review');
      expect(planned().map(({ values }) => values)).toEqual(['', TYPED]);
      // The version that comes stands beside the revision.
      expect(document.querySelector('header')?.textContent).toMatch(/\d+\.\d+\.\d+ → \d+\.\d+\.\d+.*r\d+ → r\d+/);
      expect(params()).toMatchObject({ step: 'review' });
    });

    it('writes nothing that was typed to an address, a store or the console', async () => {
      const told = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(Storage.prototype, 'setItem')];
      const { params, opened } = await open(fresh(upgrades.plan()), rejection('UNAVAILABLE', 'The cluster does not answer.'));
      await type(TYPED);
      await press('Review');
      expect(said()).toContain('No plan');
      const outside = JSON.stringify([params(), opened, told.map(({ mock }) => mock.calls), { ...localStorage }, { ...sessionStorage }, document.title, location.href]);
      expect(outside).not.toContain('s3cret');
      for (const spy of told) spy.mockRestore();
    });

    it('keeps the text when a plan fails and when it expires', async () => {
      await open(fresh(upgrades.plan()), rejection('UNAUTHORIZED', 'The repository refused the login.'), fresh(upgrades.plan({ digest: 'two' })));
      await type(TYPED);
      await press('Check');
      expect(said()).toContain('The repository refused the login');
      expect(editor().value).toBe(TYPED);
      await press('Try again');
      await later(16 * 60_000);
      expect(said()).toContain('Plan expired');
      expect(editor().value).toBe(TYPED);
    });

    it('never sends the word for a hidden value back', async () => {
      await open(fresh(upgrades.plan()));
      await type('db:\n  password: <hidden>\n');
      expect(said()).toContain('Replace <hidden> with a value');
      expect(said()).toContain('Line 2');
      expect(isOff('Check')).toBe(true);
      expect(isOff('Review')).toBe(true);
      await press('Review');
      await press('Check');
      expect(planned().map(({ values }) => values)).toEqual(['']);
    });

    it('has no review for a text that it cannot send, also when a person goes back to it', async () => {
      const { rerun } = await open(fresh(upgrades.plan()));
      await type('db: <hidden>\n');
      await rerun({ step: 'review' });
      expect(buttons('Upgrade…')).toHaveLength(0);
      expect(editor().value).toBe('db: <hidden>\n');
    });

    it('says that nothing was compared when the chart reached a limit', async () => {
      await open(fresh(upgrades.uncompared(upgrades.check('limits', 'fail', { blocks: true, title: 'Chart limits', text: 'The chart needs more than 512 MiB of memory.' }))));
      expect(said()).toContain('Chart limits');
      expect(said()).toContain('Value changesUnknown');
      await press('Review');
      expect(said()).toContain('Chart limits');
      expect(said()).toContain('ChangesUnknown');
      expect(isOff('Upgrade')).toBe(true);
    });

    it('says where the schema refuses a value, and that nothing was compared', async () => {
      const refused = upgrades.check('values', 'fail', { blocks: true, text: 'The schema of the chart refuses the values.', places: [{ path: 'image.tag', text: 'Wants a string.' }, { path: 'ports[1]', text: 'Wants a number.' }, { path: 'other', text: 'Is not allowed.' }] });
      await open(fresh(upgrades.uncompared(refused)));
      await type('image:\n  tag: 3\nports:\n  - 1\n  - x\n');
      await press('Check');
      const problems = document.querySelector('[aria-label="Problems in your values"]')?.textContent;
      for (const line of ['image.tag: Wants a string', 'Line 2', 'ports[1]: Wants a number', 'Line 5', 'other: Is not allowed', 'Not in this text']) expect(problems).toContain(line);
      expect(said()).toContain('Value changesUnknown');
      expect(said()).toContain('5 kept');
      await press('Review');
      expect(said()).toContain('3 problems');
      expect(said()).toContain('ChangesUnknown');
      expect(said()).not.toContain('No object changes');
      expect(isOff('Upgrade')).toBe(true);
      await press('Open values');
      expect(editor().value).toContain('tag: 3');
    });

    it('marks the line where the text is no YAML', async () => {
      await open(fresh(upgrades.uncompared(upgrades.check('values', 'fail', { blocks: true, text: 'The values are no valid YAML, line 2.', line: 2 }))));
      await type('a: 1\n  b: [\n');
      await press('Check');
      expect(document.querySelector('[aria-label="Problems in your values"]')?.textContent).toContain('Line 2');
    });

    it('names values that are dropped, have another type or are unknown', async () => {
      await open(fresh(upgrades.plan({ values: upgrades.values({ moreIssues: 3, issues: [{ id: 'dropped', path: 'resources.limits.cpu' }, { id: 'type', path: 'service', is: 'string', wants: 'map' }, { id: 'unknown', path: 'imageTag' }] }) })));
      expect(rowsIn('Warnings')).toEqual(['resources.limits.cpuDropped', 'servicestring, not map', 'imageTagUnknown to chart', '+3 more']);
    });

    it('says what an empty value becomes, in the text and beside it', async () => {
      const issues = [{ id: 'empty', path: 'auth.password', becomes: 'chart' }, { id: 'empty', path: 'color', becomes: 'nothing' }, { id: 'empty', path: 'size', becomes: 'former' }];
      await open(fresh(upgrades.plan({ values: upgrades.values({ issues }) })));
      await type('auth:\n  password:\ncolor:\n');
      await press('Check');
      expect(rowsIn('Warnings')).toEqual(['auth.passwordEmpty · chart default applies', 'colorEmpty · no value', 'sizeEmpty · former value applies']);
      expect(JSON.parse(editor().dataset.markers!)).toMatchObject([
        { severity: 'warning', message: 'Empty · chart default applies', startLineNumber: 2, startColumn: 3 },
        { severity: 'warning', message: 'Empty · no value', startLineNumber: 3, startColumn: 1 }]);
    });

    it('leaves with text that was not sent and asks nothing: the host keeps it', async () => {
      const { opened } = await open(fresh(upgrades.plan()));
      await type(TYPED);
      await press('Helm releases');
      expect(opened).toHaveLength(1);
      expect(dialogTitle()).toBeUndefined();
      expect([...fake.unsaved]).toEqual(['Upgrade']);
    });

    it('begins again when a tab comes back at a later step', async () => {
      serve(fresh(upgrades.plan()));
      await show('helm-upgrade', { step: 'review' });
      expect(document.querySelector('[aria-label="Chart source"]')).not.toBeNull();
      expect(planned()).toEqual([]);
    });
  });

  describe('its review', () => {
    async function review(plan: object, params: Record<string, string> = {}) {
      serve(fresh(plan));
      const page = await show('helm-upgrade', params);
      await press('Values');
      await press('Review');
      return page;
    }

    it('asks about a new plan after a declined question, and says how long to wait where the host asks nobody', async () => {
      await declined(() => review(upgrades.plan()), 'Upgrade');
    });

    it('says that it rolls back only what was changed', async () => {
      await review(upgrades.plan());
      expect([...document.querySelectorAll('option')].map(item => item.textContent)).toContain('Roll back to r6 if changed');
    });

    it('says before the press that a password left empty is that of the chart', async () => {
      const issues = [{ id: 'empty', path: 'auth.password', becomes: 'chart' }, { id: 'empty', path: 'color', becomes: 'nothing' }];
      await review(upgrades.plan({ values: upgrades.values({ issues }), warnings: [{ id: 'valuesEmpty', title: 'Empty values', text: '2 values left empty', detail: '', objects: [] }] }));
      expect(said().indexOf('auth.password: chart default')).toBeLessThan(said().indexOf('Changes'));
      expect(said()).toContain('auth.password: chart default');
      expect(rowsIn('Checks to look at').join()).toContain('Empty valuesauth.password: chart default and color: no value');
    });

    it('claims no digest and no signature of a stored chart', async () => {
      await review(upgrades.plan({ chart: upgrades.chart({ source: 'release', digest: '', signature: 'notChecked' }) }));
      expect(said()).toContain('Stored');
      expect(said()).not.toMatch(/digest|signature|unsigned|verified|trusted/i);
    });

    it.each([['unsigned', 'Not signed'], ['notChecked', 'Signature not checked']])('says of a signature only what somebody looked at: %s', async (signature, word) => {
      await review(upgrades.plan({ chart: upgrades.chart({ signature }) }));
      expect(['Not signed', 'Unsigned', 'Signed, not verified', 'Signature not checked'].filter(text => said().includes(text))).toEqual([word]);
    });

    it.each([['pass', 'Digest matches'], ['fail', 'Digest differs'], ['unknown', 'No digest in source']])('tells a digest that is %s for what it is', async (state, line) => {
      repositories(upgrades.repository('northstar'));
      serve(fresh(upgrades.plan({ checks: [upgrades.check('digest', state)], chart: upgrades.chart({ signature: 'notVerified', dependencies: [{ name: 'redis', version: '18.x', enabled: true, included: false }] }) })));
      await show('helm-upgrade');
      await pick('Repository');
      await choose('Repository', 'northstar');
      fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent.startsWith('2.10.0'))!);
      await settle();
      await press('Values');
      await press('Review');
      for (const text of [line, 'Signed, not verified', '2.9.0 → 2.10.0', '1.20 → 1.21', 'Subcharts 1', 'r6 → r8']) expect(said()).toContain(text);
      expect(buttons('Copy digest')).toHaveLength(1);
    });

    const stored = (more: object = {}) => upgrades.plan({ chart: upgrades.chart({ source: 'release', version: '2.9.0', digest: '' }), ...more });

    it('names the definitions that Helm leaves alone, and what to do', async () => {
      await review(stored({ crds: [{ name: 'widgets.example.com', state: 'differs', changedInChart: true, versions: ['v1'], servedVersions: ['v1beta1'], fields: [{ path: 'spec.scope', change: 'changes', live: 'Cluster', after: 'Namespaced', hidden: false }], moreFields: 0 }, { name: 'gears.example.com', state: 'missing', changedInChart: false, versions: ['v1'], servedVersions: [], fields: [], moreFields: 0 }] }));
      expect(rowsIn('CRDs')).toEqual(['widgets.example.comDiffers', 'gears.example.comMissing']);
      expect(said()).toContain('not applied by Helm');
    });

    it('offers no text of what is stored nowhere yet', async () => {
      await review(stored());
      expect(buttons('Stored text of Deployment checkout')).not.toHaveLength(0);
      expect(buttons('Stored text of ConfigMap checkout-old')).toHaveLength(0);
      expect(rowsIn('Hooks')).toEqual(['Job checkout-migrateBefore · New']);
      expect(buttons('Stored text of Job checkout-migrate in r6')).toHaveLength(0);
    });

    it('is started by no Enter in a field of any step', async () => {
      serve(fresh(stored()));
      await show('helm-upgrade');
      await enterEverywhere();
      await press('Values');
      expect(await enterEverywhere()).toBeGreaterThan(0);
      await press('Review');
      expect(isOff('Upgrade')).toBe(false);
      expect(await enterEverywhere()).toBeGreaterThan(0);
      expect(start).not.toHaveBeenCalled();
    });

    it('says what a failure leads to, and what the rollback after it loses', async () => {
      const back = { to: 6, result: 9, hooks: [], deletesData: ['/PersistentVolumeClaim//new'], deletesDataOpen: [], text: 'It is planned when the upgrade failed.' };
      const lossy = (more: object) => stored({ options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback' }, rollback: back, ...more });
      serve(fresh({ ...lossy({ ready: false, checks: [upgrades.check('deletesData', 'fail', { blocks: true, accept: YES, objects: ['/PersistentVolumeClaim//old', '/PersistentVolumeClaim//new'] })] }), execute: undefined }),
        fresh(lossy({ options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback', deletesData: true, accept: [YES] }, checks: [upgrades.check('deletesData', 'pass', { accept: YES, objects: ['/PersistentVolumeClaim//old', '/PersistentVolumeClaim//new'] })] })));
      await show('helm-upgrade', { fail: 'rollback' });
      await press('Values');
      await press('Review');
      expect(planned()[0]).toMatchObject({ onFailure: 'rollback' });
      expect(said()).toContain('Delete the data ofPersistentVolumeClaim oldPersistentVolumeClaim newOn rollback');
      expect(isOff('Upgrade')).toBe(true);
      await tick('Delete the data of');
      expect(planned().at(-1)).toMatchObject({ accept: [YES] });
      expect(isOff('Upgrade')).toBe(false);
    });

    it('does not take a rollback that it cannot read for none', () => {
      expect(upgradePlanOf(jsonToValue(upgrades.plan({ rollback: { to: 6 } })), answers.release, '2.10.0')).toBeUndefined();
      expect(upgradePlanOf(jsonToValue(upgrades.plan()), answers.release, '2.9.0')).toBeUndefined();
      expect(upgradePlanOf(jsonToValue(answers.plan()), answers.release, undefined)).toBeUndefined();
    });

    it('takes a note for the start', async () => {
      const plan = fresh(stored()) as unknown as { readonly execute: { readonly input: object } };
      serve(plan);
      question();
      await show('helm-upgrade');
      await press('Values');
      await press('Review');
      const asked = planned().length;
      await field('Note', 'Fix the rounding');
      await press('Upgrade');
      expect(planned()).toHaveLength(asked);
      expect(sentTo(start).map(({ input }) => input)).toEqual([{ ...plan.execute.input, ...LIMIT, note: 'Fix the rounding' }]);
    });

    it('gives the plan back as it came, and goes to its run once that began', async () => {
      const plan = fresh(stored());
      serve(plan);
      question();
      const { opened } = await show('helm-upgrade');
      await press('Values');
      await press('Review');
      await press('Upgrade');
      expect(sentTo(start)).toEqual([{ action: 'helm.release.upgrade', type: 'helm:releases', input: { ...(plan as unknown as { execute: { input: object } }).execute.input, ...LIMIT } }]);
      await tell(RUN, { ...upgrades.run('checking'), plan: plan.plan });
      expect(opened).toEqual([]);
      await tell(RUN, { ...upgrades.run('running'), plan: plan.plan });
      expect(opened).toEqual([{ page: 'helm-run', params: { ...answers.release, plan: plan.plan } }]);
    });

    it('stays with the text when the plan was refused at its start', async () => {
      const plan = fresh(stored());
      serve(fresh(stored()), plan);
      const answer = question();
      const { opened } = await show('helm-upgrade');
      await press('Values');
      await type(TYPED);
      await press('Review');
      await press('Upgrade');
      await tell(RUN, { ...upgrades.run('refused', { ended: '2026-12-23T19:10:09Z', outcome: { code: 'planDiffers', text: 'It differs.', applied: 0, notApplied: 2, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no' }, record: null }), plan: plan.plan });
      await answer({ status: 'error', code: 'CONFLICT', message: 'x', fields: { '/plan': 'Deployment/checkout changed since the plan. Nothing was changed.' } });
      expect(opened).toEqual([]);
      expect(said()).toContain('Refused: Deployment/checkout changed since the plan');
      await press('Plan again');
      await goTo('Values');
      expect(editor().value).toBe(TYPED);
    });

    it('says that the run refused a plan that the host had taken, and plans again with the same text', async () => {
      const plan = fresh(stored());
      serve(fresh(stored()), plan);
      const answer = question();
      const { opened } = await show('helm-upgrade');
      await press('Values');
      await type(TYPED);
      await press('Review');
      await press('Upgrade');
      await answer({ status: 'ok', output: {} });
      await tell(RUN, { ...upgrades.run('refused', { ended: '2026-12-23T19:10:09Z', outcome: { code: 'planDiffers', text: 'Secret/checkout-key changed since the plan was made. Nothing was changed.', applied: 0, notApplied: 2, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no' }, record: null }), plan: plan.plan });
      expect(opened).toEqual([]);
      expect(said()).toContain('Refused: Secret/checkout-key changed since the plan was made');
      expect(said()).not.toContain('Upgrade started');
      await press('Plan again');
      await goTo('Values');
      expect(editor().value).toBe(TYPED);
    });

    it.each([['typed values', TYPED, true], ['no typed values', '', false]])('says after four hours that %s are gone only where it knows it', async (_, text, says) => {
      const plan = fresh(stored());
      serve(...(text ? [fresh(stored()), plan] : [plan]));
      question();
      await show('helm-upgrade');
      await press('Values');
      if (text) await type(text);
      await press('Review');
      await press('Upgrade');
      cleanup();
      vi.advanceTimersByTime(4 * 3_600_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'failed'], [6, 'deployed']))];
      fake.rows[RUN] = [record('helm:runs', { ...upgrades.rolledBack('succeeded', { run: 'RUN-GONE' }), plan: plan.plan, metadata: answers.release })];
      const { opened } = await show('helm-run');
      await press('Plan again…');
      const { params } = opened.at(-1)!;
      expect(JSON.stringify(params)).not.toContain('s3cret');
      cleanup();
      fake.rows[RUN] = [];
      serve(fresh(stored()));
      await show('helm-upgrade', params);
      expect(said().includes('Values not kept')).toBe(says);
      await press('Values');
      expect(said().includes('Values not kept')).toBe(says);
      await type(TYPED);
      expect(said()).not.toContain('Values not kept');
    });

    it('says nothing of typed values in a window that knows nothing of them', async () => {
      serve(fresh(stored()));
      await show('helm-upgrade');
      cleanup();
      await show('helm-upgrade', { again: '1' });
      expect(said()).not.toContain('Values not kept');
    });

    it('comes back from a run that failed with the chart, the version and the values of it', async () => {
      const plan = fresh(stored()), metadata = answers.release;
      serve(plan, fresh(stored()));
      question();
      await show('helm-upgrade');
      await press('Values');
      await type(TYPED);
      await press('Review');
      await press('Upgrade');
      cleanup();
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'failed'], [6, 'deployed']))];
      fake.rows[RUN] = [record('helm:runs', { ...upgrades.rolledBack('succeeded', { run: 'RUN-AGAIN' }), metadata })];
      const { opened } = await show('helm-run');
      await press('Plan again…');
      const { page, params } = opened.at(-1)!;
      expect(page).toBe('helm-upgrade');
      expect(JSON.stringify(params)).not.toContain('s3cret');
      cleanup();
      fake.rows[RUN] = [];
      serve(fresh(stored()));
      await show('helm-upgrade', params);
      expect(editor().value).toBe(TYPED);
    });

    it('says that nothing was started where the host has no window to ask in', async () => {
      const page = review(stored());
      const { opened } = await page, answer = question();
      await press('Upgrade');
      await answer({ status: 'error', code: 'UNAVAILABLE', message: 'The confirmation window is unavailable.' });
      expect(said()).toContain('Not started: needs the desktop app');
      expect(opened).toEqual([]);
    });
  });

  describe('its run', () => {
    async function follow(run: { readonly metadata: typeof answers.release }, newest: readonly (readonly [number, string])[] = [[8, 'failed'], [6, 'deployed']]) {
      fake.rows[DETAIL] = [record('helm:releases', answers.detail(...newest))];
      fake.rows[RUN] = [record('helm:runs', run)];
      return show('helm-run');
    }

    it('follows an upgrade in its own words', async () => {
      await follow(upgrades.run('running'), [[8, 'pending-upgrade'], [6, 'deployed']]);
      expect(said()).toContain('Upgrade checkout to 2.10.0');
      expect(said()).toContain('r6 → r8');
      expect(said()).toContain('Pre-upgrade');
      expect(said()).not.toContain('rollback');
      question();
      await press('Stop upgrade…');
      expect(textIn(document.querySelector('dialog'))).toContain('work / shop');
      await press('Stop');
      expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: 'RUN-ONE' } }]);
    });

    it('asks for the log that was kept of a Pod once that is gone, as a question of its own', async () => {
      const side = { ready: 0, desired: 1, total: 1, failing: 1, causes: [{ reason: 'Crashed', count: 1 }], items: [{ name: 'checkout-a', uid: 'uid-a', word: 'failing', reason: 'Crashed', restarts: 2, container: 'app', exitCode: 1 }], more: 0 };
      const rollout = { at: '2026-12-23T19:10:10Z', state: 'known', more: 0, items: [{ id: 'apps/Deployment//checkout', kind: 'Deployment', name: 'checkout', namespace: 'shop', sided: true, new: side, old: null }] };
      const asked = () => sentTo(call).filter(({ action }) => action === 'helm.run.logs');
      fake.pod = 'there';
      await follow(upgrades.rolledBack('succeeded', { run: 'RUN-LOG', rollout }) as unknown as { readonly metadata: typeof answers.release });
      fireEvent.click([...document.querySelectorAll('[role="radio"]')].find(item => item.textContent.startsWith('Upgrade'))!);
      expect(asked()).toEqual([]);
      call.mockResolvedValue(jsonToValue({ logs: [{ object: 'apps/Deployment//checkout', reason: 'Crashed', pod: 'checkout-a', uid: 'uid-a', container: 'app', at: '2026-12-23T19:10:09Z', lines: [{ at: '2026-12-23T19:10:08.5Z', text: 'fatal: no database' }, { at: '', text: '' }] }] }));
      fake.pod = 'gone';
      await tell(RUN, upgrades.rolledBack('succeeded', { run: 'RUN-LOG', rollout: { ...rollout, more: 1 } }) as unknown as { readonly metadata: typeof answers.release });
      expect(asked()).toEqual([{ action: 'helm.run.logs', type: 'helm:runs', input: { run: 'RUN-LOG' } }]);
      expect(textIn(document.querySelector('[aria-label="Pod checkout-a"]'))).toContain(`Log at ${clock('2026-12-23T19:10:09Z', true)}Pod checkout-aappExit 1`);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    });

    it('names what an upgrade left because it is not of the release', async () => {
      const failed = upgrades.rolledBack('succeeded', { run: 'RUN-LEFT' }) as unknown as { readonly metadata: typeof answers.release; readonly steps: readonly object[] };
      await follow({ ...failed, steps: [...failed.steps, { id: 'apply:/ConfigMap//old', phase: 'apply', kind: 'object', name: 'ConfigMap/old', object: '/ConfigMap//old', state: 'passed', result: 'notOurs', text: '' }] } as typeof failed);
      expect(rowsIn('Left in cluster')).toEqual(['ConfigMap oldNot ours']);
    });

    it('shows the rollback as a second part while it works, with one stop for both', async () => {
      await follow(upgrades.rollingBack({ run: 'RUN-TWO' }));
      for (const line of ['Rollback to r6: Deployment checkout', 'Readiness: Not ready: Deployment/checkout']) expect(status()).toContain(line);
      expect(said()).toContain('Upgrade: failed');
      expect(said()).toContain('Rollback to r6: running');
      expect(said()).toContain('Pre-rollback');
      const [own] = [...document.querySelectorAll('[role="radio"]')].filter(item => item.textContent.startsWith('Upgrade'));
      fireEvent.click(own!);
      expect(said()).toContain('Pre-upgrade');
      expect(said()).not.toContain('Pre-rollback');
      question();
      await stops('Stop upgrade…');
      expect(sentTo(start)).toEqual([{ action: 'helm.run.stop', type: 'helm:runs', input: { run: 'RUN-TWO' } }]);
      expect(buttons('Stop rollback…')).toHaveLength(0);
    });

    it.each([
      ['succeeded', 'Rolled back to r6'], ['failed', 'Rollback failed: Deployment/checkout was refused'], ['stopped', 'Rollback stopped'], ['refused', 'Rollback refused: It would delete PersistentVolumeClaim/other'], ['unknown', 'Rollback result unknown'],
    ])('calls an upgrade failed whose rollback %s', async (how, line) => {
      const { opened } = await follow(upgrades.rolledBack(how));
      expect(document.querySelector('header')?.textContent ?? said()).toContain('Failed');
      for (const text of [line, 'Deployment/checkout did not get ready', 'r8 failed']) expect(status()).toContain(text);
      expect(buttons('Review rollback to r6…')).toHaveLength(how === 'succeeded' ? 0 : 1);
      await press('Plan again…');
      expect(opened.at(-1)?.page).toBe('helm-upgrade');
    });

    it('says why no rollback began, though there is no run of one', async () => {
      const options = { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback' };
      await follow(upgrades.run('failed', { ended: '2026-12-23T19:10:09Z', options, outcome: { code: 'timedOut', text: 'Timed out while the computer slept.', applied: 1, notApplied: 1, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'refused', rollbackReason: 'The computer slept past the time of this run, so nothing more is changed without a person.' }, record: { revision: 8, status: 'failed', settled: true, previous: { revision: 6, status: 'deployed' } } }));
      expect(status()).toContain('Timed out while the computer slept');
      expect(status()).toContain('Rollback refused: The computer slept past the time of this run');
      expect(buttons('Review rollback to r6…')).toHaveLength(1);
    });

    it.each([
      ['succeeded', real.succeeded, [[2, 'deployed'], [1, 'superseded']], ['Upgraded to web 2.0.0', 'r2 deployed', 'r1 superseded'], ['failed', 'Rollback']],
      ['failed in a hook', real.hookFailed, [[2, 'failed'], [1, 'deployed']], ['Hook web-hook failed', '0/3', 'r1 still deployed', 'Rollback not needed'], ['Rolled back', 'Nothing changed']],
      ['was refused', real.refused, [[2, 'deployed'], [1, 'superseded']], ['ConfigMap/web-config changed since the plan was made', 'not stored'], ['Rolled back']],
      ['was rolled back', real.hookFailedBack, [[3, 'deployed'], [2, 'failed'], [1, 'superseded']], ['Hook web-hook failed', 'r2 failed', 'r3 deployed', 'Rolled back to r1'], ['is newer', 'Nothing changed']],
    ] as const)('tells what the plugin itself said of an upgrade that %s', async (_, run, newest, told, never) => {
      vi.setSystemTime(Date.parse(run.ended) + 10_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(run.metadata, ...newest))];
      fake.rows[RUN] = [record('helm:runs', run)];
      await show('helm-run', run.metadata);
      expect(said()).toContain('Upgrade web to 2.0.0');
      for (const line of told) expect(status()).toContain(line);
      for (const line of never) expect(status()).not.toContain(line);
    });

    it('reads every plan that the plugin gave, whole', () => {
      for (const plan of [real.plan, real.planBack, real.planSchema, real.planBadYaml, real.planDeletesLater, real.planReset, real.planUnsteady, real.planImmutable]) {
        const read = upgradePlanOf(jsonToValue(plan), plan.release, '2.0.0');
        expect(read?.plan).toMatchObject({ ready: plan.ready, from: { revision: 1 }, result: 2, chart: { name: 'web', version: '2.0.0', signature: 'unsigned' } });
        expect(read?.plan.objects).toHaveLength(plan.objects.length);
        expect(read?.plan.values?.choices).toHaveLength(3);
        expect(read?.plan.values?.fields).toHaveLength(plan.values.fields.length);
        expect(read?.execute === undefined).toBe(!plan.ready);
      }
      const later = upgradePlanOf(jsonToValue(real.planDeletesLater), real.planDeletesLater.release, '2.0.0')!.plan;
      expect(lossIn(later)).toMatchObject({ objects: [], later: ['/PersistentVolumeClaim//web-data'], sure: true });
      expect(upgradePlanOf(jsonToValue(real.planUnsteady), real.planUnsteady.release, '2.0.0')!.plan.objects.some(({ unsteady }) => unsteady)).toBe(true);
      expect(upgradePlanOf(jsonToValue(real.planBadYaml), real.planBadYaml.release, '2.0.0')!.plan.checks.find(({ id }) => id === 'values')).toMatchObject({ line: 2 });
    });

    it('says that no rollback ran after a stop', async () => {
      await follow(upgrades.run('stopped', { ended: '2026-12-23T19:10:09Z', options: { wait: 'workloads', timeoutSeconds: 300, onFailure: 'rollback' }, outcome: { code: 'stoppedByPerson', text: '1 of 2 objects were applied.', applied: 1, notApplied: 1, unknown: 0, stillRunning: [], notReady: [], rolledBack: 'no' }, record: { revision: 8, status: 'failed', settled: true, previous: { revision: 6, status: 'deployed' } } }));
      for (const fact of ['No rollback', 'r8 failed', 'r6 deployed']) expect(status()).toContain(fact);
      expect(buttons('Review rollback to r6…')).toHaveLength(1);
    });

    it('understands no rollback that it cannot read, and takes a new word for how it went as not known', () => {
      expect(runOf(upgrades.rollingBack({ rollback: { operation: 'rollback', to: 6 } }), answers.release)).toBeUndefined();
      const odd = upgrades.rolledBack('succeeded');
      expect(runOf({ ...odd, outcome: { ...odd.outcome as object, rolledBack: 'partly' } }, answers.release)).toMatchObject({ outcome: { rolledBack: 'unknown' } });
    });

    it('offers the recovery of an upgrade that nobody ended', async () => {
      const { opened } = await follow(answers.stored('pending-upgrade') as { metadata: typeof answers.release }, [[8, 'pending-upgrade'], [6, 'deployed']]);
      await press('Review recovery…');
      expect(opened.at(-1)?.page).toBe('helm-recovery');
    });
  });

  describe('its installs', () => {
    const asked = () => call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'helm.release.install.plan');
    const inputs = () => asked().map(({ input }) => valueToJSON(input!) as Record<string, unknown>);
    /** A plan is made once a person stops typing a name. */
    const rest = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const listed = () => rowsIn('Charts');
    const row = async (list: string, name: string) => { fireEvent.click([...document.querySelectorAll(`ul[aria-label="${list}"] button`)].find(item => item.textContent.includes(name))!); await settle(); };
    const flip = async (name: string) => { fireEvent.click([...document.querySelectorAll('[role="switch"]')].find(item => item.getAttribute('aria-label') === name || document.querySelector(`label[for="${item.id}"]`)?.textContent.startsWith(name))!); await rest(); };
    beforeEach(() => { repositories(upgrades.repository('northstar'), upgrades.repository('registry', 'oci')); fake.rows[RUN] = []; fake.rows[DETAIL] = []; });
    it('asks for no logo by a name alone, before the chart has answered or when nothing reads it', async () => {
      looked.length = 0;
      let answer: (value: unknown) => void = () => undefined;
      call.mockImplementation(async ({ request }) => request.action === 'list-charts' ? jsonToValue(installs.charts())
        : jsonToValue(await new Promise(done => { answer = done; }) as Parameters<typeof jsonToValue>[0]));
      await show('helm-install');
      await choose('Repository', 'northstar');
      looked.length = 0;
      await row('Charts', 'checkout');
      expect(looked).toEqual([]);
      const { data } = upgrades.versions();
      await act(async () => { answer({ data: { ...data, icon: 'https://icons.test/own.svg', sources: [] } }); await vi.advanceTimersByTimeAsync(20); });
      expect(looked.at(-1)).toBe('like:kubernetes/helm:releases?{"chart":"checkout","chartIcon":"https://icons.test/own.svg"}');

      cleanup();
      looked.length = 0;
      await show('helm-install');
      await pick('Registry');
      await field('Reference', 'oci://evil.test/charts/Cert_Manager');
      expect(looked).toEqual([]);
    });

    it('offers no Secret of the namespace before while another one is typed', async () => {
      await values(fresh(installs.plan()));
      expect(editor().dataset.schema).toContain('fast-ssd');
      fireEvent.change([...document.querySelectorAll('label')].find(item => item.textContent.startsWith('Namespace'))!.control!, { target: { value: 'pay' } });
      expect(editor().dataset.schema).toBeDefined();
      expect(editor().dataset.schema).not.toContain('fast-ssd');
      await rest();
      expect(editor().dataset.schema).toContain('fast-ssd');
    });

    it('says where the chart comes from beside its name', async () => {
      await values(fresh(installs.plan()));
      expect(document.querySelector('header')?.textContent).toContain('northstar');

      cleanup();
      serve(fresh(installs.plan()));
      await show('helm-install');
      await pick('Registry');
      await field('Reference', 'oci://ghcr.test/evil-corp/charts/cert-manager');
      await field('Version', '1.0.0');
      await press('Values');
      expect(document.querySelector('header')?.textContent).toContain('ghcr.test/evil-corp/charts');
    });

    /** Goes to the values with a chart of the repository. */
    async function values(...plans: readonly (object | Error)[]) {
      serve(...plans);
      const page = await show('helm-install');
      await choose('Repository', 'northstar');
      await row('Charts', 'checkout');
      await press('Values');
      await rest();
      return page;
    }
    const review = async (...plans: readonly (object | Error)[]) => { const page = await values(...plans); await press('Review'); return page; };
    /** The review of a plan that a real cluster gave, reached by a reference. */
    async function openReal(plan: { readonly release: typeof answers.release; readonly chart: { readonly version: string } }, params: Record<string, string> = {}) {
      serve(fresh({ ...plan, expires: '2026-12-23T19:25:00Z' }));
      const page = await show('helm-install', { namespace: plan.release.namespace, ...params });
      await pick('Registry');
      await field('Reference', `oci://registry.example.com/charts/${plan.release.name}`);
      await field('Version', plan.chart.version);
      await press('Values');
      await rest();
      return page;
    }

    it('keeps what is typed as a draft of the values and of the name, until the values are emptied', async () => {
      await values(fresh(installs.plan()));
      expect([...fake.unsaved]).toEqual([]);
      await type('tag: one');
      expect([...fake.unsaved]).toEqual(['Install']);
      await type('');
      expect([...fake.unsaved]).toEqual([]);
      await field('Name', 'shop');
      expect([...fake.unsaved]).toEqual(['Install']);
      // The name that the page proposes is not typed.
      await field('Name', 'checkout');
      expect([...fake.unsaved]).toEqual([]);
    });

    it('is the same install when the page is opened again, until it is discarded', async () => {
      await values(fresh(installs.plan()));
      await type('tag: one');
      await field('Name', 'shop');
      cleanup();
      // Opened with no chart, as "Install chart" opens it: the chart and the name are those that the values were typed for.
      serve(fresh(installs.plan()));
      await show('helm-install');
      await rest();
      expect(editor().value).toBe('tag: one');
      expect(said()).toContain('Install shop');
      await press('Discard');
      expect(editor().value).toBe('');
      expect([...fake.unsaved]).toEqual([]);
    });

    it('keeps of a planned-again run what was chosen over it: another version of its chart is asked for without the run\'s digest', async () => {
      const digest = `sha256:${'a'.repeat(64)}`, address = { again: 'checkout', namespace: 'shop' };
      const asked = () => call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'helm.release.install.plan').map(({ input }) => valueToJSON(input!) as Record<string, unknown>).at(-1);
      const open = async () => { serve(fresh(installs.plan())); await show('helm-install', address); await rest(); };
      // What `Plan again` of a failed install leads back to: the run's chart, with the digest that its chart page gave.
      keepDraft('work', { namespace: 'shop', name: 'checkout' }, { plan: 'PLAN-OLD', text: 'tag: one', choice: { source: 'repository', repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0', reference: '', tag: '', digest } });
      await open();
      await press('Values');
      await rest();
      expect(asked()).toMatchObject({ version: '2.10.0', digest });
      await type('tag: two');
      await goTo('Chart');
      await row('Versions of checkout', '2.9.0');
      cleanup();
      // The page is drawn again, as after another tab: the version that was chosen is the one it has, and the run's digest is none of it.
      await open();
      await press('Values');
      await rest();
      expect(editor().value).toBe('tag: two');
      expect(asked()).toMatchObject({ version: '2.9.0' });
      expect(asked()).not.toHaveProperty('digest');
    });

    it('keeps a planned-again run\'s chart when the values are emptied after a new load of the plugin', async () => {
      const address = { again: 'checkout', namespace: 'shop' }, release = { namespace: 'shop', name: 'checkout' };
      const open = async () => { serve(fresh(installs.plan())); await show('helm-install', address); await rest(); };
      keepDraft('work', release, { plan: 'PLAN-OLD', text: 'tag: one', choice: { source: 'repository', repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0', reference: '', tag: '', digest: '' } });
      await open();
      await press('Values');
      await rest();
      await type('tag: two');
      // A new load of the plugin has the host's draft and none of its own memory.
      dropDraft('work', release);
      cleanup();
      // With the run gone from the plugin's memory the page opens at the values.
      await open();
      await type('');
      await goTo('Chart');
      expect(document.querySelector('ul[aria-label="Versions of checkout"]')).not.toBeNull();
    });

    it('opens a planned-again run at its chart where what was chosen over it is not whole', async () => {
      const address = { again: 'checkout', namespace: 'shop', step: 'values' };
      keepDraft('work', { namespace: 'shop', name: 'checkout' }, { plan: 'PLAN-OLD', text: 'tag: one', choice: { source: 'repository', repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '', reference: '', tag: '', digest: '' } });
      serve(fresh(installs.plan()));
      await show('helm-install', address);
      await rest();
      expect(document.querySelector('textarea[aria-label="Your values"]')).toBeNull();
    });

    it('keeps the values until a run has taken them: a refused start leaves them', async () => {
      const plan = fresh(installs.plan());
      await values(plan);
      await type('tag: one');
      await press('Review');
      const answer = question();
      await press('Install');
      await answer({ status: 'denied' });
      expect([...fake.unsaved]).toEqual(['Install']);
      const again = question();
      await press('Install');
      await again({ status: 'ok' } as ActionOutcome);
      await tell(RUN, answers.run('running', { plan: plan.plan }));
      expect([...fake.unsaved]).toEqual([]);
    });

    it('keeps the values of an upgrade as a draft', async () => {
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([7, 'deployed'], [6, 'superseded']))];
      answerPlans(fresh(upgrades.plan()));
      await show('helm-upgrade');
      await press('Values');
      expect([...fake.unsaved]).toEqual([]);
      await type('tag: one');
      expect([...fake.unsaved]).toEqual(['Upgrade']);
      await type('');
      expect([...fake.unsaved]).toEqual([]);
    });

    it('is started by no Enter in a field of any step', async () => {
      const at = await show('helm-install');
      expect(await enterEverywhere()).toBeGreaterThan(0);
      cleanup();
      await values(fresh(installs.plan()));
      expect(await enterEverywhere()).toBeGreaterThan(2);
      await press('Review');
      expect(isOff('Install')).toBe(false);
      expect(await enterEverywhere()).toBeGreaterThan(0);
      expect(start).not.toHaveBeenCalled();
      expect(at.opened).toEqual([]);
    });

    it('asks about the plan of another release after a declined question, and says how long to wait where the host asks nobody', async () => {
      const { plan } = installed, names = ['one', 'two'];
      await declined(async () => { await openReal({ ...plan, release: { ...plan.release, name: names.shift()! } }); await press('Review'); }, 'Install');
    });

    it('says of definitions that were left out that they were skipped', async () => {
      const { succeeded } = installed, step = { id: 'crds:gears', phase: 'crds', kind: 'definition', object: 'apiextensions.k8s.io/CustomResourceDefinition//gears.example.com', name: 'CustomResourceDefinition/gears.example.com', planned: 'skip', state: 'passed', result: 'unchanged', text: '', started: '', ended: '' };
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(succeeded.metadata, [1, 'deployed']))];
      fake.rows[RUN] = [record('helm:runs', { ...succeeded, steps: [...succeeded.steps.slice(0, 2), step, ...succeeded.steps.slice(2)] })];
      await show('helm-run', succeeded.metadata);
      const [stage] = [...document.querySelectorAll('[aria-label="Stages"] button')].filter(item => item.textContent.startsWith('CRDs'));
      expect(stage?.textContent).toMatch(/^CRDs\s*Skipped\s*$/);
      expect(said()).not.toContain('Unchanged');
    });

    it('is entered from the list of releases', async () => {
      fake.rows['helm.release.health'] = [];
      const { opened } = await show('helm-releases');
      expect(document.querySelector('header [data-ov-part="avatar"]')?.parentElement?.textContent).toContain('work');
      await press('Install chart…');
      expect(opened).toEqual([{ page: 'helm-install' }]);
    });

    it('goes on with a chart of Artifact Hub, whose repository is none of Helm', async () => {
      serve(fresh(installs.plan()));
      await show('helm-install', { hub: 'org', chart: 'web', version: '2.0.0' });
      expect(said()).not.toContain('Choose a repository');
      expect(isOff('Values')).toBe(false);
      await press('Values');
      const read = call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'helm.charts.read').map(({ input }) => valueToJSON(input!));
      expect(read).toContainEqual({ source: 'hub:org', name: 'web', version: '2.0.0' });
      expect(JSON.stringify(read)).not.toContain('repo:org');
      await press('Chart, done');
      await press('Repository');
      expect(isOff('Values')).toBe(true);
      expect(said()).not.toContain('org removed');
    });

    it('finds a chart by a search in the index, and loads no picture that the index names', async () => {
      serve(fresh(installs.plan()));
      await show('helm-install');
      await choose('Repository', 'northstar');
      expect(listed()).toEqual(['checkoutTakes the orders of a shop2.10.0', 'otherDeprecated0.3.0']);
      expect(said()).toContain('Index 2 days old');
      expect(document.body.innerHTML).not.toContain('pictures.example.com');
      fireEvent.change(document.querySelector('input[aria-label="Find a chart"]')!, { target: { value: 'ord' } });
      await rest();
      const lists = call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'list-charts');
      expect(lists.map(({ input }) => valueToJSON(input!))).toEqual([{}, { search: 'ord' }]);
      expect(lists[0]).toMatchObject({ reference: { address: { type: 'helm:repositories', id: 'northstar' } } });
      expect(isOff('Values')).toBe(true);
      await row('Charts', 'checkout');
      // The newest version goes with the chart, and another one can take its place.
      expect(isOff('Values')).toBe(false);
      await row('Versions of checkout', '2.9.0');
      await press('Values');
      await rest();
      expect(inputs().at(-1)).toMatchObject({ chart: 'checkout', version: '2.9.0' });
    });

    it('says when an index was never fetched, and fetches it', async () => {
      call.mockRejectedValue(rejection('NOT_FOUND', 'The index was never fetched.'));
      start.mockResolvedValue({ status: 'ok' } as ActionOutcome);
      await show('helm-install');
      await choose('Repository', 'northstar');
      expect(said()).toContain('No index yet');
      await press('Fetch index');
      expect(sentTo(start)).toEqual([{ action: 'refresh-repository', type: 'helm:repositories', input: {} }]);
    });

    it('opens the readme when asked, as text: no picture is loaded, and a link opens through the host', async () => {
      call.mockImplementation(async ({ request: { action } }) => jsonToValue(action === 'list-charts' ? installs.charts() : action === 'get-versions' ? installs.versions() : { data: { readme: '# Checkout\n\n![logo](https://pictures.example.com/logo.png) [Site](https://example.com/docs)\n\n<script>alert(1)</script>\n' } }));
      await show('helm-install');
      await choose('Repository', 'northstar');
      await row('Charts', 'checkout');
      expect(call.mock.calls.some(([{ request }]) => request.action === 'get-readme')).toBe(false);
      await press('Readme of checkout');
      vi.useRealTimers();
      const link = await vi.waitFor(() => { const found = [...document.querySelectorAll('section[aria-label="Readme of checkout"] [role="link"]')].find(item => item.textContent.includes('Site')); expect(found).toBeDefined(); return found!; }, 4000);
      expect(call.mock.calls.map(([{ request }]) => request).filter(({ action }) => action === 'get-readme').map(({ input }) => valueToJSON(input!))).toEqual([{ version: '2.10.0' }]);
      expect(document.querySelector('section[aria-label="Readme of checkout"] img, section[aria-label="Readme of checkout"] script')).toBeNull();
      await act(async () => { fireEvent.click(link); });
      expect(external.mock.calls).toEqual([['https://example.com/docs']]);
    });

    it('takes the name from the chart and the namespace from the choice, and asks for the type, because there is no release', async () => {
      await values(fresh(installs.plan()));
      expect(asked()).toHaveLength(1);
      expect(asked()[0]).toMatchObject({ typeTarget: { provider: 'kubernetes', type: 'helm:releases', scope: [{ dimension: 'namespace', match: 'oneOf', values: ['shop'] }] } });
      expect('reference' in asked()[0]!).toBe(false);
      expect(inputs()[0]).toEqual({ name: 'checkout', source: 'repository', repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0', values: '', createNamespace: false, skipCrds: false, wait: 'workloads', onFailure: 'leave' });
      expect(start).not.toHaveBeenCalled();
    });

    it('asks once a person stops typing a name, and never with one that Helm does not take', async () => {
      await values(fresh(installs.plan()));
      for (const name of ['c', 'ca', 'cart']) await field('Name', name);
      expect(asked()).toHaveLength(1);
      await rest();
      expect(inputs().map(({ name }) => name)).toEqual(['checkout', 'cart']);
      await field('Name', 'Cart_1');
      await rest();
      expect(said()).toContain('Small letters, digits, - and .');
      expect(isOff('Review')).toBe(true);
      await field('Name', '');
      await rest();
      expect(said()).toContain('Enter a name');
      expect(asked()).toHaveLength(2);
    });

    it('shows the defaults of the chart beside the text, and keeps what is typed when the name changes', async () => {
      const plan = fresh(installs.plan());
      call.mockImplementation(async ({ request: { action } }) => jsonToValue(action === 'list-charts' ? installs.charts() : action === 'get-versions' ? installs.versions() : action === 'get-values' ? { data: { values: 'replicas: 1\n' } } : JSON.parse(JSON.stringify(plan))));
      await show('helm-install');
      await choose('Repository', 'northstar');
      await row('Charts', 'checkout');
      await press('Values');
      await rest();
      const defaults = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Chart defaults"]')!;
      expect([defaults.value, defaults.readOnly]).toEqual(['replicas: 1\n', true]);
      await type(TYPED);
      await field('Name', 'cart');
      await rest();
      expect(editor().value).toBe(TYPED);
    });

    it.each([
      [installed.planNameTaken, 'Taken, r1 deployed', 'Open release', 'helm-release'], [installed.planHistoryKept, 'Taken, r3 uninstalled', 'Open release', 'helm-release'],
      [{ ...installed.planNameTaken, taken: { storage: 'secret', revision: 1, status: 'pending-install' } }, 'Taken, r1 pending install', 'Open release', 'helm-release'],
    ])('says that the name is taken and by what, and leads there', async (plan, word, way, page) => {
      const { opened } = await openReal(plan);
      expect(said()).toContain(word);
      expect(said()).not.toContain('Release name');
      await press(way);
      expect(opened.at(-1)).toEqual({ page, params: plan.release });
      await press('Review');
      expect(said()).toContain(`Release name · ${word}`);
      expect(isOff('Install')).toBe(true);
    });

    it('says of a name whose install runs that it runs, and leads there and to no recovery until it left its record open', async () => {
      const plan = { ...installed.planNameTaken, taken: { storage: 'secret', revision: 1, status: 'pending-install' } }, run = { ...installed.waiting, metadata: plan.release } as unknown as Told;
      const { opened } = await openReal(plan);
      await tell(RUN, run);
      for (const word of ['Install running', 'Another run in progress']) {
        if (word !== 'Install running') await press('Review');
        expect(said()).toContain(word);
        expect(said()).not.toContain('Taken');
        expect(buttons('Review recovery…')).toHaveLength(0);
        await press('Open run');
        expect(opened.at(-1)).toEqual({ page: 'helm-run', params: plan.release });
      }
      expect(isOff('Install')).toBe(true);
      await tell(RUN, { ...installed.hookFailed, metadata: plan.release, recovery: { possible: true } } as unknown as Told);
      expect(said()).toContain('Taken, r1 pending install');
      await press('Review recovery…');
      expect(opened.at(-1)).toEqual({ page: 'helm-recovery', params: plan.release });
    });

    it('makes a missing namespace a choice, in the values and in the review', async () => {
      const { params } = await openReal(installed.planNoNamespace);
      expect(said()).toContain('Missing');
      serve(fresh({ ...installed.planNewNamespace, expires: '2026-12-23T19:25:00Z' }));
      await flip('Create namespace');
      expect(params()).toMatchObject({ create: '1' });
      expect(inputs().at(-1)).toMatchObject({ createNamespace: true });
      expect(said()).not.toContain('Missing');
      await press('Review');
      expect(isOff('Install')).toBe(false);
      // Nothing could be tried in a namespace that is not there. That is not known, and not refused.
      expect(document.querySelectorAll('tbody [aria-label^="Not tried"]')).toHaveLength(installed.planNewNamespace.objects.length);
      cleanup();
      await openReal(installed.planNoNamespace);
      await press('Review');
      expect(said()).toContain('Namespace · Missing');
      // Nothing was compared.
      expect(said()).not.toContain('No object changes');
      await press('Create namespace');
      await rest();
      expect(inputs().at(-1)).toMatchObject({ createNamespace: true });
    });

    it('has no way around a namespace that is being deleted', async () => {
      await review(fresh(installs.blocked(installs.check('namespace', 'fail', { title: 'Namespace', blocks: true }), { namespace: { name: 'shop', state: 'terminating', create: false } })));
      expect(said()).toContain('Namespace · Being deleted');
      expect(buttons('Create namespace')).toHaveLength(0);
      expect(buttons('Open values')).toHaveLength(1);
    });

    it('marks each object as new, and says how far it reaches and what its rights open', async () => {
      await openReal(installed.planWideRights);
      await press('Review');
      const rows = [...document.querySelectorAll('[aria-label="Changes of the install"] tbody tr')].map(item => item.textContent);
      expect(rows).toHaveLength(installed.planWideRights.objects.length);
      expect(rows.filter(text => text.includes('Cluster-wide'))).toHaveLength(installed.planWideRights.reach.cluster.length);
      expect(rows.find(text => text.includes('ClusterRoleweb'))).toContain('Reads secrets');
      expect(marks('Created: ')).toEqual([`${installed.planWideRights.objects.length}`]);
      expect(marks('Changed: ', 'Deleted: ')).toEqual([undefined, undefined]);
      expect(document.querySelector('header')?.textContent).toContain('r1');
      expect(document.querySelector('header')?.textContent).not.toContain('→');
    });

    it('counts each risk, lists only the objects that have it when asked, and puts them first', async () => {
      const [first] = installed.planWideRights.reach.rights;
      await openReal({ ...installed.planWideRights, reach: { ...installed.planWideRights.reach, rights: [{ ...first!, grants: ['secrets', 'workloads', 'webhooks'] }, ...installed.planWideRights.reach.rights.slice(1)] } } as typeof installed.planWideRights);
      await press('Review');
      const rows = () => [...document.querySelectorAll('[aria-label="Changes of the install"] tbody tr')].map(item => item.textContent);
      expect(rows().slice(0, 2)).toEqual([expect.stringContaining('ClusterRoleweb'), expect.stringContaining('Roleweb')]);
      // Two words have room, and the others are counted.
      expect(rows()[0]).toContain('Cluster-wideReads secrets2');
      expect(document.querySelector<HTMLElement>('tbody [aria-label^="Changes webhooks, Runs Pods"]')?.tabIndex).toBe(0);
      await press('1 Changes webhooks');
      expect(rows()).toHaveLength(1);
      await press('2 Reads secrets');
      expect(rows()).toHaveLength(2);
      expect(buttons('2 Reads secrets')[0]!.getAttribute('aria-pressed')).toBe('true');
      await press('2 Reads secrets');
      expect(rows()).toHaveLength(installed.planWideRights.objects.length);
    });

    it('names what exists already and who has it, and offers no way to take it over', async () => {
      await openReal(installed.planObjectExists);
      await press('Review');
      expect(said()).toContain('ConfigMap web-config exists');
      expect(document.querySelector('tbody [aria-label^="Exists already"]')).not.toBeNull();
      expect(isOff('Install')).toBe(true);
    });

    it('shows the text of a new object, which only the plan has', async () => {
      await review(fresh(installs.plan()));
      await press('Planned text of ConfigMap checkout');
      const text = document.querySelector<HTMLTextAreaElement>('dialog textarea');
      expect([text?.getAttribute('aria-label'), text?.value.includes('key: <hidden>')]).toEqual(['Planned manifest of ConfigMap checkout, r1', true]);
      expect(marks('Hidden values')).toEqual(['1']);
      expect(call.mock.calls.some(([{ request }]) => request.action === 'helm.release.manifest')).toBe(false);
    });

    it('lists the definitions, says what an uninstall leaves, and lets a person leave them out', async () => {
      const { params } = await openReal(installed.planDefinitions, { fail: 'uninstall' });
      await press('Review');
      expect(rowsIn('CRDs')).toEqual(['things.example.com']);
      expect(rowsIn('Kept on uninstall')).toEqual(['CustomResourceDefinition things.example.com']);
      expect(said()).toContain('Delete data, maybe more thanThing oneOn uninstall');
      await flip('Install CRDs');
      expect(params()).toMatchObject({ crds: 'skip' });
      expect(inputs().at(-1)).toMatchObject({ skipCrds: true });
    });

    it('says when nobody can ask for a plan in this namespace', async () => {
      fake.unreached = rejection('FORBIDDEN', 'You may not read releases here.');
      await values(fresh(installs.plan()));
      expect(said()).toContain('No plan: You may not read releases here');
      expect(asked()).toHaveLength(0);
    });

    it('starts exactly what the plan says, and goes to the run', async () => {
      const plan = fresh(installs.plan()) as ReturnType<typeof installs.plan>;
      const { opened } = await review(plan);
      question();
      await press('Install');
      expect(start.mock.calls[0]![0].request).toMatchObject({ action: 'helm.release.install', typeTarget: { type: 'helm:releases' } });
      expect(valueToJSON(start.mock.calls[0]![0].request.input!)).toEqual({ ...plan.execute.input, ...LIMIT });
      await tell(RUN, { ...installed.waiting, metadata: answers.release, plan: plan.plan });
      expect(opened).toEqual([{ page: 'helm-run', params: { ...answers.release, plan: plan.plan } }]);
    });

    it('names the run by its record in Activity for a stop: it was started on no release', async () => {
      const plan = fresh(installs.plan()) as ReturnType<typeof installs.plan>;
      await review(plan);
      const answer = question(), stopRun = fake.stopRun = vi.fn(async () => 'reached' as const);
      await press('Install');
      await answer({ status: 'ok', value: jsonToValue(null), activityId: 'activity-1' } as ActionOutcome);
      const target = (start.mock.calls[0]![0].request as { readonly typeTarget?: unknown }).typeTarget;
      cleanup();
      fake.rows[RUN] = [record('helm:runs', { ...installed.waiting, metadata: answers.release, plan: plan.plan } as Told)];
      await show('helm-run', { plan: plan.plan });
      await press('Stop install…');
      expect(target).toBeDefined();
      expect(stopRun.mock.calls).toEqual([[{ typeTarget: target, activityId: 'activity-1' }]]);
    });

    it('takes another time limit for the start, and makes no other plan for it', async () => {
      const page = await review(fresh(installs.plan()) as ReturnType<typeof installs.plan>);
      await limitTo('7');
      await takesAnotherLimit(page, 'Install');
    });

    it('takes a note for the start', async () => {
      const plan = fresh(installs.plan()) as ReturnType<typeof installs.plan>;
      await review(plan);
      const asked = call.mock.calls.length;
      await field('Note', 'Fix the rounding');
      question();
      await press('Install');
      expect(call.mock.calls).toHaveLength(asked);
      expect(sentTo(start).map(({ input }) => input)).toEqual([{ ...plan.execute.input, ...LIMIT, note: 'Fix the rounding' }]);
    });

    it('leaves typed values to the host, and writes none of them anywhere', async () => {
      const { opened, params } = await values(fresh(installs.plan()));
      await type(TYPED);
      await press('Helm releases');
      expect(opened).toHaveLength(1);
      expect(dialogTitle()).toBeUndefined();
      expect(JSON.stringify(params())).not.toContain('s3cret');
    });

    it('plans no install with a source whose name another address took, also in a tab that comes back', async () => {
      serve(fresh(installs.plan()));
      const link = { repository: 'northstar', chart: 'checkout', version: '2.10.0', step: 'review' };
      await show('helm-install', { ...link, mark: 'mark-of-another' });
      expect([isOff('Values'), said().includes('Source changed')]).toEqual([true, true]);
      await press('Values');
      expect(call.mock.calls.filter(([{ request }]) => request.action === 'helm.release.install.plan')).toEqual([]);
    });

    it('takes a chart from the address, so that a list of charts can lead here', async () => {
      serve(fresh(installs.plan()));
      const link = { repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0' }, { params } = await show('helm-install', link);
      await rest();
      expect(inputs()[0]).toMatchObject({ repository: 'northstar', chart: 'checkout', version: '2.10.0' });
      // It can still be another one, and the values are next again.
      await press('Chart, done');
      expect([params().step, isOff('Values')]).toEqual(['chart', false]);
      await press('Values');
      expect(params().step).toBeUndefined();
      cleanup();
      // What was typed is gone with the tab, so one that comes back at the review begins at the values.
      await show('helm-install', { ...link, step: 'review' });
      expect(buttons('Review')).toHaveLength(1);
    });

    const northstar = { repository: 'northstar', mark: 'mark-of-northstar', chart: 'checkout', version: '2.10.0' }, nothing = { repository: '', mark: '', chart: '', version: '' };

    it('is about the chart that the address names now, in its title and in its plan', async () => {
      serve(fresh(installs.plan()));
      const page = await show('helm-install', northstar);
      await rest();
      await type('replicas: 2');
      await page.rerun({ version: '2.9.0' });
      await rest();
      expect(inputs().at(-1)).toMatchObject({ version: '2.9.0', values: '' });
      const count = inputs().length;
      await page.rerun({ ...nothing, reference: 'oci://registry.example.com/charts/other', version: '3.0.0' });
      await rest();
      expect(said()).toContain('Install other');
      expect(inputs()).toHaveLength(count);
      cleanup();
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'deployed'], [7, 'superseded']))];
      const upgrade = await show('helm-upgrade', { source: 'repo:northstar', ...northstar });
      await upgrade.rerun({ version: '2.9.0' });
      expect(planned().at(-1)).toMatchObject({ version: '2.9.0' });
    });

    it('asks a registry that an address names only after a press in this window', async () => {
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'deployed'], [7, 'superseded']))];
      serve(fresh(installs.plan()));
      const link = { reference: 'oci://registry.example.com/charts/other', version: '3.0.0' }, upgrade = { source: 'oci:registry.example.com/charts', chart: 'other', version: '3.0.0' };
      for (const step of [{}, { step: 'values' }, { step: 'review' }]) {
        for (const [page, params] of [['helm-install', link], ['helm-upgrade', upgrade]] as const) {
          await show(page, { ...params, ...step });
          await rest();
          expect(isOff('Values')).toBe(false);
          cleanup();
        }
      }
      expect(call).not.toHaveBeenCalled();
      pressChart({ source: 'oci:registry.example.com/charts', name: 'other', version: '3.0.0' });
      await show('helm-install', link);
      await rest();
      expect(inputs()).toMatchObject([{ source: 'oci', reference: link.reference, version: '3.0.0' }]);
      cleanup();
      await show('helm-upgrade', upgrade);
      expect(planned()).toHaveLength(1);
      cleanup();
      // Another version was not pressed.
      await show('helm-install', { ...link, version: '3.0.1' });
      await rest();
      expect(inputs()).toHaveLength(1);
    });

    it('stays at the values while the repositories are read again', async () => {
      serve(fresh(installs.plan()));
      await show('helm-install', northstar);
      await rest();
      await type('replicas: 2');
      for (const phase of ['loading', 'failed']) {
        fake.state['helm-native-v1'] = { phase };
        await act(async () => { deliver(); });
        expect(editor().value).toBe('replicas: 2');
      }
    });

    it('begins at the chart where the index has no such version any more, and plans nothing', async () => {
      serve(fresh(installs.plan()));
      await show('helm-install', { ...northstar, version: '0.0.9' });
      await rest();
      expect(buttons('Chart, done')).toHaveLength(0);
      expect(buttons('Values')).toHaveLength(1);
      expect(inputs()).toEqual([]);
      cleanup();
      fake.rows[DETAIL] = [record('helm:releases', answers.detail([8, 'deployed'], [7, 'superseded']))];
      // What a person picks instead waits for their press, and it alone is planned.
      for (const [page, link, asked] of [
        ['helm-install', { ...northstar, version: '0.0.9' }, inputs], ['helm-install', { ...northstar, mark: 'mark-of-another' }, inputs], ['helm-upgrade', { ...northstar, source: 'repo:northstar', version: '0.0.9' }, planned],
      ] as const) {
        call.mockClear();
        await show(page, link);
        if (link.mark !== northstar.mark) await choose('Repository', 'northstar');
        await row('Versions of checkout', '2.9.0');
        await rest();
        expect([buttons('Values').length, asked()]).toEqual([1, []]);
        await press('Values');
        await rest();
        expect(asked()).toMatchObject([{ version: '2.9.0', mark: northstar.mark }]);
        cleanup();
      }
    });

    it('reads what a real cluster answered, and nothing that is about something else', () => {
      const plans = [installed.plan, installed.planDefinitions, installed.planDefinitionsExist, installed.planHistoryKept, installed.planNameTaken, installed.planNewNamespace, installed.planNoNamespace, installed.planObjectExists, installed.planQuota, installed.planWideRights];
      for (const plan of plans) {
        const read = installPlanOf(jsonToValue(plan), plan.release, plan.chart.version);
        expect(read?.plan).toMatchObject({ ready: plan.ready, result: 1, space: plan.namespace.state });
        expect(read?.plan.objects).toHaveLength(plan.objects.length);
        expect(read?.execute === undefined).toBe(!plan.ready);
        expect(installPlanOf(jsonToValue(plan), { ...plan.release, name: 'other' }, plan.chart.version)).toBeUndefined();
        expect(installPlanOf(jsonToValue(plan), plan.release, '9.9.9')).toBeUndefined();
        // Artifact Hub lists v1.2.0 of a chart as 1.2.0, and the plugin takes the two for one.
        expect(installPlanOf(jsonToValue({ ...plan, chart: { ...plan.chart, version: `v${plan.chart.version}` } }), plan.release, plan.chart.version)).toBeDefined();
      }
      // A name that something has is never shown as free.
      expect(installPlanOf(jsonToValue({ ...installed.planNameTaken, taken: { storage: 'secret' } }), installed.planNameTaken.release, '2.0.0')).toBeUndefined();
    });
  });

  describe('the run of an install', () => {
    const follow = async (run: { readonly metadata: typeof answers.release }, ...history: readonly (readonly [number, string])[]) => {
      fake.rows[RUN] = [record('helm:runs', run)];
      fake.rows[DETAIL] = history.length ? [record('helm:releases', { ...answers.detailOf(run.metadata, ...history), notes: 'Open the shop.' } as { metadata: typeof answers.release })] : [];
      return show('helm-run', run.metadata);
    };

    it('shows the namespace among the steps, and leads to the notes after success', async () => {
      const { opened } = await follow(installed.newNamespace, [1, 'deployed']);
      for (const fact of ['3/3', 'r1 deployed']) expect(status()).toContain(fact);
      expect(said()).toContain(`Namespace ${installed.newNamespace.metadata.namespace}`);
      expect(said()).toContain('Pre-install');
      expect(document.querySelector('header')?.textContent).not.toContain('→');
      await press('Release notes');
      expect(opened.at(-1)).toEqual({ page: 'helm-release', params: { ...installed.newNamespace.metadata, sheet: 'notes' } });
    });

    it('says that a failed install was uninstalled, what is left, and offers another one', async () => {
      const { opened } = await follow(installed.uninstalled);
      for (const fact of ['Hook web-hook failed', 'Uninstalled']) expect(status()).toContain(fact);
      expect(status()).not.toContain('not stored');
      expect(rowsIn('Left in cluster')).toEqual(['CustomResourceDefinition things.example.com']);
      expect(said()).toContain('Removed');
      expect(buttons('Open Job')).toHaveLength(0);
      expect(buttons('Open release')).toHaveLength(0);
      await press('Install again…');
      expect(opened.at(-1)).toMatchObject({ page: 'helm-install', params: { namespace: installed.uninstalled.metadata.namespace, again: installed.uninstalled.metadata.name } });
    });

    it('leads a failed copy that kept its record to a copy, and never to a plain install', async () => {
      const { hookFailed } = installed, copied = { ...hookFailed, options: { ...hookFailed.options, copyOf: { connection: 'stage', namespace: 'pay', name: 'shop' } } };
      const { opened } = await follow(copied);
      expect(buttons('Install again…')).toHaveLength(0);
      await press('Copy again…');
      expect(opened.at(-1)).toMatchObject({ page: 'helm-copy', params: { again: hookFailed.metadata.name, fromCluster: 'stage', fromNamespace: 'pay', fromName: 'shop' } });
      cleanup();
      await follow(hookFailed);
      expect([...buttons('Copy again…'), ...buttons('Install again…')]).toHaveLength(0);
    });

    it('begins a copy anew from its source, whichever window opened its run', async () => {
      const { uninstalled } = installed, copied = { ...uninstalled, options: { ...uninstalled.options, copyOf: { connection: 'stage', namespace: 'pay', name: 'shop' } } };
      const { opened } = await follow(copied);
      await press('Install again…');
      expect(opened.at(-1)).toMatchObject({ page: 'helm-copy', params: { again: uninstalled.metadata.name, fromCluster: 'stage', fromNamespace: 'pay', fromName: 'shop' } });
      expect(opened.at(-1)?.params).not.toHaveProperty('copy');
      cleanup();
      const plain = await follow(uninstalled);
      await press('Install again…');
      expect(Object.keys(plain.opened.at(-1)!.params as object).filter(key => key.startsWith('from'))).toEqual([]);
    });

    it('names what a failed install left, with the way to each, and goes on with an upgrade, because the name is taken', async () => {
      const { opened } = await follow(installed.hookFailedAfter, [1, 'failed']);
      expect(rowsIn('Left in cluster')).toEqual(['ConfigMap web-config', 'ConfigMap web-old', 'Deployment web', 'Job web-hook']);
      expect(status()).toContain('r1 failed');
      fireEvent.click([...document.querySelectorAll('ul[aria-label="Left in cluster"] button')].find(item => item.textContent.includes('Deployment'))!);
      expect(opened.at(-1)).toEqual({ page: 'deployment', params: { name: 'web' } });
      await press('Upgrade…');
      expect(opened.at(-1)?.page).toBe('helm-upgrade');
    });

    it.each([['failed', 'Deployment/web is still being deleted.', 'Uninstall failed: Deployment/web is still being deleted'], ['refused', 'That would delete other data than the plan named.', 'Uninstall refused: That would delete other data than the plan named'], ['stopped', 'Stopped.', 'Uninstall stopped'], ['partly', '', 'Uninstall result unknown']])('never calls an uninstall that is %s done', async (uninstalled, uninstallReason, word) => {
      await follow({ ...installed.hookFailedAfter, outcome: { ...installed.hookFailedAfter.outcome, uninstalled, uninstallReason } } as typeof installed.hookFailedAfter, [1, 'failed']);
      expect(status()).toContain(word);
      expect(status()).not.toMatch(/Uninstalled/);
      expect(rowsIn('Left in cluster')).toHaveLength(4);
    });

    it('says while it works that it takes away what it made', async () => {
      await follow({ ...installed.uninstalled, state: 'running', phase: 'uninstall', ended: '', outcome: null, stop: { possible: true, requested: '', reason: '' } } as unknown as typeof installed.uninstalled, [1, 'failed']);
      expect(status()).toContain('Uninstalling');
      expect(buttons('Stop install…')).toHaveLength(1);
      expect(rowsIn('Left in cluster')).toEqual([]);
    });

    it('offers the recovery of an install that nobody ended', async () => {
      const { opened } = await follow(installed.storedPending, [1, 'pending-install']);
      await press('Review recovery…');
      expect(opened.at(-1)?.page).toBe('helm-recovery');
    });

    it('understands each record of a real cluster', () => {
      const all = [installed.succeeded, installed.newNamespace, installed.uninstalled, installed.hookFailed, installed.hookFailedAfter, installed.hookTimedOut, installed.neverReady, installed.objectTaken, installed.lostAnswer, installed.stoppedInDefinitions, installed.stoppedInHook, installed.waiting];
      for (const run of all) expect(runOf(run, run.metadata)).toMatchObject({ operation: 'install', from: undefined, result: 1, steps: run.steps.map(({ id }) => ({ id })) });
    });
  });
});
describe('an uninstall', () => {
  type Real = { readonly metadata: typeof answers.release };
  /** The review of a plan that a real cluster gave, whose release is as the plan found it. */
  async function review(plan: typeof gone.plan, params: Record<string, string> = {}, ...more: readonly object[]) {
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(plan.release, [plan.head.revision, plan.head.status]))];
    fake.rows[RUN] = [];
    answerPlans(...[plan, ...more].map(item => fresh({ ...item, expires: '2026-12-23T19:25:00Z' })));
    return show('helm-uninstall', { ...plan.release, ...params });
  }
  const follow = async (run: Real, ...history: readonly (readonly [number, string])[]) => {
    fake.rows[RUN] = [record('helm:runs', run)];
    fake.rows[DETAIL] = history.length ? [record('helm:releases', answers.detailOf(run.metadata, ...history))] : [];
    return show('helm-run', run.metadata);
  };
  const flip = async (name: string) => { fireEvent.click([...document.querySelectorAll('[role="switch"]')].find(item => item.getAttribute('aria-label') === name || document.querySelector(`label[for="${item.id}"]`)?.textContent.startsWith(name))!); await settle(); };
  const inputs = () => sentTo(call as unknown as typeof start).filter(({ action }) => action === 'helm.release.uninstall.plan').map(({ input }) => input);
  const menuOf = async () => { fireEvent.click(document.querySelector('button[aria-label^="More actions"]')!); await settle(); return [...document.querySelectorAll('[role="menuitem"]')]; };

  it.each([['deployed', 'Uninstall…'], ['uninstalled', 'Delete history…']])('is the last entry in the menu of a release that is %s, and no test is offered', async (state, label) => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([1, state]))];
    fake.rows[RUN] = [];
    const { opened } = await show('helm-release');
    const items = await menuOf();
    expect(items.at(-1)?.textContent).toBe(label);
    expect(items.map(item => item.textContent).filter(text => /test/i.test(text))).toEqual([]);
    answerPlans(gone.plan);
    fireEvent.click(items.at(-1)!);
    await settle();
    expect(dialogTitle()).toBe(`${label.slice(0, -1).replace('history', 'history of')} checkout`);
    expect(opened).toEqual([]);
  });

  it.each(['failed', 'pending-install'])('stands in sight on an install that is %s, which has no way back', async state => {
    fake.rows[DETAIL] = [record('helm:releases', answers.detail([1, state]))];
    fake.rows[RUN] = [];
    answerPlans(gone.plan);
    const { opened } = await show('helm-release');
    await press('Uninstall…');
    expect([dialogTitle(), opened]).toEqual(['Uninstall checkout', []]);
    // It says which cluster, by the name and the tile that it has everywhere.
    expect(document.querySelector('dialog [data-ov-part="avatar"]')?.parentElement?.textContent).toMatch(/^work \/ /);
  });

  it('asks about a new plan after a declined question, and says how long to wait where the host asks nobody', async () => {
    await declined(() => review(gone.plan), 'Uninstall');
  });

  describe('the dialog', () => {
    const open = async (plan: object, more: object[] = [], params = {}) => {
      const { release, made, head } = gone.plan;
      vi.setSystemTime(Date.parse(made) + 10_000);
      fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(release, [head.revision, 'deployed']))];
      fake.rows[RUN] = [];
      answerPlans(plan, ...more);
      const page = await show('helm-release', { ...release, ...params });
      await press('More actions for web');
      fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Uninstall…'))!);
      await settle();
      return page;
    };
    const text = () => drawnIn(document.querySelector('dialog'));

    it('names the release, the cluster, what goes and what stays, and asks once', async () => {
      const plan = fresh({ ...gone.plan, warnings: [...gone.plan.warnings, ...gone.planClaimsStay.warnings] }) as typeof gone.plan;
      const { opened } = await open(plan);
      expect(dialogTitle()).toBe('Uninstall web');
      expect(text()).toContain(`work / ${gone.plan.release.namespace}`);
      expect(text()).toContain('Deletes 3 objects and 2 revisions, keeps 2 volumes');
      expect(document.activeElement?.textContent).toBe('Cancel');
      expect(sentTo(call as unknown as typeof start).at(-1)?.input).toEqual({ keepHistory: false, skipHooks: false, storage: 'secret' });
      question();
      await press('Uninstall');
      expect(start).toHaveBeenCalledTimes(1);
      expect(valueToJSON(start.mock.calls[0]![0].request.input!)).toMatchObject({ plan: plan.plan });
      await tell(RUN, { ...gone.uninstalled, metadata: gone.plan.release, plan: plan.plan } as Real);
      expect(opened).toEqual([{ page: 'helm-run', params: { ...gone.plan.release, plan: plan.plan } }]);
      expect(document.querySelector('dialog')).toBeNull();
    });

    it('is off until the loss of data is ticked', async () => {
      // Another release gave these claims. Here they are in the namespace of this one.
      const claims = JSON.parse(JSON.stringify(gone.planClaimsGo).replaceAll(gone.planClaimsGo.release.namespace, gone.plan.release.namespace)) as typeof gone.planClaimsGo;
      const go = fresh(claims), yes = fresh({ ...claims, ready: true, options: { ...gone.planClaimsGo.options, deletesData: true, accept: [YES] }, checks: gone.planClaimsGo.checks.map(item => item.id === 'deletesData' ? { ...item, state: 'pass', blocks: false } : item), execute: gone.plan.execute });
      const here = { release: gone.plan.release, head: gone.plan.head, expires: gone.plan.expires };
      await open({ ...go, ...here }, [{ ...yes, ...here }]);
      expect(isOff('Uninstall')).toBe(true);
      expect(rowsIn('Delete the data of')).toEqual(['StatefulSet db', 'PersistentVolumeClaim data-db-0', 'PersistentVolumeClaim data-db-1']);
      await tick('Delete the data of');
      expect(isOff('Uninstall')).toBe(false);
      expect(start).not.toHaveBeenCalled();
    });

    const here = { release: gone.plan.release, head: gone.plan.head, expires: gone.plan.expires };
    it.each([
      ['runs its hooks', gone.planHook, ['Runs 1 hook']],
      ['leaves what others made', gone.planOthers, ['Leaves 1 object of others']],
      ['has its name in the other store too', gone.planOtherStore, ['Leaves 3 objects of others', 'Same name in ConfigMaps too']],
    ])('says that an uninstall %s', async (_, plan, lines) => {
      await open(fresh({ ...plan, ...here }));
      for (const line of lines) expect(text()).toContain(line);
      expect(isOff('Uninstall')).toBe(false);
    });

    it('leads to the review instead of a start where a plan says more than fits, or what it has no words for', async () => {
      const many = Array.from({ length: 9 }, (_, i) => `/PersistentVolumeClaim//data-${i}`), check = (id: string, more = {}) => ({ ...answers.check(id, 'fail', { blocks: false, title: 'Something new' }), ...more });
      const plans = [
        { ...gone.planOtherStore, hooks: gone.planHook.hooks },
        { ...gone.plan, checks: [...gone.plan.checks, check('brandNew')] },
        { ...gone.plan, warnings: [{ id: 'brandNew', title: 'Something new', text: 'Something new.', objects: [] }] },
        { ...gone.planClaimsGo, checks: gone.planClaimsGo.checks.map(item => item.id === 'deletesData' ? { ...item, objects: many } : item) },
      ];
      for (const plan of plans) {
        const { opened } = await open(fresh({ ...plan, ...here }));
        expect(buttons('Uninstall')).toHaveLength(0);
        expect(ticks()).toEqual([]);
        await press('Review…');
        expect(opened).toEqual([{ page: 'helm-uninstall', params: gone.plan.release }]);
        cleanup();
      }
      expect(start).not.toHaveBeenCalled();
    });

    it('says what a plan that was made again changed, drops the ticks and takes no press that began before', async () => {
      const yes = { ...gone.planClaimsGo, ...here, ready: true, options: { ...gone.planClaimsGo.options, deletesData: true, accept: [YES] }, checks: gone.planClaimsGo.checks.map(item => item.id === 'deletesData' ? { ...item, state: 'pass', blocks: false } : item), execute: gone.plan.execute };
      const more = { ...gone.planClaimsGo, ...here, digest: 'more', basis: 'more', expires: '2027-12-24T00:00:00Z', objects: [...gone.planClaimsGo.objects, ...['x', 'y'].map(name => ({ ...gone.plan.objects[0]!, id: `/ConfigMap//${name}`, name }))] };
      await open(fresh({ ...gone.planClaimsGo, ...here }), [fresh(yes), fresh(more)]);
      await tick('Delete the data of');
      expect(text()).not.toContain('Plan changed');
      expect(isOff('Uninstall')).toBe(false);
      await act(async () => { vi.setSystemTime(Date.parse(here.expires) + 1000); await vi.advanceTimersByTimeAsync(31_000); });
      await settle();
      expect(text()).toContain('Deletes 6 objects');
      expect(text()).toContain('Plan changed: ConfigMap x and 1 more');
      expect([tickOf('Delete the data of')?.checked, isOff('Uninstall')]).toEqual([false, true]);
      expect(start).not.toHaveBeenCalled();
    });

    it('names what a plan that was made again deletes besides, and starts it only after a look', async () => {
      const more = (count: number) => fresh({ ...gone.plan, digest: 'more', basis: 'more', expires: '2027-12-24T00:00:00Z', objects: [...gone.plan.objects, ...Array.from({ length: count }, (_, i) => ({ ...gone.plan.objects[0]!, id: `/ConfigMap//x${i}`, name: `x${i}` }))] });
      const expire = () => act(async () => { vi.setSystemTime(Date.parse(gone.plan.expires) + 1000); await vi.advanceTimersByTimeAsync(31_000); });
      await open(fresh(gone.plan), [more(2)]);
      await expire();
      expect(rowsIn('New in this plan')).toHaveLength(2);
      question();
      await press('Uninstall');
      expect(start).not.toHaveBeenCalled();
      await press('Look at the change');
      await press('Uninstall');
      expect(start).toHaveBeenCalledTimes(1);
      cleanup();
      // More than one question can hold is for the review.
      await open(fresh(gone.plan), [more(9)]);
      await expire();
      expect([buttons('Uninstall').length, buttons('Review…').length]).toEqual([0, 1]);
    });

    it('says that the host was told no, and when to ask again', async () => {
      await open(fresh(gone.plan));
      const answer = question();
      await press('Uninstall');
      await answer({ status: 'denied' });
      expect(text()).toContain('Not approved');
      expect(text()).toContain('Ask again in 30 s');
      expect(isOff('Uninstall')).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(text()).not.toContain('Not approved');
      expect(isOff('Uninstall')).toBe(false);
    });

    it('is started by no Enter in a tick, only by its button', async () => {
      const yes = fresh({ ...gone.planClaimsGo, ...here, ready: true, options: { ...gone.planClaimsGo.options, deletesData: true, accept: [YES] }, checks: gone.planClaimsGo.checks.map(item => item.id === 'deletesData' ? { ...item, state: 'pass', blocks: false } : item), execute: gone.plan.execute });
      await open(fresh({ ...gone.planClaimsGo, ...here }), [yes]);
      await tick('Delete the data of');
      expect(isOff('Uninstall')).toBe(false);
      expect(await enterEverywhere(document.querySelector('dialog')!)).toBe(1);
      expect(start).not.toHaveBeenCalled();
    });

    it('goes away without a word, and leads to everything that the plan says', async () => {
      const { opened } = await open(fresh(gone.plan));
      await press('Details');
      expect(opened).toEqual([{ page: 'helm-uninstall', params: gone.plan.release }]);
      expect(document.querySelector('dialog')).toBeNull();
      cleanup();
      await open(fresh(gone.plan));
      await press('Cancel');
      expect(document.querySelector('dialog')).toBeNull();
      expect(start).not.toHaveBeenCalled();
    });
  });

  it('takes another time limit for the start, and makes no other plan for it', async () => {
    await takesAnotherLimit(await review(gone.plan, { minutes: '7' }), 'Uninstall');
  });

  it('asks for a plan that starts nothing, marks everything as deleted, and starts exactly what the plan says', async () => {
    const { opened } = await review(gone.plan);
    expect(inputs()).toEqual([{ keepHistory: false, skipHooks: false, storage: 'secret' }]);
    expect(marks('Deleted: ')).toEqual(['3']);
    expect(document.querySelectorAll('tbody [aria-label="Deleted"]')).toHaveLength(3);
    expect(said()).toContain('Deletes 2 revisions');
    expect(said()).not.toContain('Wait for');
    expect(said()).not.toContain('On failure');
    question();
    await press('Uninstall');
    const { request } = start.mock.calls[0]![0];
    expect(request.action).toBe('helm.release.uninstall');
    expect(valueToJSON(request.input!)).toMatchObject({ release: `${gone.plan.release.namespace}/web`, history: 'Deletes 2 revisions' });
    const { plan } = valueToJSON(request.input!) as { readonly plan: string };
    await tell(RUN, { ...gone.uninstalled, metadata: gone.plan.release, plan } as Real);
    expect(opened).toEqual([{ page: 'helm-run', params: { ...gone.plan.release, plan } }]);
  });

  it('keeps the history and skips the hooks when a person says so', async () => {
    const { params } = await review(gone.planHook, {}, ...[false, true].map(keepHistory => ({ ...gone.planHook, hooks: [], options: { ...gone.planHook.options, keepHistory, skipHooks: true } })));
    expect(rowsIn('Hooks')).toEqual([expect.stringContaining('Job web-hookBefore')]);
    await flip('Run hooks');
    await flip('Keep history');
    expect(params()).toMatchObject({ hooks: 'skip', history: 'keep' });
    expect(inputs().at(-1)).toMatchObject({ keepHistory: true, skipHooks: true });
    expect(said()).toContain('Keeps 1 revision');
  });

  it('calls it no news that a person had the hooks left out, and calls it news when they come back by themselves', async () => {
    const skips = { hooks: [], options: { ...gone.planHook.options, skipHooks: true } };
    await review(gone.planHook, {}, { ...gone.planHook, ...skips, basis: 'without' }, { ...gone.planHook, options: skips.options, basis: 'again' });
    await flip('Run hooks');
    expect([inputs().length, rowsIn('Hooks'), isOff('Uninstall'), said().includes('Plan changed')]).toEqual([2, [], false, false]);
    await later(16 * 60_000);
    expect([inputs().length, isOff('Uninstall'), said().includes('Plan changed: hooks')]).toEqual([3, true, true]);
  });

  it('lists apart what stays and what belongs to something else, neither of them as deleted', async () => {
    const [object] = gone.plan.objects, keep = { ...object!, id: '/PersistentVolumeClaim//data', kind: 'PersistentVolumeClaim', name: 'data', action: 'keep', after: 'manifest', reason: 'The chart keeps it.' };
    await review({ ...gone.planOthers, objects: [...gone.planOthers.objects, keep], warnings: [...gone.planOthers.warnings, ...gone.planClaimsStay.warnings.map(warning => ({ ...warning, objects: warning.objects.map(id => id.replace(gone.planClaimsStay.release.namespace, gone.planOthers.release.namespace)) }))] } as unknown as typeof gone.plan);
    expect(rowsIn('Kept')).toEqual(['PersistentVolumeClaim data', 'PersistentVolumeClaim data-db-0', 'PersistentVolumeClaim data-db-1']);
    expect(rowsIn('Not ours')).toEqual(['ConfigMap web-config']);
    expect(marks('Deleted: ')).toEqual([undefined]);
    expect(said()).toContain(`Deletes ${gone.planOthers.revisions} revision`);
    expect([...document.querySelectorAll('tbody tr')].map(row => row.textContent)).toEqual(['ConfigMapweb-old', 'Deploymentweb']);
    expect(isOff('Uninstall')).toBe(false);
  });

  it('asks for a yes of its own before data goes, and for that plan alone', async () => {
    const yes = { ...gone.planClaimsGo, ready: true, options: { ...gone.planClaimsGo.options, deletesData: true, accept: [YES] }, checks: gone.planClaimsGo.checks.map(item => item.id === 'deletesData' ? { ...item, state: 'pass', blocks: false } : item), execute: gone.plan.execute };
    await review(gone.planClaimsGo as unknown as typeof gone.plan, {}, yes);
    expect(said()).toContain('Delete the data ofStatefulSet dbPersistentVolumeClaim data-db-0PersistentVolumeClaim data-db-1');
    expect(isOff('Uninstall')).toBe(true);
    await tick('Delete the data of');
    expect(inputs().at(-1)).toMatchObject({ accept: [YES] });
    expect(isOff('Uninstall')).toBe(false);
  });

  it('asks for a yes that names its risk, sends it for that plan alone, and takes it back', async () => {
    await review(gone.planHookName as unknown as typeof gone.plan, {}, gone.planHookNameAccepted, gone.planHookName);
    expect(said()).toContain('Let hooks delete and replaceConfigMap shared');
    expect(document.querySelector('header')?.textContent).toContain('Needs your yes');
    for (const word of ['Blocked', 'Accept the risk first']) expect(said()).not.toContain(word);
    expect(rowsIn('Checks to look at').filter(text => text.includes('Hook objects'))).toEqual([]);
    await tick('Let hooks');
    expect(inputs().at(-1)).toMatchObject({ accept: ['hookObjects'] });
    expect(tickOf('Let hooks')?.checked).toBe(true);
    expect(rowsIn('Checks to look at').filter(text => text.includes('Hook objects'))).toEqual([]);
    question();
    expect(isOff('Uninstall')).toBe(false);
    await press('Uninstall');
    const { accepted } = valueToJSON(start.mock.calls[0]![0].request.input!) as { readonly accepted?: string };
    expect(accepted).toBe(gone.planHookNameAccepted.execute?.input.accepted);
    cleanup();
    await review(gone.planHookName as unknown as typeof gone.plan, {}, gone.planHookNameAccepted, gone.planHookName);
    await tick('Let hooks');
    await tick('Let hooks');
    expect(inputs().at(-1)).not.toHaveProperty('accept');
    expect(isOff('Uninstall')).toBe(true);
  });

  it('keeps one yes when another one is given or taken back', async () => {
    const loss = answers.check('deletesData', 'fail', { accept: YES, objects: ['/PersistentVolumeClaim//data'] }), managed = answers.check('manager', 'fail', { accept: 'manager@1', title: 'Field owner' });
    const plan = (...accept: readonly string[]) => ({ ...gone.plan, ready: accept.length > 1, options: { ...gone.plan.options, accept, deletesData: accept.includes(YES) }, checks: [{ ...loss, blocks: !accept.includes(YES) }, { ...managed, blocks: !accept.includes('manager@1') }] });
    await review(plan() as unknown as typeof gone.plan, {}, plan('manager@1'), plan('manager@1', YES), plan(YES));
    await tick('Flux or Argo CD');
    await tick('Delete the data of');
    expect(inputs().at(-1)).toMatchObject({ accept: ['manager@1', YES] });
    await tick('Flux or Argo CD');
    expect(inputs().at(-1)).toMatchObject({ accept: [YES] });
  });

  it.each([['dryRun', 'Dry run', 'cannot be tried here. Set a fixed name in the values, or use the helm command.'], ['deletesData', 'Data', 'no yes to data loss can hold. Set a fixed name in the values, or keep the release after a failure.']])('offers no tick for an object that is named anew each time, and says why and what to do: %s', async (id, title, rest) => {
    const text = `Job/migrate-x7f2 gets a new name each time and ${rest}`, [why, way] = text.replace('Job/', 'Job ').split(/\.(?: |$)/);
    const about = { ...upgrades.check(id, 'unknown', { blocks: true, title, text, objects: ['batch/Job//migrate-x7f2'], anew: ['batch/Job//migrate-x7f2'] }) };
    // Another check that a tick could solve does not hide it.
    fake.rows[DETAIL] = [record('helm:releases', answers.detailOf(answers.release, [7, 'failed'], [6, 'deployed']))];
    answerPlans(fresh({ ...upgrades.plan({ chart: { ...upgrades.chart(), source: 'release' } }), ready: false, execute: undefined, checks: [upgrades.check('unmarked', 'fail', { blocks: true, accept: 'unmarked@1', objects: ['/ConfigMap//a'] }), about] }));
    await show('helm-upgrade');
    await press('Values');
    await press('Review');
    expect(document.querySelector('header')?.textContent).toContain('Blocked');
    expect(tickOf('without a dry run')).toBeUndefined();
    expect(tickOf('Delete')).toBeUndefined();
    expect(said()).toContain(why);
    expect(said()).toContain(way);
    expect(isOff('Upgrade')).toBe(true);
    const before = buttons('Check again').length;
    await press('Open values');
    expect([before, document.querySelector('textarea[aria-label="Your values"]') !== null]).toEqual([0, true]);
  });

  it('has words for every yes that a plan can ask for', async () => {
    const ids = ['hookObjects', 'otherStore', 'manager', 'unmarked', 'dryRun', 'hooks', 'crds'];
    await review({ ...gone.plan, ready: false, checks: ids.map(id => answers.check(id, 'fail', { blocks: true, accept: `${id}@1`, title: `Title of ${id}` })) } as unknown as typeof gone.plan);
    expect(ticks()).toHaveLength(ids.length);
    // None of them names an object, so each says what it is about.
    expect(said()).toContain('The check otherStore says fail');
    for (const id of ids) expect(tickOf(`Title of ${id}`)).toBeUndefined();
  });

  it('offers no yes where the check has none, and only tells of another store that does not block', async () => {
    await review({ ...gone.planHookName, checks: gone.planHookName.checks.map(({ accept: _, ...item }: { readonly accept?: string }) => item) } as unknown as typeof gone.plan);
    expect(ticks()).toEqual([]);
    expect(said()).toContain('Resolve the block first');
    cleanup();
    await review(gone.planOtherStore as unknown as typeof gone.plan);
    expect(rowsIn('Checks to look at')).toEqual([expect.stringContaining('Other release store')]);
    expect(rowsIn('Not ours')).toHaveLength(3);
    expect(isOff('Uninstall')).toBe(false);
  });

  it('says until when a release that was written lately has to wait, and offers no recovery of what may still run', async () => {
    await review(gone.planHalf as unknown as typeof gone.plan);
    expect(said()).toMatch(/Recent writes · until \d\d:\d\d/);
    expect(isOff('Uninstall')).toBe(true);
    expect(buttons('Check again')).toHaveLength(1);
    expect(buttons('Review recovery…')).toHaveLength(0);
  });

  it('deletes only the history of a release that is uninstalled, and has nothing else to choose', async () => {
    await review(gone.planHistoryOnly as unknown as typeof gone.plan, { history: 'keep' });
    // The history is all there is, so it cannot stay.
    expect(inputs()).toEqual([{ keepHistory: false, skipHooks: false, storage: 'secret' }]);
    expect([...document.querySelectorAll('h2')].map(item => item.textContent)).toEqual(['History', 'Checks']);
    expect(said()).not.toContain('No object changes');
    expect(isOff('Delete history')).toBe(false);
  });

  it('ends without a release, and nobody calls that an error', async () => {
    const { opened } = await follow(gone.uninstalled);
    expect(document.querySelector('header')?.textContent).toContain('Uninstalled');
    for (const fact of ['Uninstalled web', '3/3']) expect(status()).toContain(fact);
    expect(status()).not.toContain('not stored');
    expect(buttons('Open release')).toHaveLength(0);
    expect(said()).toContain('Removal');
    expect(said()).not.toContain('Readiness');
    cleanup();
    for (const page of ['helm-release', 'helm-uninstall', 'helm-rollback'] as const) {
      const at = await show(page, { ...gone.uninstalled.metadata, to: 'r1' });
      expect(said()).toContain('web uninstalled');
      expect(said()).not.toContain('not found');
      await press('Open run');
      expect(at.opened.at(-1)?.page).toBe('helm-run');
      cleanup();
    }
    expect(opened).toEqual([]);
  });

  it('does not call a release uninstalled that something else took away', async () => {
    fake.rows[DETAIL] = [];
    fake.rows[RUN] = [record('helm:runs', gone.taken)];
    await show('helm-release', gone.taken.metadata);
    expect(said()).toContain('Release web not found');
  });

  it('lists after success what was left on purpose, with the way to it', async () => {
    const steps = gone.uninstalled.steps.map(step => step.id.startsWith('apply:apps') ? { ...step, planned: 'notOurs', result: 'notOurs' } : step);
    const { opened } = await follow({ ...gone.uninstalled, steps } as Real);
    expect(rowsIn('Left in cluster')).toEqual(['Deployment webNot ours']);
    fireEvent.click(document.querySelector('ul[aria-label="Left in cluster"] button')!);
    expect(opened.at(-1)).toEqual({ page: 'deployment', params: { name: 'web' } });
  });

  it.each([['hookBefore', 'Hook web-hook failed', 3, 'failed'], ['hookHangs', 'did not end within 1 minute', 3, 'failed'], ['hookAfter', 'Hook web-hook failed', 0, 'failed'], ['taken', 'belongs to release', 3, 'deployed']] as const)('names what is left when it did not succeed, and plans again: %s', async (name, why, left, stored) => {
    const run = gone[name], { opened } = await follow(run, [1, stored]);
    expect(status()).toContain(why);
    expect(status()).toContain(`r1 ${stored}`);
    expect(document.querySelector('header')?.textContent).not.toContain('Uninstalled');
    expect(rowsIn('Left in cluster')).toHaveLength(left);
    if (left) expect(said()).toContain('Not deleted');
    answerPlans(gone.plan);
    await press('Plan again…');
    expect([dialogTitle(), opened]).toEqual(['Uninstall web', []]);
  });

  it('is the next action after an install that failed and left something', async () => {
    const { opened } = await follow(installed.hookFailedAfter, [1, 'failed']);
    expect(rowsIn('Left in cluster').length).toBeGreaterThan(0);
    answerPlans(gone.plan);
    await press('Uninstall…');
    expect([dialogTitle(), opened]).toEqual(['Uninstall web', []]);
  });

  it('counts while it works only what it deletes', async () => {
    const run = { ...gone.uninstalled, state: 'running', ended: '', outcome: null, stop: { possible: true, requested: '', reason: '' } };
    await follow(run as unknown as Real, [2, 'uninstalling']);
    expect(status()).toContain('Uninstalling');
    expect(buttons('Stop uninstall…')).toHaveLength(1);
  });

  it('understands what a real cluster answered, and nothing that is about something else', () => {
    for (const plan of [gone.plan, gone.planHook, gone.planHistoryKept, gone.planHistoryOnly, gone.planOthers, gone.planClaimsGo, gone.planClaimsStay, gone.planHalf, gone.planHookName, gone.planHookNameAccepted, gone.planOtherStore]) {
      const read = uninstallPlanOf(jsonToValue(plan), plan.release);
      expect(read?.plan).toMatchObject({ ready: plan.ready, revisions: plan.revisions, historyOnly: plan.historyOnly });
      expect(read?.plan.objects.map(({ action }) => action)).toEqual(plan.objects.map(({ action }) => action));
      expect(uninstallPlanOf(jsonToValue(plan), { ...plan.release, name: 'other' })).toBeUndefined();
      expect(uninstallPlanOf(jsonToValue({ ...plan, revisions: null }), plan.release)).toBeUndefined();
    }
    for (const run of [gone.uninstalled, gone.hookBefore, gone.hookHangs, gone.hookAfter, gone.taken]) expect(runOf(run, run.metadata)).toMatchObject({ operation: 'uninstall', from: undefined, to: undefined });
  });
});

describe('the rights that a change opens', () => {
  const [changed, created] = [answers.plan().objects.find(({ action }) => action === 'change')!, answers.plan().objects.find(({ action }) => action === 'create')!];
  const review = async (reach: object, more: object = {}) => { answerPlans(fresh(answers.plan({ reach: { cluster: [], rights: [], unknown: [], otherNamespaces: [], ...reach }, ...more }))); return show('helm-rollback', { to: 'r3' }); };
  const right = (id: string, ...grants: readonly string[]) => ({ id, name: id, clusterWide: false, grants, to: [] });
  const rows = () => [...document.querySelectorAll('tbody tr')].map(row => row.children[0]!.textContent);

  it('says of an object that is there what it gets besides, and of a new one what it has', async () => {
    await review({ rights: [right(changed.id, 'secrets'), right(created.id, 'privileged')] });
    expect(rows()).toContain('+ Reads secrets');
    expect(rows()).toContain('Privileged');
    expect(rows()[rows().indexOf('+ Reads secrets') - 1]).toBe('Deploymentcheckout');
    expect([...document.querySelectorAll('th')].map(item => item.textContent)).not.toContain('Reach');
  });

  it('shows an object that does not change itself when its rights grow', async () => {
    const same = { ...created, id: 'rbac.authorization.k8s.io/RoleBinding//view', apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', name: 'view', action: 'same' };
    await review({ rights: [right(same.id, 'impersonate')] }, { objects: [created, same] });
    expect(rows().slice(0, 2)).toEqual(['RoleBindingview', '+ Acts as others']);
  });

  it.each([['role', 'Its role could not be read'], ['account', 'The bindings of its account could not be read'], ['operator', 'Its operator decides what it makes'], ['later', 'Its rights were not judged']])('says Unknown where nobody could judge, and why: %s', async (why, reason) => {
    await review({ unknown: [{ id: created.id, name: 'x', why }] });
    expect(rows()).toContain(`${reason}Unknown`);
    expect(said()).toContain('1 Unknown rights');
  });

  it('never drops a right that it has no word for, nor an object outside the namespace', async () => {
    await review({ rights: [right(created.id, 'fromALaterPlugin')], otherNamespaces: [created.id] });
    expect(rows()).toContain('Other namespaceOther rights');
    expect(buttons('1 Other rights')).toHaveLength(1);
  });

  it('keeps the heaviest risks in sight and the others in a menu', async () => {
    await review({ rights: [right(created.id, 'otherSecret', 'workloads', 'everything', 'secrets')] });
    expect(buttons('1 All rights')).toHaveLength(1);
    expect(buttons('1 Runs Pods')).toHaveLength(0);
    await press('2 more');
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(({ textContent }) => textContent === '1 Runs Pods')!;
    fireEvent.click(item);
    await settle();
    expect(buttons('1 Runs Pods')[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(rows()[0]).toBe('ConfigMapcheckout-old');
  });
});
it('reads a plan only when it can be given back, value for value', () => {
  const answer: Value = jsonToValue(JSON.parse(JSON.stringify(answers.plan())));
  const read = rollbackPlanOf(answer, answers.release, 3);
  expect(read?.execute?.input).toBe(answer.kind === 'map' && answer.value.execute?.kind === 'map' ? answer.value.execute.value.input : undefined);
  expect(rollbackPlanOf(answer, answers.release, 4)).toBeUndefined();
  expect(recoveryPlanOf(answer, answers.release)).toBeUndefined();
});

it('says which connection is gone on the list of releases, and reads none', async () => {
  fake.gone = 'work is not in the kubeconfig any more. Choose another connection.';
  await show('helm-releases');
  expect(said()).toContain(fake.gone);
  expect(said()).not.toContain('Connection not found');
  fake.gone = undefined;
});

it('keeps no subject for a change once the page has no connection to read', async () => {
  const context = { plugin: 'kubernetes', route: { page: 'helm-release', params: answers.release } } as unknown as CustomPageContextV1;
  const { result, rerender } = renderHook(() => useRelease(context, { objectGlyph: () => ({ fallback: 'box' }), objectLogo: () => undefined }));
  await settle();
  expect(result.current.subject?.route.connection).toBe('work');
  fake.gone = 'Choose a connection.';
  rerender();
  await settle();
  expect(result.current.subject).toBeUndefined();
  fake.gone = undefined;
});
