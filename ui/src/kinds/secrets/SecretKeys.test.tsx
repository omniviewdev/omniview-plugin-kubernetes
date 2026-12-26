import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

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
  expect(call.mock.calls[0]![0].request).toMatchObject({ action: 'kubernetes.secret-value.v1', input: runtime.jsonToValue({ key: 'password', resourceVersion: '7' }) });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(VALUE);
  expect(container.innerHTML).not.toContain(VALUE);
  expect(screen.getByRole('button', { name: 'password: Copied' })).toBeTruthy();
});

it('says that a copy failed and never why, and reads the Secret again', async () => {
  shows('ready', secret());
  call.mockRejectedValue(new Error(`conflict: ${VALUE}`));
  const { container } = render(keys());
  await press('Copy password');
  expect(writeText).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'password: Not copied' })).toBeTruthy();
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
