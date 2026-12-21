import * as runtime from '@omniviewdev/runtime/ui/v2';
import { jsonToValue, type DataState, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../../certs/testing';
import { hostRecord } from '../testing';

import { NAMESPACE_LIMITS_ACTION, NAMESPACE_SUMMARY_ACTION } from './summary';
import { useNamespaceSummary, type SummaryRead } from './useNamespaceSummary';

// How the page of a Namespace reads what it holds: two `read` bindings for that Namespace. The summary of the backend, which the host keeps current (the action declares what it follows), and the quotas and limit ranges, a read of their own that nothing follows.
// Both are run again for a person's Refresh and for nothing else. What is under test is what is asked, and what each state the host tells makes the page say. The host's own following is tested where it lives (`backend/pkg/viewdata`).
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), useBinding: vi.fn() }));

const useBinding = vi.mocked(runtime.useBinding);
const refreshSummary = vi.fn<() => Promise<void>>();
const refreshLimits = vi.fn<() => Promise<void>>();
const idle = { data: undefined, state: dataState('idle'), refresh: vi.fn<() => Promise<void>>() };

const answer = (pods: number): Value =>
  jsonToValue({
    namespace: 'shop',
    counts: [{ type: 'k8s:/pods', kind: 'Pod', state: 'ok', count: pods, atLeast: false }],
    workloads: { state: 'ok', evaluated: 0, truncated: false, omitted: 0, failing: [] },
  });

const limitsAnswer = (quota = 'compute'): Value =>
  jsonToValue({
    namespace: 'shop',
    quotas: { state: 'ok', items: [{ name: quota, scopes: [], resources: [{ name: 'pods', hard: '10', used: '4', ratio: 0.4 }] }] },
    limitRanges: { state: 'ok', items: [] },
  });

const namespace = (revision = '1', incarnation = 'ns-uid') => {
  const record = hostRecord({ metadata: { name: 'shop' } }, 'ns', 'k8s:/namespaces');
  record.record.sourceRevision = revision;
  record.record.reference.incarnation = incarnation;
  return record;
};

/** What the fake of `useBinding` tells for each of the two bindings: held, so that nothing in it changes unless a test changes it, as the runtime's does not. */
let held: { summary: { data: Value | undefined; state: DataState }; limits: { data: Value | undefined; state: DataState } };

beforeEach(() => {
  held = { summary: { data: undefined, state: dataState('loading') }, limits: { data: undefined, state: dataState('loading') } };
  for (const refresh of [refreshSummary, refreshLimits]) {
    refresh.mockReset();
    refresh.mockResolvedValue(undefined);
  }

  useBinding.mockImplementation(((binding?: { readonly action: string }) => {
    if (binding === undefined) {
      return idle;
    }

    return binding.action === NAMESPACE_SUMMARY_ACTION ? { ...held.summary, refresh: refreshSummary } : { ...held.limits, refresh: refreshLimits };
  }) as never);
});

afterEach(cleanup);

type Props = { readonly at: HostRecord | undefined; readonly onRefresh?: (listener: () => void) => () => void };
const mount = (record: HostRecord | undefined, onRefresh?: Props['onRefresh']) => renderHook(({ at, onRefresh: subscribe }: Props) => useNamespaceSummary('kubernetes', at, subscribe), { initialProps: { at: record, onRefresh } as Props });
const pods = (read: SummaryRead) => (read.kind === 'ready' ? read.summary.counts[0]?.count : undefined);
const limitsOf = (read: SummaryRead) => (read.kind === 'ready' ? read.limits : undefined);
const summaryOf = (read: SummaryRead) => (read.kind === 'ready' ? read.summary : undefined);

describe('what is asked', () => {
  it('names nothing until the page can name the Namespace, and then one read of the summary and one of the quotas and limit ranges for that Namespace and no other, each with the empty input the actions take', () => {
    const { rerender, result } = mount(undefined);
    expect(useBinding.mock.calls.slice(-2)).toEqual([[undefined], [undefined]]);
    expect(result.current.read).toEqual({ kind: 'loading' });

    const record = namespace();
    rerender({ at: record });
    const target = { route: record.route, reference: record.record.reference };
    expect(useBinding.mock.calls.slice(-2).map(([binding]) => binding)).toEqual([
      { source: 'read', plugin: 'kubernetes', action: NAMESPACE_SUMMARY_ACTION, target, params: jsonToValue({}) },
      { source: 'read', plugin: 'kubernetes', action: NAMESPACE_LIMITS_ACTION, target, params: jsonToValue({}) },
    ]);
  });

  it('asks both again when the person asks and for no other reason: no timer', async () => {
    vi.useFakeTimers();
    try {
      const { result } = mount(namespace());
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
      expect(refreshSummary).not.toHaveBeenCalled();
      expect(refreshLimits).not.toHaveBeenCalled();

      act(() => { result.current.retry(); });
      expect(refreshSummary).toHaveBeenCalledTimes(1);
      expect(refreshLimits).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a refusal to run again become an unhandled rejection, nor leave the other read unasked', async () => {
    refreshSummary.mockRejectedValue(new Error('too soon'));
    const { result } = mount(namespace());
    await act(async () => { result.current.retry(); await Promise.resolve(); });
    expect(refreshSummary).toHaveBeenCalledTimes(1);
    expect(refreshLimits).toHaveBeenCalledTimes(1);
  });
});

describe("the page's Refresh", () => {
  it('asks both reads again each time it is pressed, and for nothing else', () => {
    const listeners = new Set<() => void>();
    const onRefresh = vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    mount(namespace(), onRefresh);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refreshSummary).not.toHaveBeenCalled();

    for (const press of [1, 2]) {
      act(() => { for (const listener of listeners) { listener(); } });
      expect(refreshSummary).toHaveBeenCalledTimes(press);
      expect(refreshLimits).toHaveBeenCalledTimes(press);
    }
  });

  it('is heard once for as long as the page is open, and not after: a new revision of the Namespace is no new subscription', () => {
    const unsubscribe = vi.fn();
    const onRefresh = vi.fn(() => unsubscribe);
    const { rerender, unmount } = mount(namespace('1'), onRefresh);
    rerender({ at: namespace('2'), onRefresh });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('what each state of the summary says', () => {
  it.each([['idle'], ['loading']] as const)('%s: the read is on its way', (phase) => {
    held.summary = { data: undefined, state: dataState(phase) };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'loading' });
  });

  it('ready: the answer, followed and whole, and when the host last confirmed it', () => {
    held.summary = { data: answer(5), state: dataState('ready', { asOf: '2026-12-20T10:00:00Z' }) };
    const { read } = mount(namespace()).result.current;
    expect(pods(read)).toBe(5);
    expect(read).toMatchObject({ kind: 'ready', standing: { following: true, exhaustive: true, asOf: Date.parse('2026-12-20T10:00:00Z') } });
  });

  it('ready and not followed: the answer is the cluster\'s word as of a moment, and says so', () => {
    held.summary = { data: answer(5), state: dataState('ready', { freshness: 'stale', asOf: '2026-12-20T10:00:00Z' }) };
    expect(mount(namespace()).result.current.read).toMatchObject({ kind: 'ready', standing: { following: false, exhaustive: true } });
  });

  it.each([
    ['unknown coverage', { coverage: 'unknown' as const }],
    ['partial coverage', { coverage: 'partial' as const }],
    ['a bound that cut it short', { truncated: 'limit' as const }],
  ])('ready with %s: the answer is not whole, so no count in it is exact', (_name, over) => {
    held.summary = { data: answer(5), state: dataState('ready', over) };
    expect(mount(namespace()).result.current.read).toMatchObject({ kind: 'ready', standing: { exhaustive: false } });
  });

  it('ready with an answer of another shape than the backend gives: a failure, and nothing of it is drawn', () => {
    held.summary = { data: jsonToValue({ counts: 'many' }), state: dataState('ready') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
    held.summary = { data: undefined, state: dataState('ready') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
  });

  it('denied: the person may not read it', () => {
    held.summary = { data: undefined, state: dataState('denied') };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'denied' });
  });

  it.each([['failed'], ['unavailable'], ['not-found'], ['replaced']] as const)('%s: a failure, though the host still holds the last answer: a count that the cluster no longer confirms is not drawn as one', (phase) => {
    held.summary = { data: answer(5), state: dataState(phase, { freshness: 'stale', coverage: 'unknown' }) };
    expect(mount(namespace()).result.current.read).toEqual({ kind: 'failed' });
  });
});

describe('what each state of the quotas and limit ranges says', () => {
  beforeEach(() => {
    held.summary = { data: answer(5), state: dataState('ready') };
  });

  it.each([['idle'], ['loading']] as const)('%s: on its way, and the summary is drawn without waiting for it', (phase) => {
    held.limits = { data: undefined, state: dataState(phase) };
    const { read } = mount(namespace()).result.current;
    expect(pods(read)).toBe(5);
    expect(limitsOf(read)).toEqual({ kind: 'loading' });
  });

  it('ready: the quotas and limit ranges the backend says', () => {
    held.limits = { data: limitsAnswer(), state: dataState('ready', { freshness: 'stale' }) };
    expect(limitsOf(mount(namespace()).result.current.read)).toMatchObject({ kind: 'ready', limits: { namespace: 'shop', quotas: { state: 'ok', items: [{ name: 'compute' }] } } });
  });

  it('ready with an answer of another shape than the backend gives, or none: a failure, and never a page of no quotas', () => {
    held.limits = { data: jsonToValue({ quotas: 'many' }), state: dataState('ready') };
    expect(limitsOf(mount(namespace()).result.current.read)).toEqual({ kind: 'failed' });
    held.limits = { data: undefined, state: dataState('ready') };
    expect(limitsOf(mount(namespace()).result.current.read)).toEqual({ kind: 'failed' });
  });

  it('denied: the person may not read them, and the summary is still drawn', () => {
    held.limits = { data: undefined, state: dataState('denied') };
    const { read } = mount(namespace()).result.current;
    expect(pods(read)).toBe(5);
    expect(limitsOf(read)).toEqual({ kind: 'denied' });
  });

  it.each([['failed'], ['unavailable'], ['not-found'], ['replaced']] as const)('%s: a failure, though the host still holds the last answer', (phase) => {
    held.limits = { data: limitsAnswer(), state: dataState(phase, { freshness: 'stale', coverage: 'unknown' }) };
    expect(limitsOf(mount(namespace()).result.current.read)).toEqual({ kind: 'failed' });
  });
});

describe('what is drawn again', () => {
  it('keeps the very same read while the host tells the same state and the same answer, so that nothing drawn is drawn again for it', () => {
    held = { summary: { data: answer(5), state: dataState('ready') }, limits: { data: limitsAnswer(), state: dataState('ready') } };
    const { result, rerender } = mount(namespace('1'));
    const first = result.current.read;
    rerender({ at: namespace('2') });
    expect(result.current.read).toBe(first);
  });

  it('tells a new answer when the host tells one', () => {
    held.summary = { data: answer(5), state: dataState('ready') };
    const { result, rerender } = mount(namespace());
    expect(pods(result.current.read)).toBe(5);

    held.summary = { data: answer(6), state: dataState('ready') };
    rerender({ at: namespace() });
    expect(pods(result.current.read)).toBe(6);
  });

  it('keeps the very same summary when only the quotas are told anew, and the other way about: what one says is not drawn again for the other', () => {
    held = { summary: { data: answer(5), state: dataState('ready') }, limits: { data: limitsAnswer('compute'), state: dataState('ready') } };
    const { result, rerender } = mount(namespace());
    const summary = summaryOf(result.current.read);

    held.limits = { data: limitsAnswer('storage'), state: dataState('ready') };
    rerender({ at: namespace() });
    const limits = limitsOf(result.current.read);
    expect(limits).toMatchObject({ kind: 'ready', limits: { quotas: { items: [{ name: 'storage' }] } } });
    expect(summaryOf(result.current.read)).toBe(summary);

    held.summary = { data: answer(6), state: dataState('ready') };
    rerender({ at: namespace() });
    expect(pods(result.current.read)).toBe(6);
    expect(limitsOf(result.current.read)).toBe(limits);
  });
});
