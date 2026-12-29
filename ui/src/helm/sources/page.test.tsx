import { LinkProvider, MenuHost } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, runAction, valueToJSON, type ActionOutcome } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { helmPages } from '../contribution';
import { comparedSources } from './facts';

// The page on a double of the host. What the host was asked is kept, by the lane that it went through.

const fake = { rows: [] as unknown[], unread: false };
vi.mock('@omniviewdev/runtime/ui/v2', async original => ({ ...await original<typeof import('@omniviewdev/runtime/ui/v2')>(), callAction: vi.fn(), runAction: vi.fn() }));

const call = vi.mocked(callAction), start = vi.mocked(runAction);
const USER = 'reader-7731', SECRET = 's3cr3t-7731';
const facts = (name: string, more: object = {}) => ({
  id: `repo:${name}`, name, kind: 'repository', address: `https://${name}.example.com`, host: `${name}.example.com`, keptIn: 'helm', state: 'ok', cause: '', checkedAt: '2026-12-24T19:00:00Z', fetchedAt: '2026-12-24T19:00:00Z', charts: 12,
  login: { state: 'none', plain: false, place: '', helper: '', store: 'Plain text in repositories.yaml', storePlain: true, shared: 0 }, tls: { insecure: false, plainHttp: false, ca: false, clientCertificate: false, allHosts: false }, imitates: '', revision: 'r1', ...more,
});
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });
const { Body } = helmPages(() => ({ objectTarget: () => undefined, objectGlyph: () => ({ fallback: 'box' as const }), objectLogo: () => undefined }), () => null, () => null)['helm-sources'];
async function show(params: Record<string, string> = {}) {
  let now = params;
  const view = () => <LinkProvider handler={{ hrefOf: () => '#', onOpen: () => undefined }}><MenuHost><Body context={{ plugin: 'kubernetes', route: { page: 'helm-sources', params: now }, openPage: () => undefined, setParams: (next: typeof now) => { now = next; drawn.rerender(view()); } } as unknown as CustomPageContextV1} /></MenuHost></LinkProvider>;
  const drawn = render(view());
  await settle();
  return { params: () => now };
}
const nameOf = (item: Element) => item.getAttribute('aria-label') ?? [...item.childNodes].filter(node => !(node instanceof HTMLElement && node.hidden)).map(node => node.textContent).join('');
const button = (name: string) => { const found = [...document.querySelectorAll('button')].filter(item => nameOf(item) === name).at(-1); if (!found) throw new Error(`There is no button ${name}`); return found; };
const press = async (name: string) => { fireEvent.click(button(name)); await settle(); };
const field = (label: string) => { const found = [...document.querySelectorAll('label')].find(item => item.textContent.startsWith(label)); const input = found && document.getElementById(found.htmlFor); if (!input) throw new Error(`There is no field ${label}`); return input as HTMLInputElement; };
const type = async (label: string, value: string) => { fireEvent.change(field(label), { target: { value } }); await settle(); };
const said = () => document.body.textContent.replaceAll('\u00a0', ' ');
const sent = (lane: typeof call | typeof start) => lane.mock.calls.flatMap(([{ request }]) => request.action === 'helm.source.list' ? [] : [{ action: request.action, input: valueToJSON(request.input) as Record<string, unknown> }]);
/** No question names a cluster: each one goes to the plugin itself. */
const isOfPlugin = () => { for (const [{ request }] of [...call.mock.calls, ...start.mock.calls]) expect(request).toEqual({ route: { connection: '' }, action: request.action, input: request.input }); };
const answers: Record<string, unknown> = {};
const rowsShown = () => document.querySelectorAll('tbody tr').length;

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { get: () => 600 }, offsetWidth: { get: () => 1200 }, clientHeight: { get: () => 600 }, clientWidth: { get: () => 1200 } });
});
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-24T20:00:00Z') });
  call.mockReset(); start.mockReset();
  for (const name of Object.keys(answers)) delete answers[name];
  Object.assign(answers, { 'helm.source.progress': { running: false, total: 0, waiting: 0, sources: {} }, 'helm.source.suggestions': { suggestions: [{ name: 'jetstack', address: 'https://charts.jetstack.io', about: 'cert-manager' }] } });
  call.mockImplementation(async ({ request }) => {
    if (request.action === 'helm.source.list' && fake.unread) throw new Error('unread');
    return jsonToValue((request.action === 'helm.source.list' ? { sources: fake.rows } : answers[request.action]) as never);
  });
  Object.assign(fake, { unread: false, rows: [
    (facts('shop')), (facts('team', { state: 'failing', cause: 'certificate', tls: { insecure: true, plainHttp: false, ca: false, clientCertificate: false, allHosts: false } })),
    (facts('vault', { state: 'failing', cause: 'login' })), (facts('open', { login: { state: 'stored', plain: true, place: 'repositories', helper: '', store: 'Plain text in repositories.yaml', storePlain: true, shared: 0 } })),
  ] });
});

it('lists the sources that charts are compared with without Artifact Hub, which has no index', async () => {
  fake.rows = [facts('shop'), facts('team', { id: 'oci:team', kind: 'registry' }), facts('Artifact Hub', { id: 'hub', kind: 'hub' })];
  await show();
  expect(rowsShown()).toBe(3);
  cleanup();
  await show(comparedSources.params);
  expect(rowsShown()).toBe(2);
  expect(document.querySelector('tbody')?.textContent).not.toContain('Artifact Hub');
});
afterEach(() => { isOfPlugin(); cleanup(); vi.useRealTimers(); });

/** Neither lane that is recorded, nor the address of the page, nor the page itself has a part of a login. */
const quiet = (params: Record<string, string>) => {
  for (const text of [JSON.stringify(sent(start)), JSON.stringify(params), said(), JSON.stringify(call.mock.calls.filter(([{ request }]) => !['helm.source.probe', 'helm.source.login.check'].includes(request.action)))]) { expect(text).not.toContain(SECRET); expect(text).not.toContain(USER); }
};

it('says how each source stands, what warns, and asks no server for it', async () => {
  await show();
  for (const name of ['1 failing', '1 need a login']) expect(screen.getByRole('link', { name })).toBeTruthy();
  expect(said().match(/4 sources/g)).toHaveLength(1);
  for (const word of ['Up to date', 'Certificate not trusted', 'Login needed']) expect(said()).toContain(word);
  const marks = [...document.querySelectorAll('[role="img"]')].map(item => item.getAttribute('aria-label'));
  expect(marks).toContain('Certificate not verified');
  expect(marks).toContain('Stored in plain text');
  expect(sent(call).map(({ action }) => action)).toEqual(['helm.source.progress']);
  expect(start).not.toHaveBeenCalled();
});

it('sends a typed login once by the quiet lane, and has the word for it stored', async () => {
  const page = await show({ source: 'repo:vault' });
  answers['helm.source.login.check'] = { cause: '', address: 'https://vault.example.com', store: 'Plain text in repositories.yaml', check: 'WORD' };
  start.mockResolvedValue({ status: 'ok', value: jsonToValue({ cause: '' }) });
  await press('Log in…');
  expect(said()).toContain('Stored in plain text');
  await type('User name', USER);
  await type('Password or token', SECRET);
  await press('Log in');
  const checks = sent(call).filter(({ action }) => action === 'helm.source.login.check');
  expect(checks).toEqual([{ action: 'helm.source.login.check', input: { source: 'repo:vault', username: USER, password: SECRET } }]);
  expect(sent(start)).toEqual([{ action: 'helm.source.login', input: { address: 'https://vault.example.com', store: 'Plain text in repositories.yaml' } }]);
  expect(document.querySelector('dialog')).toBeNull();
  quiet(page.params());
});

it('says that a login was refused at its field, and that one was not stored when the person said no', async () => {
  await show({ source: 'repo:vault' });
  answers['helm.source.login.check'] = { cause: 'refused', address: 'https://vault.example.com', store: 'x' };
  await press('Log in…');
  await type('User name', USER);
  await type('Password or token', SECRET);
  await press('Log in');
  expect(said()).toContain('Login refused');
  expect(start).not.toHaveBeenCalled();
  answers['helm.source.login.check'] = { cause: '', address: 'https://vault.example.com', store: 'x', check: 'WORD' };
  start.mockResolvedValue({ status: 'denied' });
  await press('Log in');
  expect(said()).toContain('Login not stored');
  start.mockResolvedValue({ status: 'denied', code: 'PAUSED', retryAfterSeconds: 24 });
  await press('Log in');
  expect(said()).toContain('Paused for 24 s');
  expect(document.querySelector('dialog')).not.toBeNull();
  expect(sent(call).at(-1)).toEqual({ action: 'helm.source.login.forget', input: { check: 'WORD' } });
});

it('sends a typed login to no other address', async () => {
  await show();
  answers['helm.source.probe'] = { kind: 'repository', address: 'https://a.example.com', name: 'a', cause: 'login' };
  await press('Add source…');
  await type('Address', 'https://a.example.com');
  await press('Check');
  await type('User name', USER);
  await type('Password or token', SECRET);
  await type('Address', 'https://b.example.com');
  await press('Check');
  expect(sent(call).at(-1)).toEqual({ action: 'helm.source.probe', input: { address: 'https://b.example.com' } });
  expect(field('User name').value).toBe('');
  expect(field('Password or token').value).toBe('');
});

it('offers a login at once where a registry has public and private charts, and adds it without one too', async () => {
  await show();
  answers['helm.source.probe'] = { kind: 'registry', address: 'oci://ghcr.io/team', name: 'team', cause: '', unsure: true, store: 'Credential helper vault', storePlain: false };
  await press('Add source…');
  await type('Address', 'oci://ghcr.io/team');
  await press('Check');
  expect(said()).toContain('May need a login');
  expect(field('User name')).toBeTruthy();
  expect(button('Add source')).toBeTruthy();
  await type('User name', USER);
  await type('Password or token', SECRET);
  answers['helm.source.probe'] = { ...answers['helm.source.probe'] as object, unsure: false, check: 'WORD' };
  await press('Check');
  expect(sent(call).at(-1)).toEqual({ action: 'helm.source.probe', input: { address: 'oci://ghcr.io/team', username: USER, password: SECRET } });
  expect(said()).not.toContain('May need a login');
});

it('names the chart that an address is, and adds that address without its version', async () => {
  await show();
  answers['helm.source.probe'] = { kind: 'registry', address: 'oci://ghcr.io/team/charts/web', name: 'web', cause: '', charts: 1, chart: 'web', version: '1.0.0' };
  await press('Add source…');
  await type('Address', 'oci://ghcr.io/team/charts/web:1.0.0');
  await press('Check');
  expect(said()).toContain('1 chart: web');
  expect(said()).toContain('All versions');
  answers['helm.source.probe'] = { ...answers['helm.source.probe'] as object, charts: 2 };
  await type('Address', 'oci://ghcr.io/team/charts/web');
  await press('Check');
  expect(said()).toContain('2 charts');
  expect(said()).not.toContain('2 charts: web');
  start.mockResolvedValue({ status: 'ok', value: jsonToValue({ id: 'oci:ghcr.io/team/charts/web' }) });
  await press('Add source');
  expect(sent(start)).toEqual([{ action: 'helm.source.add', input: { address: 'oci://ghcr.io/team/charts/web', name: 'web' } }]);
});

it('sends the id of a source to a question only where another one has its name', async () => {
  fake.rows = [facts('shop'), { ...facts('shop'), id: 'oci:shop.example.com', kind: 'registry' }];
  await show({ source: 'repo:shop' });
  start.mockResolvedValue({ status: 'denied' });
  await press('More actions');
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Remove…'))!);
  expect(sent(start)).toEqual([{ action: 'helm.source.remove', input: { source: 'repo:shop', name: 'shop' } }]);
});

it('looks at an address before it adds it, and stores its login as a second step', async () => {
  const page = await show();
  answers['helm.source.probe'] = { kind: 'registry', address: 'oci://ghcr.io/team', id: 'oci:ghcr.io/team', name: 'team', cause: 'login', store: 'Credential helper vault', storePlain: false };
  await press('Add source…');
  expect(said()).toContain('jetstack');
  await type('Address', 'ghcr.io/team');
  expect(sent(call).some(({ action }) => action === 'helm.source.probe')).toBe(false);
  await press('Check');
  expect(said()).toContain('Login needed');
  expect(button('Add anyway')).toBeTruthy();
  answers['helm.source.probe'] = { ...answers['helm.source.probe'] as object, cause: '', charts: 3, check: 'WORD' };
  await type('User name', USER);
  await type('Password or token', SECRET);
  await press('Check');
  expect(said()).toContain('3 charts');
  start.mockImplementation(async ({ request }) => ({ status: 'ok', value: jsonToValue(request.action === 'helm.source.add' ? { id: 'oci:ghcr.io/team' } : { cause: '' }) }) satisfies ActionOutcome);
  await press('Add source');
  expect(sent(start)).toEqual([
    { action: 'helm.source.add', input: { address: 'oci://ghcr.io/team', name: 'team', untested: true } },
    { action: 'helm.source.login', input: { address: 'oci://ghcr.io/team', store: 'Credential helper vault' } },
  ]);
  expect(page.params()).toEqual({ source: 'oci:ghcr.io/team' });
  quiet(page.params());
});

it('forgets what was found once the address changes, and says at the field what is wrong', async () => {
  await show();
  answers['helm.source.probe'] = { kind: 'repository', address: 'https://a.example.com', name: 'a', cause: '', charts: 2 };
  await press('Add source…');
  await type('Address', 'https://a.example.com');
  await press('Check');
  start.mockResolvedValue({ status: 'error', code: 'INVALID_INPUT', message: 'x', fields: { '/name': 'Another source has this name.' } });
  await press('Add source');
  expect(said()).toContain('Another source has this name');
  await type('Address', 'https://b.example.com');
  expect(said()).not.toContain('2 charts');
  expect(() => button('Add source')).toThrow();
});

it('shows a result only for exactly what was checked, says what it asks, and stops', async () => {
  await show();
  const waiting: { readonly input: Record<string, unknown>; readonly signal: AbortSignal | undefined; readonly end: (body: object) => void }[] = [], former = call.getMockImplementation()!;
  call.mockImplementation(async options => options.request.action !== 'helm.source.probe' ? former(options)
    : new Promise(resolve => { waiting.push({ input: valueToJSON(options.request.input!) as Record<string, unknown>, signal: options.signal, end: body => { resolve(jsonToValue(body as never)); } }); }));
  const found = (name: string, charts: number) => ({ kind: 'repository', address: `https://${name}.example.com`, name, cause: '', charts }), end = async (at: number, body: object) => { await act(async () => { waiting[at].end(body); }); await settle(); };
  await press('Add source…');
  await type('Address', 'https://slow.example.com');
  await press('Check');
  expect(said()).toContain('Asking slow.example.com');
  await type('Address', 'https://next.example.com');
  expect(waiting[0].signal?.aborted).toBe(true);
  await end(0, found('slow', 4));
  expect(said()).not.toContain('4 charts');
  expect(() => button('Add source')).toThrow();
  // The next one can be checked at once, and its answer counts.
  await press('Check');
  await end(1, found('next', 7));
  expect(said()).toContain('7 charts');
  // Another option, or another login, is another question.
  await press('Connection');
  fireEvent.click(document.querySelector('[role="checkbox"], input[type="checkbox"]')!);
  await settle();
  expect(said()).not.toContain('7 charts');
  await press('Check');
  await end(2, { ...found('next', 0), cause: 'login' });
  await type('User name', USER);
  expect(document.querySelector('dialog')?.textContent).not.toContain('Login needed');
  await type('Password or token', SECRET);
  await press('Check');
  await type('Password or token', 'other');
  await end(3, { ...found('next', 9), check: 'WORD' });
  expect(said()).not.toContain('9 charts');
  await press('Check');
  await press('Stop');
  expect(waiting[4].signal?.aborted).toBe(true);
  expect(said()).not.toContain('Asking');
});

it('stores no login that was changed while the server was asked', async () => {
  await show({ source: 'repo:vault' });
  const { promise, resolve } = Promise.withResolvers<never>();
  call.mockImplementation(async ({ request }) => request.action === 'helm.source.login.check' ? promise : jsonToValue(answers[request.action] as never));
  await press('Log in…');
  await type('User name', USER);
  await type('Password or token', SECRET);
  await press('Log in');
  await type('Password or token', 'other');
  await act(async () => { resolve(jsonToValue({ cause: '', address: 'https://vault.example.com', store: 'x', check: 'WORD' }) as never); });
  await settle();
  expect(start).not.toHaveBeenCalled();
  expect(document.querySelector('dialog')).not.toBeNull();
});

it('names the other server that wants the login', async () => {
  await show({ source: 'repo:vault' });
  answers['helm.source.login.check'] = { cause: 'elsewhere', at: 'https://files.example.com/x', address: 'https://vault.example.com', store: 'x' };
  await press('Log in…');
  await type('User name', USER);
  await type('Password or token', SECRET);
  await press('Log in');
  expect(said()).toContain('Login needed at https://files.example.com/x');
  expect(said()).not.toContain('Login refused');
});

it('shows how far each source of a refresh is, and stops it', async () => {
  await show();
  answers['helm.source.progress'] = { running: true, total: 4, waiting: 1, sources: { 'repo:shop': 'ok', 'repo:team': 'timeout', 'repo:vault': 'running' } };
  let signal: AbortSignal | undefined;
  const { promise, resolve } = Promise.withResolvers<ActionOutcome>();
  start.mockImplementation(async options => { signal = options.signal; return promise; });
  await press('Refresh all');
  expect(sent(start)).toEqual([{ action: 'helm.source.refresh', input: {} }]);
  expect(said()).toContain('2 of 4 · 1 failed');
  expect(said()).toContain('Timed out');
  expect(said()).toContain('Refreshing');
  await press('Stop');
  expect(signal?.aborted).toBe(true);
  answers['helm.source.progress'] = { running: false, total: 4, waiting: 0, sources: {} };
  await act(async () => { resolve({ status: 'cancelled' }); });
  await settle();
  expect(said()).not.toContain('2 of 4');
});

it('says that a login stays when its source is removed', async () => {
  await show({ source: 'repo:shop' });
  start.mockResolvedValue({ status: 'ok', value: jsonToValue({ loginKept: true }) });
  await press('More actions');
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent).filter(item => /Refresh|Show charts|Copy address|Log in/.test(item))).toEqual([]);
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Remove…'))!);
  await settle();
  expect(said()).toContain('Login kept');
});

it('names the address that got no login, and has the host ask before it does', async () => {
  const held = facts('files');
  fake.rows = [{ ...held, login: { ...held.login, state: 'stored', docker: true, heldBack: 'https://files.example.com/other', allowed: [] } }];
  await show({ source: 'repo:files' });
  expect(said()).toContain('Login not sent: other address');
  expect(said()).toContain('https://files.example.com/other');
  expect(said()).toContain('Docker');
  start.mockResolvedValue({ status: 'ok', value: jsonToValue({}) });
  await press('Send login…');
  expect(sent(start)).toEqual([{ action: 'helm.source.login.allow', input: { name: 'files', address: 'https://files.example.com/other' } }]);
});

it('shows the person an address that only can have a token, and copies and records the masked one', async () => {
  const copied = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: copied } });
  fake.rows = [(facts('files', { address: 'https://a.example.com/***/charts', masked: true }))];
  answers['helm.source.addresses'] = { addresses: { 'repo:files': 'https://a.example.com/xk7q9zt/charts' } };
  answers['helm.source.address'] = { address: 'https://a.example.com/***/other', place: 'WORD' };
  await show({ source: 'repo:files' });
  expect(said()).toContain('https://a.example.com/xk7q9zt/charts');
  await press('Copy address');
  expect(copied).toHaveBeenCalledWith('https://a.example.com/***/charts');
  await press('More actions');
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Edit…'))!);
  await settle();
  expect(field('Address').value).toBe('https://a.example.com/xk7q9zt/charts');
  await type('Address', 'https://a.example.com/xk7q9zt/other');
  start.mockResolvedValue({ status: 'ok', value: jsonToValue({ id: 'repo:files' }) });
  await press('Save');
  expect(sent(start)[0]).toEqual({ action: 'helm.source.edit', input: { source: 'repo:files', revision: 'r1', address: 'https://a.example.com/***/other', place: 'WORD' } });
  expect(JSON.stringify(sent(start))).not.toContain('xk7q9zt');
});

it('has the host ask before it removes a source, and stays when the person said no', async () => {
  const page = await show({ source: 'repo:shop' });
  start.mockResolvedValue({ status: 'denied' });
  await press('More actions');
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Remove…'))!);
  await settle();
  expect(sent(start)).toEqual([{ action: 'helm.source.remove', input: { name: 'shop' } }]);
  expect(page.params()).toEqual({ source: 'repo:shop' });
  expect(said()).not.toContain('Paused');
  // The host asks nobody about the same for a while: the press must not look dead.
  start.mockResolvedValue({ status: 'denied', code: 'PAUSED', retryAfterSeconds: 24 });
  await press('More actions');
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Remove…'))!);
  await settle();
  expect(said()).toContain('Paused for 24 s');
});

it('has an empty state with the way on, and says when the files cannot be read', async () => {
  fake.rows = [];
  await show();
  expect(said()).toContain('No sources');
  expect([...document.querySelectorAll('button')].map(item => item.textContent).filter(text => /Add source|Refresh all/.test(text))).toEqual(['Add source…']);
  cleanup();
  fake.unread = true;
  await show();
  expect(said()).toContain('Helm configuration not read');
});

it('sends nothing for Enter in a field: only the button of a form does', async () => {
  const enter = async (label: string) => { field(label).focus(); fireEvent.keyDown(field(label), { key: 'Enter' }); await settle(); expect(field(label).closest('form')).toBeNull(); };
  await show({ source: 'repo:vault' });
  await press('More actions');
  fireEvent.click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('Edit…'))!); await settle();
  await type('Name', 'other');
  await type('Address', 'https://other.example.com');
  for (const label of ['Name', 'Address']) await enter(label);
  expect(button('Save').getAttribute('aria-disabled')).not.toBe('true');
  await press('Cancel');
  await press('Log in…');
  await type('User name', 'ada');
  await type('Password or token', 'secret');
  for (const label of ['User name', 'Password or token']) await enter(label);
  expect(button('Log in').getAttribute('aria-disabled')).not.toBe('true');
  expect([...sent(call), ...sent(start)].map(({ action }) => action).filter(action => /login|edit|update|add|check/i.test(action))).toEqual([]);
  expect(start).not.toHaveBeenCalled();
});

it('reads the list again when a refresh ends, however fast, and says how many sources were not read', async () => {
  await show();
  const read = () => call.mock.calls.filter(([{ request }]) => request.action === 'helm.source.list').length;
  for (const outcome of [{ status: 'ok', value: jsonToValue({ total: 3, failed: 1 }) }, { status: 'error', code: 'UNAVAILABLE', message: 'No source was read.' }] as readonly ActionOutcome[]) {
    // The list during the refresh is of before; only one of after its end has the new state.
    start.mockImplementation(async () => { fake.rows = [...fake.rows, facts(`late-${outcome.status}`)]; return outcome; });
    const before = read();
    await press('Refresh all');
    await settle();
    expect(read()).toBeGreaterThan(before);
    expect(said()).toContain(`late-${outcome.status}`);
    expect(said()).toContain(outcome.status === 'ok' ? '1 of 3 sources not read' : 'No source was read');
  }
});
