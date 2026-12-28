import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../certs/testing';
import { hostRecord } from '../kinds/testing';

import type { Access, BackendRead } from './accessRead';
import { useAccessRead } from './useAccessRead';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// The Access card of a ServiceAccount reads the plugin's review of who is bound to the account as a `read` binding. The review declares what it follows, so the host runs it again when a Role or a binding changes and tells the new answer: the card asks for nothing but
// Retry and the page's Refresh, and draws only what the host says is ready.

const binding = vi.mocked(runtime.useBinding);
const refresh = vi.fn<() => Promise<void>>();

function account(name = 'runner', uid = 'uid-1', version = '5'): runtime.HostRecord {
  const host = hostRecord({ metadata: { name, namespace: 'team' } }, `row:${name}`, 'k8s:/serviceaccounts');
  host.record.reference.incarnation = uid;
  host.record.sourceRevision = version;
  return host;
}

const object = (kind: string, name: string, namespace = '') => ({ kind, namespace, name });
const answer = (...roles: string[]) => answerOf(true, ...roles);
const answerOf = (followsAll: boolean, ...roles: string[]) => ({
  followsAll,
  serviceAccount: { name: 'runner', namespace: 'team' },
  sources: roles.map((role) => ({ id: `RoleBinding/team/${role}`, roleID: `Role/team/${role}`, binding: object('RoleBinding', role, 'team'), role: object('Role', role, 'team'), via: object('ServiceAccount', 'runner', 'team') })),
  issues: [],
  rulesRevision: 'rbac-a',
  rows: [],
});
const wire = (value: unknown) => runtime.jsonToValue(JSON.parse(JSON.stringify(value)) as never);

let generation = 1;
const hold = (data: unknown, state: runtime.DataState) => binding.mockReturnValue({ data: data === undefined ? undefined : wire(data), state, generation, refresh } as never);
const delivered = (data: unknown, over: Partial<runtime.DataState> = {}) => {
  generation += 1;
  hold(data, dataState('ready', { asOf: '2026-12-20T10:00:00Z', ...over }));
};
const CONFIRMED = Date.parse('2026-12-20T10:00:00Z');

type Props = { readonly shown: runtime.HostRecord | undefined; readonly record: runtime.HostRecord | undefined; readonly onRefresh?: (listener: () => void | Promise<void>) => () => void };
const mount = (first: Props) => renderHook((props: Props) => useAccessRead('kubernetes', props.shown, props.record, props.onRefresh), { initialProps: first });
const bound = (host: runtime.HostRecord): Props => ({ shown: host, record: host });
const roles = (read: BackendRead<Access>) => (read.kind === 'ready' ? read.value.bindings.map(({ role }) => role.name) : undefined);

beforeEach(() => {
  generation = 1;
  binding.mockReset();
  refresh.mockReset().mockResolvedValue(undefined);
  hold(undefined, dataState('loading', { freshness: 'stale', coverage: 'unknown' }));
});
afterEach(cleanup);

describe('the Access card of a ServiceAccount, read through the host', () => {
  it('is a read binding of the account review for every namespace, with a window of one target, bound to the version of the account; nothing is asked before the page holds the object', () => {
    const host = account();
    mount(bound(host));
    const asked = binding.mock.lastCall![0] as runtime.ReadBinding;
    expect(asked).toMatchObject({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.workload-rbac-permissions.v1', target: { route: host.route, reference: host.record.reference } });
    expect(runtime.valueToJSON(asked.params!)).toEqual({ resourceVersion: '5', pageSize: 1, scope: 'all-namespaces' });

    mount({ shown: host, record: undefined });
    expect(binding).toHaveBeenLastCalledWith(undefined);
  });

  it('asks nothing for an account that names no incarnation or version', () => {
    const noIncarnation = account();
    noIncarnation.record.reference.incarnation = undefined;
    mount(bound(noIncarnation));
    expect(binding).toHaveBeenLastCalledWith(undefined);

    mount(bound(account('runner', 'uid-1', '')));
    expect(binding).toHaveBeenLastCalledWith(undefined);
  });

  it('is loading until the host answers, and draws the bindings and the roles of an answer it says is ready', () => {
    const { result, rerender } = mount(bound(account()));
    expect(result.current.read).toEqual({ kind: 'loading' });

    delivered(answer('reader', 'writer'));
    rerender(bound(account()));
    expect(roles(result.current.read)).toEqual(['reader', 'writer']);
    expect(result.current.readAt).toBeUndefined();
  });

  it('dates nothing only when the review says it follows every kind it reads and the host says the read is followed', () => {
    delivered(answerOf(false, 'reader'));
    const { result, rerender } = mount(bound(account()));
    expect(roles(result.current.read)).toEqual(['reader']);
    expect(result.current.readAt).toBe(CONFIRMED);

    delivered({ ...answerOf(true, 'reader'), followsAll: undefined });
    rerender(bound(account()));
    expect(result.current.readAt).toBe(CONFIRMED);

    delivered(answerOf(true, 'reader'));
    rerender(bound(account()));
    expect(result.current.readAt).toBeUndefined();

    delivered(answerOf(true, 'reader'), { freshness: 'stale' });
    rerender(bound(account()));
    expect(result.current.readAt).toBe(CONFIRMED);
  });

  it('dates a review that the host does not keep current', () => {
    delivered(answer('reader'), { freshness: 'stale' });
    const { result } = mount(bound(account()));
    expect(roles(result.current.read)).toEqual(['reader']);
    expect(result.current.readAt).toBe(CONFIRMED);
  });

  it('draws the new answer the host tells when a Role or a binding changed, with no read of its own', () => {
    delivered(answer('reader'));
    const host = account();
    const { result, rerender } = mount(bound(host));
    expect(roles(result.current.read)).toEqual(['reader']);

    delivered(answer('reader', 'admin'));
    rerender(bound(host));
    expect(roles(result.current.read)).toEqual(['reader', 'admin']);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps drawing the answer it holds while the host reads again, and for a failure that is only a failed read', () => {
    delivered(answer('reader'));
    const host = account();
    const { result, rerender } = mount(bound(host));

    hold(wire(answer('reader')), dataState('loading'));
    rerender(bound(host));
    expect(roles(result.current.read)).toEqual(['reader']);

    hold(wire(answer('reader')), dataState('failed', { error: { code: 'UNAVAILABLE', message: 'x' } }));
    rerender(bound(host));
    expect(result.current.read).toMatchObject({ kind: 'failed', failure: 'failed', value: { bindings: [expect.objectContaining({ id: 'RoleBinding/team/reader' })] } });
  });

  it.each(['PROVIDER_ERROR', 'FORBIDDEN', 'INTERNAL', ''])('draws nothing of what it held for a failed run coded %j, which may be a refusal the host reports as a failure, and not again until the host delivers', (code) => {
    delivered(answer('reader'));
    const host = account();
    const { result, rerender } = mount(bound(host));
    expect(roles(result.current.read)).toEqual(['reader']);

    hold(wire(answer('reader')), dataState('failed', code === '' ? {} : { error: { code, message: 'x' } }));
    rerender(bound(host));
    expect(result.current.read).toMatchObject({ kind: 'failed' });
    expect(result.current.read).not.toHaveProperty('value');

    // The runtime keeps the data through a failure; a ready state on the same delivery is not an answer.
    hold(wire(answer('reader')), dataState('ready'));
    rerender(bound(host));
    expect(result.current.read).toEqual({ kind: 'loading' });

    delivered(answer('writer'));
    rerender(bound(host));
    expect(roles(result.current.read)).toEqual(['writer']);
  });

  it.each([
    ['denied', 'denied'],
    ['not-found', 'removed'],
    ['replaced', 'changed'],
  ] as const)('draws nothing of what the host took back when it says %s, and not again for a ready state that brought no delivery', (phase, failure) => {
    delivered(answer('reader'));
    const host = account();
    const { result, rerender } = mount(bound(host));
    expect(roles(result.current.read)).toEqual(['reader']);

    hold(wire(answer('reader')), dataState(phase));
    rerender(bound(host));
    expect(result.current.read).toEqual({ kind: 'failed', failure });

    hold(wire(answer('reader')), dataState('ready'));
    rerender(bound(host));
    expect(result.current.read).toEqual({ kind: 'loading' });

    delivered(answer('writer'));
    rerender(bound(host));
    expect(roles(result.current.read)).toEqual(['writer']);
  });

  it('says a refusal of the cluster and a sign-in the host reports by its own code', () => {
    const host = account();
    const { result, rerender } = mount(bound(host));
    hold(undefined, dataState('failed', { error: { code: 'UNAUTHORIZED', message: 'x' } }));
    rerender(bound(host));
    expect(result.current.read).toEqual({ kind: 'failed', failure: 'sign-in' });

    hold(undefined, dataState('failed', { error: { code: 'FORBIDDEN', message: 'x' } }));
    rerender(bound(host));
    expect(result.current.read).toEqual({ kind: 'failed', failure: 'denied' });
  });

  it('is a failed read, not a guess, for an answer that is not what the contract says', () => {
    delivered({ ...answer('reader'), serviceAccount: undefined });
    const { result } = mount(bound(account()));
    expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed' });
  });

  it('does not draw one account\'s answer for another', () => {
    delivered(answer('reader'));
    const first = account('runner', 'uid-1');
    const { result, rerender } = mount(bound(first));
    expect(roles(result.current.read)).toEqual(['reader']);

    const other = account('builder', 'uid-2');
    hold(undefined, dataState('loading'));
    rerender(bound(other));
    expect(result.current.read).toEqual({ kind: 'loading' });
  });

  it('asks the host to read again on Retry and on the page\'s Refresh, and on nothing else', async () => {
    delivered(answer('reader'));
    let listener: (() => void | Promise<void>) | undefined;
    const onRefresh = vi.fn((next: () => void | Promise<void>) => {
      listener = next;
      return () => undefined;
    });
    const { result } = mount({ ...bound(account()), onRefresh });
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => { result.current.retry(); });
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => { await listener?.(); });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('says the answer could not be read again when the host declines the request, and keeps it beside the words', async () => {
    delivered(answer('reader'));
    const { result } = mount(bound(account()));
    refresh.mockRejectedValueOnce(new Error('too soon'));
    await act(async () => { result.current.retry(); });
    expect(result.current.read).toMatchObject({ kind: 'failed', failure: 'failed', value: { bindings: [expect.anything()] } });
  });
});
