import * as runtime from '@omniviewdev/runtime/ui/v2';
import { createHistoryDouble, jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../testing';

import { NAMESPACE_SUMMARY_ACTION } from './summary';
import { SUMMARY_GAP_MS, useNamespaceSummary, type SummaryRead } from './useNamespaceSummary';

// How the page of a Namespace keeps what it holds: one read when the Namespace is shown, one more when its own record changes or when the host says that the history of the connection changed, never for time passing, and at most one in a
// busy cluster's gap. What is under test is when the backend is asked, and what each answer, refusal and failure makes the page say.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn() }));

const call = vi.mocked(runtime.callAction);

const answer = (pods: number) => ({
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

type Pending = { readonly signal: AbortSignal | undefined; readonly resolve: (value: unknown) => void; readonly reject: (error: unknown) => void };
let pending: Pending[];

beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  call.mockReset();
  call.mockImplementation(({ signal }) => {
    const { promise, resolve, reject } = Promise.withResolvers<runtime.Value>();
    pending.push({ signal, resolve: (value) => { resolve(jsonToValue(value as never)); }, reject });
    return promise;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Ends the read that was made number `index`, and lets what that sets off run. */
async function settle(index: number, outcome: { readonly value?: unknown; readonly error?: unknown }) {
  await act(async () => {
    if ('error' in outcome) {
      pending[index]?.reject(outcome.error);
    } else {
      pending[index]?.resolve(outcome.value);
    }
    await vi.advanceTimersByTimeAsync(0);
  });
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

type Props = { readonly history: ReturnType<typeof createHistoryDouble> | undefined; readonly record: ReturnType<typeof namespace> | undefined };
const mount = (props: Props) =>
  renderHook(({ history, record }: Props) => useNamespaceSummary('kubernetes', history?.host, record), { initialProps: props });

const pods = (read: SummaryRead) => (read.kind === 'ready' ? read.summary.counts[0]?.count : undefined);

describe('what is asked, and when', () => {
  it('asks nothing until the page can name the Namespace, and then asks the backend for its summary, for that Namespace and no other', async () => {
    const { rerender, result } = mount({ history: undefined, record: undefined });
    await advance(0);
    expect(call).not.toHaveBeenCalled();
    expect(result.current.read).toEqual({ kind: 'loading' });

    const record = namespace();
    rerender({ history: undefined, record });
    await advance(0);

    expect(call).toHaveBeenCalledTimes(1);
    const { request, pluginID } = call.mock.lastCall![0];
    expect(pluginID).toBe('kubernetes');
    expect(request).toMatchObject({ route: { connection: 'kind-test' }, reference: record.record.reference, action: NAMESPACE_SUMMARY_ACTION });
    expect(runtime.valueToJSON(request.input!)).toEqual({});
  });

  it('says what the backend answers, and keeps the very same read for an answer that says what the last said, so that nothing drawn is drawn again for it', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history, record: namespace() });
    await settle(0, { value: answer(5) });
    const first = result.current.read;
    expect(pods(first)).toBe(5);

    await advance(SUMMARY_GAP_MS);
    history.change({ data: true });
    await advance(0);
    await settle(1, { value: answer(5) });
    expect(result.current.read).toBe(first);
  });

  it('asks again when the record of the Namespace is renewed, and for no other reason when there is no history', async () => {
    const { rerender, result } = mount({ history: undefined, record: namespace('1') });
    await settle(0, { value: answer(5) });
    await advance(10 * 60_000);
    expect(call).toHaveBeenCalledTimes(1);

    rerender({ history: undefined, record: namespace('2') });
    await advance(0);
    expect(call).toHaveBeenCalledTimes(2);
    await settle(1, { value: answer(6) });
    expect(pods(result.current.read)).toBe(6);
  });

  it('asks again for a change of the history, never for time, and at most once in a gap, however many changes come in it', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history, record: namespace() });
    await settle(0, { value: answer(5) });
    await advance(10 * 60_000);
    expect(call).toHaveBeenCalledTimes(1);

    // The first change comes after the gap: it is asked at once.
    history.change({ data: true });
    await advance(0);
    expect(call).toHaveBeenCalledTimes(2);
    await settle(1, { value: answer(6) });
    expect(pods(result.current.read)).toBe(6);

    // A burst inside the gap of that read, and the gap itself, make one read: when the gap is over.
    for (let n = 0; n < 9; n += 1) {
      history.change({ data: true });
    }
    await advance(SUMMARY_GAP_MS - 1);
    expect(call).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(call).toHaveBeenCalledTimes(3);
    await settle(2, { value: answer(7) });
    expect(pods(result.current.read)).toBe(7);
  });

  it('lets go of what it asked when the page goes', async () => {
    const history = createHistoryDouble();
    const { unmount } = mount({ history, record: namespace() });
    await advance(0);
    const signal = pending[0]?.signal;
    expect(signal?.aborted).toBe(false);

    unmount();

    expect(signal?.aborted).toBe(true);
    history.change({ data: true });
    await advance(SUMMARY_GAP_MS);
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe('what the page says when it cannot', () => {
  const refusal = (code: string) => Object.assign(new Error(code), { code, title: code, detail: code, recovery: 'none' });

  it('says that the person may not read it for a refusal, and that it failed for any other failure, and for an answer of another shape', async () => {
    const { result } = mount({ history: undefined, record: namespace() });
    await settle(0, { error: refusal('FORBIDDEN') });
    expect(result.current.read).toEqual({ kind: 'denied' });

    const failed = mount({ history: undefined, record: namespace() });
    await settle(1, { error: refusal('UNAVAILABLE') });
    expect(failed.result.current.read).toEqual({ kind: 'failed' });

    const odd = mount({ history: undefined, record: namespace() });
    await settle(2, { value: { namespace: 'shop' } });
    expect(odd.result.current.read).toEqual({ kind: 'failed' });
  });

  it('asks again for Retry, and says that it is reading meanwhile', async () => {
    const { result } = mount({ history: undefined, record: namespace() });
    await settle(0, { error: refusal('UNAVAILABLE') });
    expect(result.current.read).toEqual({ kind: 'failed' });

    act(() => {
      result.current.retry();
    });
    expect(result.current.read).toEqual({ kind: 'loading' });
    await advance(0);
    expect(call).toHaveBeenCalledTimes(2);
    await settle(1, { value: answer(2) });
    expect(pods(result.current.read)).toBe(2);
  });

  it('draws a failure that comes after an answer, and asks again at the next change', async () => {
    const history = createHistoryDouble();
    const { result } = mount({ history, record: namespace() });
    await settle(0, { value: answer(5) });
    await advance(SUMMARY_GAP_MS);

    history.change({ data: true });
    await advance(0);
    await settle(1, { error: refusal('UNAVAILABLE') });
    expect(result.current.read).toEqual({ kind: 'failed' });

    await advance(SUMMARY_GAP_MS);
    history.change({ data: true });
    await advance(0);
    await settle(2, { value: answer(8) });
    expect(pods(result.current.read)).toBe(8);
  });

  it('does not say that a read that was cancelled failed', async () => {
    const { result, unmount } = mount({ history: undefined, record: namespace() });
    await advance(0);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    unmount();
    await settle(0, { error: abort });
    expect(result.current.read).toEqual({ kind: 'loading' });
  });
});
