import { createHistoryDouble, type HistoryDouble, type HistoryHostV1, type HistoryInfoV1 } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { infoOf, POD, recordedOf } from './testing';
import { REREAD_MS, useRecording } from './useRecording';

// What the page knows of what the host records, over time. The handle is the runtime's test double: it answers when the test says, and the clock is the test's. What is under test is when the host is asked again (a minute after an answer
// settles, never while a read is pending), what a page holds while that read is out or fails, and that nothing is asked, or waited for, once the page has gone.

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const mount = (history: HistoryHostV1 | undefined) => renderHook((input: HistoryHostV1 | undefined) => useRecording(input), { initialProps: history });

/** The host answers the read of that number. */
async function answer(history: HistoryDouble, index: number, info: HistoryInfoV1) {
  await act(async () => {
    history.readsOf('info')[index]?.answer(info);
    await Promise.resolve();
  });
}

/** The host's question fails. */
async function fail(history: HistoryDouble, index: number) {
  await act(async () => {
    history.readsOf('info')[index]?.fail(new Error('The host could not say.'));
    await Promise.resolve();
  });
}

/** Time passes, and what it set off runs. */
async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const stateOf = (info: HistoryInfoV1): string | undefined => info.recording?.types.find((entry) => entry.type === POD)?.state;

describe('what the page knows of what the host records', () => {
  it('is nothing, and nothing is asked, where there is no handle', async () => {
    const { result } = mount(undefined);

    await pass(10 * REREAD_MS);

    expect(result.current).toEqual({ kind: 'reading' });
  });

  it('asks the host again a minute after it answered, and not a moment before', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    expect(history.readsOf('info')).toHaveLength(1);

    await answer(history, 0, infoOf([recordedOf(POD)]));
    expect(result.current.kind).toBe('ready');

    await pass(REREAD_MS - 1);
    expect(history.readsOf('info')).toHaveLength(1);

    await pass(1);
    expect(history.readsOf('info')).toHaveLength(2);
  });

  it('never has two reads in flight: while one is pending, however long, no other is asked, and the minute runs from its answer', async () => {
    const history = createHistoryDouble();
    mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));
    await pass(REREAD_MS);
    expect(history.readsOf('info')).toHaveLength(2);

    await pass(5 * REREAD_MS);
    expect(history.readsOf('info')).toHaveLength(2);

    await answer(history, 1, infoOf([recordedOf(POD)]));
    await pass(REREAD_MS - 1);
    expect(history.readsOf('info')).toHaveLength(2);
    await pass(1);
    expect(history.readsOf('info')).toHaveLength(3);
  });

  it('picks up a kind that moves from starting to recording, and holds what it knew while the next read is out', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD, { state: 'starting' })]));
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('starting');

    await pass(REREAD_MS);
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('starting');

    await answer(history, 1, infoOf([recordedOf(POD, { state: 'recording' })]));
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('recording');
  });

  it('keeps the answer it holds when a later read fails, and asks again', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));
    await pass(REREAD_MS);

    await fail(history, 1);
    expect(result.current.kind).toBe('ready');

    await pass(REREAD_MS);
    expect(history.readsOf('info')).toHaveLength(3);
    await answer(history, 2, infoOf([recordedOf(POD, { state: 'interrupted' })]));
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('interrupted');
  });

  it('says it could not read when the first read fails, and asks again, and is ready when the host answers', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);

    await fail(history, 0);
    expect(result.current).toEqual({ kind: 'failed' });

    await pass(REREAD_MS);
    expect(history.readsOf('info')).toHaveLength(2);
    await answer(history, 1, infoOf([recordedOf(POD)]));
    expect(result.current.kind).toBe('ready');
  });

  it('ends the read in flight, and the wait for the next, when the page goes', async () => {
    const history = createHistoryDouble();
    const { unmount } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));
    await pass(REREAD_MS);
    const pending = history.readsOf('info')[1];
    expect(pending?.aborted()).toBe(false);

    unmount();

    expect(pending?.aborted()).toBe(true);
    await pass(10 * REREAD_MS);
    expect(history.readsOf('info')).toHaveLength(2);
  });

  it('stops waiting for the next read when the page goes between two reads', async () => {
    const history = createHistoryDouble();
    const { unmount } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));

    unmount();
    await pass(10 * REREAD_MS);

    expect(history.readsOf('info')).toHaveLength(1);
  });

  it('starts over for another handle: reading, then what that host says, and the old handle is no longer asked', async () => {
    const first = createHistoryDouble();
    const second = createHistoryDouble();
    const { result, rerender } = mount(first.host);
    await answer(first, 0, infoOf([recordedOf(POD)]));
    expect(result.current.kind).toBe('ready');

    rerender(second.host);
    expect(result.current).toEqual({ kind: 'reading' });
    expect(second.readsOf('info')).toHaveLength(1);

    await pass(3 * REREAD_MS);
    expect(first.readsOf('info')).toHaveLength(1);
  });
});
