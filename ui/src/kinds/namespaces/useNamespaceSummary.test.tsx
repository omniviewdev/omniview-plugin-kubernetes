import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue, type DataState, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../../certs/testing';
import { hostRecord } from '../testing';

import { NAMESPACE_SUMMARY_ACTION } from './summary';
import { useNamespaceSummary, type SummaryRead } from './useNamespaceSummary';

// How the page of a Namespace reads what it holds: one `read` binding of the backend's summary action for that Namespace, which the host keeps current (the action declares what it follows) and runs again for a person's Refresh, and nothing else.
// What is under test is what is asked, and what each state the host tells makes the page say. The host's own following is tested where it lives (`backend/pkg/viewdata`).
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), useBinding: vi.fn() }));

const useBinding = vi.mocked(runtime.useBinding);
const refresh = vi.fn<() => Promise<void>>();

const answer = (pods: number): Value =>
  jsonToValue({
    namespace: 'shop',
    counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'ok', count: pods, atLeast: false }],
    workloads: { state: 'ok', evaluated: 0, truncated: false, omitted: 0, failing: [] },
    quotas: { state: 'ok', items: [] },
    limitRanges: { state: 'ok', items: [] },
  });

const namespace = (revision = '1', incarnation = 'ns-uid') => {
  const record = hostRecord({ metadata: { name: 'shop' } }, 'ns', 'k8s:/namespaces');
  record.record.sourceRevision = revision;
  record.record.reference.incarnation = incarnation;
  return record;
};

/** What the fake of `useBinding` tells for a binding: held, so that nothing in it changes unless a test changes it, as the runtime's does not. */
let held: { data: Value | undefined; state: DataState };

beforeEach(() => {
  held = { data: undefined, state: dataState('loading') };
  refresh.mockReset();
  refresh.mockResolvedValue(undefined);
  useBinding.mockImplementation(((binding: unknown) => (binding === undefined ? { data: undefined, state: dataState('idle'), refresh } : { data: held.data, state: held.state, refresh })) as never);
});

afterEach(cleanup);

const mount = (record: HostRecord | undefined) => renderHook(({ at }) => useNamespaceSummary('kubernetes', at), { initialProps: { at: record } });
const pods = (read: SummaryRead) => (read.kind === 'ready' ? read.summary.counts[0]?.count : undefined);

describe('what is asked', () => {
  it('names nothing until the page can name the Namespace, and then one read of the summary for that Namespace and no other', () => {
    const { rerender, result } = mount(undefined);
    expect(useBinding).toHaveBeenLastCalledWith(undefined);
    expect(result.current.read).toEqual({ kind: 'loading' });

    const record = namespace();
    rerender({ at: record });
    expect(useBinding).toHaveBeenLastCalledWith({ source: 'read', plugin: 'kubernetes', action: NAMESPACE_SUMMARY_ACTION, target: { route: record.route, reference: record.record.reference } });
  });

  it('asks again when the person asks and for no other reason: no timer', async () => {
    vi.useFakeTimers();
    try {
      const { result } = mount(namespace());
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
      expect(refresh).not.toHaveBeenCalled();

      act(() => { result.current.retry(); });
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a refusal to run again become an unhandled rejection', async () => {
    refresh.mockRejectedValue(new Error('too soon'));
    const { result } = mount(namespace());
    await act(async () => { result.current.retry(); await Promise.resolve(); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('what each state says', () => {
  it.each([['idle'], ['loading']] as const)('%s: the read is on its way', (phase) => {
    held = { data: undefined, state: dataState(phase) };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'loading' });
  });

  it('ready: the answer, followed and whole, and when the host last confirmed it', () => {
    held = { data: answer(5), state: dataState('ready', { asOf: '2026-12-20T10:00:00Z' }) };
    const { read } = mount(namespace()).result.current;
    expect(pods(read)).toBe(5);
    expect(read).toMatchObject({ kind: 'ready', standing: { following: true, exhaustive: true, asOf: Date.parse('2026-12-20T10:00:00Z') } });
  });

  it('ready and not followed: the answer is the cluster\'s word as of a moment, and says so', () => {
    held = { data: answer(5), state: dataState('ready', { freshness: 'stale', asOf: '2026-12-20T10:00:00Z' }) };
    expect(mount(namespace()).result.current.read).toMatchObject({ kind: 'ready', standing: { following: false, exhaustive: true } });
  });

  it.each([
    ['unknown coverage', { coverage: 'unknown' as const }],
    ['partial coverage', { coverage: 'partial' as const }],
    ['a bound that cut it short', { truncated: 'limit' as const }],
  ])('ready with %s: the answer is not whole, so no count in it is exact', (_name, over) => {
    held = { data: answer(5), state: dataState('ready', over) };
    expect(mount(namespace()).result.current.read).toMatchObject({ kind: 'ready', standing: { exhaustive: false } });
  });

  it('ready with an answer of another shape than the backend gives: a failure, and nothing of it is drawn', () => {
    held = { data: jsonToValue({ counts: 'many' }), state: dataState('ready') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
    held = { data: undefined, state: dataState('ready') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
  });

  it('denied: the person may not read it', () => {
    held = { data: undefined, state: dataState('denied') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'denied' });
  });

  it.each([['failed'], ['unavailable'], ['not-found'], ['replaced']] as const)('%s: a failure, though the host still holds the last answer: a count that the cluster no longer confirms is not drawn as one', (phase) => {
    held = { data: answer(5), state: dataState(phase, { freshness: 'stale', coverage: 'unknown' }) };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
  });
});

describe('what is drawn again', () => {
  it('keeps the very same read while the host tells the same state and the same answer, so that nothing drawn is drawn again for it', () => {
    held = { data: answer(5), state: dataState('ready') };
    const { result, rerender } = mount(namespace('1'));
    const first = result.current.read;
    rerender({ at: namespace('2') });
    expect(result.current.read).toBe(first);
  });

  it('tells a new answer when the host tells one', () => {
    held = { data: answer(5), state: dataState('ready') };
    const { result, rerender } = mount(namespace());
    expect(pods(result.current.read)).toBe(5);

    held = { data: answer(6), state: dataState('ready') };
    rerender({ at: namespace() });
    expect(pods(result.current.read)).toBe(6);
  });
});
