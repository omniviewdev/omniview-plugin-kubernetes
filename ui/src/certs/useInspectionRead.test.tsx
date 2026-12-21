import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState, fakeBindings, inspectionOf, wireOf, type FakeBindings } from './testing';
import { useInspectionRead } from './useInspectionRead';

// What a page says of the backend's description of an object's keys: one `read` binding of the action that follows its object, named only when there is something to ask, and what each state the host tells makes the page say. The host runs the action again
// for a new revision of the object (it declares `Follows.Self`), so nothing here asks again but `retry`.

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), useBinding: vi.fn() }));

const useBinding = vi.mocked(runtime.useBinding);
let fake: FakeBindings;

const record = (incarnation: string | null = 'uid-1'): HostRecord => ({
  key: 'row:1',
  addressKey: 'address:row:1',
  targetId: 'target-1',
  route: { connection: 'kind-test' },
  record: {
    reference: { address: { provider: 'kubernetes', authority: 'local:test', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'web' }, ...(incarnation === null ? {} : { incarnation }) },
    body: jsonToValue({}),
    representation: { id: 'kubernetes.object.v1/v1', revision: 'kubernetes.object.v1/v1' },
    coverage: { kind: 'complete', paths: [] },
  },
});

const mount = (input: { readonly record: HostRecord | undefined; readonly enabled: boolean }) => renderHook((props: typeof input) => useInspectionRead({ pluginID: 'kubernetes', ...props }), { initialProps: input });
const served = (name: string) => jsonToValue(wireOf(name) as never);

beforeEach(() => {
  fake = fakeBindings();
  useBinding.mockReset();
  useBinding.mockImplementation(fake.use as never);
});

afterEach(cleanup);

describe('what is asked', () => {
  it('is one read of the action for the object of the record, with an empty object as its input (the action takes none, and its schema wants an object), and the plugin of the page', () => {
    const held = record();
    mount({ record: held, enabled: true });
    expect(fake.asked[0]?.binding).toEqual({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.data-inspect.v1', target: { route: held.route, reference: held.record.reference }, params: jsonToValue({}) });
  });

  it.each([
    ['the object has nothing to ask', { record: record(), enabled: false }],
    ['the page does not hold the record yet', { record: undefined, enabled: true }],
    ['the record names no incarnation: the action is declared for the object that was shown', { record: record(null), enabled: true }],
    ['the record names an empty incarnation', { record: record(''), enabled: true }],
  ])('names nothing when %s, and the read is idle', (_why, input) => {
    const { result } = mount(input);
    expect(fake.asked).toEqual([]);
    expect(result.current.read).toEqual({ kind: 'idle' });
  });

  it('asks the host to read again for retry, once, and a refusal of the host is no unhandled rejection', async () => {
    fake.refresh.mockRejectedValue(new Error('too soon'));
    const { result } = mount({ record: record(), enabled: true });
    await act(async () => { result.current.retry(); await Promise.resolve(); });
    expect(fake.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('what each state says', () => {
  it('loading: on its way', () => {
    fake.serve('read', { state: dataState('loading', { freshness: 'stale', coverage: 'unknown' }) });
    expect(mount({ record: record(), enabled: true }).result.current.read).toEqual({ kind: 'loading' });
  });

  it('ready: what the backend answered, as the page reads it', () => {
    fake.serve('read', { data: served('tls-pair'), state: dataState('ready') });
    expect(mount({ record: record(), enabled: true }).result.current.read).toEqual({ kind: 'ready', value: inspectionOf('tls-pair') });
  });

  it('ready with an answer the page cannot read: a failure, and nothing of it reaches a component', () => {
    fake.serve('read', { data: jsonToValue({ sources: 'many' } as never), state: dataState('ready') });
    expect(mount({ record: record(), enabled: true }).result.current.read).toEqual({ kind: 'failed', why: 'failed' });
  });

  it.each([
    ['denied', undefined, 'refused'],
    ['replaced', undefined, 'changed'],
    ['not-found', undefined, 'changed'],
    ['failed', 'FORBIDDEN', 'refused'],
    ['failed', 'UNAUTHORIZED', 'refused'],
    ['failed', 'CONFLICT', 'changed'],
    ['failed', 'PROVIDER_ERROR', 'failed'],
    ['unavailable', 'UNAVAILABLE', 'failed'],
  ] as const)('%s (%s) before any answer: %s', (phase, code, why) => {
    fake.serve('read', { state: dataState(phase, { freshness: 'stale', coverage: 'unknown', ...(code === undefined ? {} : { error: { code, message: 'x' } }) }) });
    expect(mount({ record: record(), enabled: true }).result.current.read).toEqual({ kind: 'failed', why });
  });

  it.each([
    ['PROVIDER_ERROR', 'failed'],
    ['FORBIDDEN', 'refused'],
    ['CONFLICT', 'changed'],
  ] as const)('a failed run (%s) is a failure, though the host still holds the last answer: a certificate that the cluster no longer confirms is not drawn as the one that is there', (code, why) => {
    fake.serve('read', { data: served('tls-pair'), state: dataState('failed', { freshness: 'stale', coverage: 'unknown', error: { code, message: 'x' } }) });
    expect(mount({ record: record(), enabled: true }).result.current.read).toEqual({ kind: 'failed', why });
  });

  it.each([['denied'], ['unavailable'], ['replaced'], ['not-found']] as const)('%s does not keep what was read: the answer is not the answer for this person or this object', (phase) => {
    fake.serve('read', { data: served('tls-pair'), state: dataState(phase, { freshness: 'stale', coverage: 'unknown' }) });
    expect(mount({ record: record(), enabled: true }).result.current.read.kind).toBe('failed');
  });

  it('is told of a Secret that was made again under its name by the host, which answers `replaced`, and draws none of the one before', () => {
    fake.serve('read', { data: served('tls-pair'), state: dataState('ready') });
    const { result, rerender } = mount({ record: record('uid-1'), enabled: true });
    expect(result.current.read.kind).toBe('ready');

    fake.serve('read', { data: served('tls-pair'), state: dataState('replaced', { freshness: 'stale', coverage: 'unknown' }) });
    rerender({ record: record('uid-2'), enabled: true });
    expect(result.current.read).toEqual({ kind: 'failed', why: 'changed' });
  });
});

describe('what is drawn again', () => {
  it('keeps the very same read while the host tells the same state and the same answer, whatever record revision names it', () => {
    fake.serve('read', { data: served('tls-pair'), state: dataState('ready') });
    const { result, rerender } = mount({ record: record(), enabled: true });
    const first = result.current.read;
    rerender({ record: record(), enabled: true });
    expect(result.current.read).toBe(first);
  });

  it('tells the new answer when the host tells one: a certificate rotated in the cluster is the one drawn', () => {
    fake.serve('read', { data: served('tls-pair'), state: dataState('ready') });
    const { result, rerender } = mount({ record: record(), enabled: true });
    fake.serve('read', { data: served('tls-expired'), state: dataState('ready') });
    rerender({ record: record(), enabled: true });
    expect(result.current.read).toEqual({ kind: 'ready', value: inspectionOf('tls-expired') });
  });
});
