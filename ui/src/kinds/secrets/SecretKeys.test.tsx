import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { hostRecord } from '../testing';

import { SecretKeys, type SecretKeysProps } from './SecretKeys';

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...await importActual<typeof runtime>(), callAction: vi.fn(), useBinding: vi.fn() }));
const call = vi.mocked(runtime.callAction), useBinding = vi.mocked(runtime.useBinding), refresh = vi.fn(async () => undefined), writeText = vi.fn(async (_: string) => undefined);

const VALUE = 'sentinel-secret-7e1b';
const secret = (version = '7', data: Record<string, { size: number }> = { password: { size: 20 }, username: { size: 4 } }) => ({
  ...hostRecord({ metadata: { name: 'checkout-db', namespace: 'shop', resourceVersion: version }, type: 'Opaque', data }, undefined, 'k8s:/secrets'),
});
const shows = (phase: string, ...records: readonly runtime.HostRecord[]) => { useBinding.mockReturnValue({ data: records, state: { phase }, generation: 1, refresh } as never); };
const answers = (value = VALUE) => { call.mockImplementation(async () => runtime.jsonToValue({ key: 'password', size: value.length, encoding: 'base64', value: btoa(value) })); };
const keys = (more: Partial<SecretKeysProps> = {}) => <SecretKeys plugin="kubernetes" connection="work" namespace="shop" name="checkout-db" {...more} />;
const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

afterEach(() => { vi.useRealTimers(); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ClipboardItem', undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  answers();
});

it('tells the names of the keys from one read that nobody follows, and asks for no value', () => {
  shows('ready', secret());
  render(keys());
  expect(useBinding.mock.calls[0]![0]).toMatchObject({ type: 'k8s:/secrets', updates: 'none', scope: [{ dimension: 'namespace', values: ['shop'] }, { dimension: 'name', values: ['checkout-db'] }] });
  expect(screen.getByText('password')).toBeTruthy();
  expect(screen.getByText('username')).toBeTruthy();
  expect(call).not.toHaveBeenCalled();
});

it('copies one value at a press and shows it nowhere', async () => {
  shows('ready', secret());
  const { container } = render(keys());
  await press('Copy password');
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0]![0].request).toMatchObject({ action: 'kubernetes.secret-copy.v1', input: runtime.jsonToValue({ key: 'password', namespace: 'shop', resourceVersion: '7' }) });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(VALUE);
  expect(container.innerHTML).not.toContain(VALUE);
  expect(screen.getByText('Copied').closest('[role=status]')).toBeTruthy();
});

it('says that a copy failed in words of its own, and reads a changed Secret again', async () => {
  shows('ready', secret());
  call.mockRejectedValue({ type: 'omniview:resource/conflict', status: 409, code: 'CONFLICT', title: VALUE, detail: VALUE });
  const { container } = render(keys());
  await press('Copy password');
  expect(writeText).not.toHaveBeenCalled();
  expect(screen.getByText('Not copied: Secret changed').closest('[role=status]')).toBeTruthy();
  expect(container.innerHTML).not.toContain(VALUE);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('locks every key of a Secret that the cluster refused', async () => {
  shows('ready', secret());
  call.mockRejectedValue({ type: 'omniview:resource/forbidden', status: 403, code: 'FORBIDDEN', title: 'No access', detail: 'No access.' });
  render(keys());
  await press('Copy password');
  call.mockClear();
  for (const button of screen.getAllByRole('button')) await act(async () => { fireEvent.click(button); });
  expect(call).not.toHaveBeenCalled();
});

it('ends a copy that is under way when the page is left', async () => {
  shows('ready', secret());
  let signal: AbortSignal | undefined;
  call.mockImplementation((input) => { ({ signal } = input); return new Promise(() => undefined); });
  const { unmount } = render(keys());
  await press('Copy password');
  expect(signal?.aborted).toBe(false);
  unmount();
  expect(signal?.aborted).toBe(true);
});

it('tells no key of a Secret that is somebody else\'s', () => {
  shows('ready', secret());
  render(keys({ stranger: () => 'belongs to bank/payments' }));
  expect(screen.getByText('Secret checkout-db belongs to bank/payments')).toBeTruthy();
  expect(screen.queryByText('password')).toBeNull();
});

it('keeps the names and offers no value while the connection is away', () => {
  shows('ready', secret());
  render(keys({ away: true }));
  expect(screen.getByText('password')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([['denied', 'No access'], ['loading', 'Loading…'], ['ready', 'Not found'], ['failed', 'Not read']])('says of a read that is %s: %s', (phase, word) => {
  shows(phase);
  render(keys());
  expect(screen.getByText(word)).toBeTruthy();
});

it('draws nothing of a Secret that the host took back, and leaves the rest of many keys to its page', () => {
  shows('denied', secret());
  const { rerender } = render(keys());
  expect(screen.queryByText('password')).toBeNull();
  shows('ready', secret('8', Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`key-${String(at).padStart(2, '0')}`, { size: 1 }]))));
  rerender(keys());
  expect(screen.getByText('key-05')).toBeTruthy();
  expect(screen.queryByText('key-06')).toBeNull();
  expect(screen.getByText('34 more')).toBeTruthy();
});

it('copies anew after the tab was left while the host asked', async () => {
  shows('ready', secret());
  call.mockImplementationOnce(() => new Promise(() => undefined));
  const view = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{keys()}</Activity>, { rerender } = render(view('visible'));
  await press('Copy password');
  await act(async () => { rerender(view('hidden')); });
  await act(async () => { rerender(view('visible')); });
  await press('Copy password');
  expect(writeText).toHaveBeenCalledExactlyOnceWith(VALUE);
});

it.each([
  ['a no', { type: 'omniview:action/declined', status: 409, title: 'No', detail: 'No' }, 'declined'],
  ['a call that was never sent', { type: 'omniview:resource/forbidden', status: 403, code: 'FORBIDDEN', notDispatched: true, title: 'No', detail: 'No' }, 'no answer'],
  ['a pause', { type: 'omniview:action/declined', status: 429, retryAfterSeconds: 20, title: 'No', detail: 'No' }, 'paused 20 s'],
])('says after %s why there is no copy, and locks and reads nothing', async (_, error, why) => {
  shows('ready', secret());
  call.mockRejectedValueOnce(error);
  render(keys());
  await press('Copy password');
  expect(screen.getByText(`Not copied: ${why}`)).toBeTruthy();
  expect(refresh).not.toHaveBeenCalled();
  await press('Copy password');
  expect(screen.queryByText(/^Not copied/)).toBeNull();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(VALUE);
});

it('says that the clipboard refused, and puts the value nowhere in the page', async () => {
  shows('ready', secret());
  writeText.mockRejectedValueOnce(new Error('NotAllowedError'));
  const seen: string[] = [], watch = new MutationObserver(() => { seen.push(document.body.innerHTML); });
  watch.observe(document.body, { childList: true, subtree: true });
  render(keys());
  await press('Copy password');
  watch.disconnect();
  expect(screen.getByText('Not copied: clipboard refused')).toBeTruthy();
  expect(seen.join()).not.toContain(VALUE);
});

it('covers a shown value and reads the names again when the release has a new revision', async () => {
  shows('ready', secret());
  const { container, rerender } = render(keys({ revision: '2 Deployed' }));
  await press('Reveal password');
  expect(container.textContent).toContain(VALUE);
  rerender(keys({ revision: '3 Pending upgrade' }));
  expect(container.textContent).not.toContain(VALUE);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('covers a shown value after a minute, and when the window goes to the background', async () => {
  vi.useFakeTimers();
  shows('ready', secret());
  const { container } = render(keys()), hidden = vi.spyOn(document, 'hidden', 'get');
  await press('Reveal password');
  act(() => { vi.advanceTimersByTime(59_000); });
  expect(container.textContent).toContain(VALUE);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(container.textContent).not.toContain(VALUE);
  await press('Reveal password');
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(container.textContent).not.toContain(VALUE);
  hidden.mockRestore();
});

it('puts what a person logs in with before the other names', () => {
  shows('ready', secret('7', { 'app.conf': { size: 9 }, notes: { size: 1 }, 'db-password': { size: 20 } }));
  const { container } = render(keys());
  expect(container.textContent!.indexOf('db-password')).toBeLessThan(container.textContent!.indexOf('app.conf'));
});

it('leaves what the person copied meanwhile on the clipboard', async () => {
  // As WebKit: the promise is refused once the clipboard is another one than at the press.
  const board = { text: 'before', owner: 0 };
  vi.stubGlobal('ClipboardItem', class { constructor(readonly items: Record<string, Promise<Blob>>) {} });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    write: async ([item]: { items: Record<string, Promise<Blob>> }[]) => { const at = board.owner; await item!.items['text/plain']; if (board.owner !== at) throw new DOMException('', 'NotAllowedError'); board.text = 'the value'; },
    writeText: async (text: string) => { board.text = text; },
  } });
  let yes = () => {};
  call.mockImplementationOnce(() => new Promise(resolve => { yes = () => { resolve(runtime.jsonToValue({ key: 'password', size: VALUE.length, encoding: 'base64', value: btoa(VALUE) })); }; }));
  shows('ready', secret());
  render(keys());
  await press('Copy password');
  board.text = 'copied meanwhile';
  board.owner += 1;
  await act(async () => { yes(); });
  expect(board.text).toBe('copied meanwhile');
  expect(screen.getByText('Not copied: clipboard changed')).toBeTruthy();
  await press('Copy password');
  expect(board.text).toBe('the value');
});

it('asks for a copy by the action whose question says that it copies, and for a reveal by the other', async () => {
  shows('ready', secret());
  render(keys());
  await press('Copy password');
  await press('Reveal password');
  expect(call.mock.calls.map(([{ request }]) => request.action)).toEqual(['kubernetes.secret-copy.v1', 'kubernetes.secret-value.v1']);
});

it('does not say that the clipboard changed when it refused the press itself', async () => {
  vi.stubGlobal('ClipboardItem', class {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: async () => { throw new DOMException('', 'NotAllowedError'); } } });
  shows('ready', secret());
  render(keys());
  await press('Copy password');
  expect(screen.getByText('Not copied: clipboard refused')).toBeTruthy();
});
