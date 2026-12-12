import { createHistoryDouble, type HistoryDouble, type HistoryHostV1, type HistoryInfoV1 } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { infoOf, POD, recordedOf } from './testing';
import { useRecording } from './useRecording';

// What the page knows of what the host records, over time. The handle is the runtime's test double: it answers when the test says, and tells of a change when the test says; the clock is the test's. What is under test is when the host is asked (once, and again
// only when it says that what it records changed, never for time passing and never while a read is pending), what a page holds while that read is out or fails, and that nothing is asked, or listened for, once the page has gone.

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const TEN_MINUTES = 10 * 60_000;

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
    history.readsOf('info')[index]?.fail(new Error('The history could not be read.'));
    await Promise.resolve();
  });
}

/** The host says that what it records changed. */
function recordingChanged(history: HistoryDouble) {
  act(() => {
    history.change({ recording: true });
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
    const history = createHistoryDouble();
    const { result } = mount(undefined);

    await pass(TEN_MINUTES);

    expect(result.current).toEqual({ kind: 'reading' });
    expect(history.reads()).toHaveLength(0);
  });

  it('asks the host once when the handle is first held, and never again for time passing', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    expect(history.readsOf('info')).toHaveLength(1);
    expect(result.current).toEqual({ kind: 'reading' });

    await answer(history, 0, infoOf([recordedOf(POD)]));
    await pass(TEN_MINUTES);

    expect(history.readsOf('info')).toHaveLength(1);
    expect(result.current.kind).toBe('ready');
  });

  it('asks again when the host says that what it records changed, and for no other change', async () => {
    const history = createHistoryDouble();
    mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));

    act(() => {
      history.change({ data: true, record: true });
    });
    expect(history.readsOf('info')).toHaveLength(1);
    recordingChanged(history);

    expect(history.readsOf('info')).toHaveLength(2);
  });

  it('never has two reads in flight: any number of changes while one is pending is one more read, made when it answers', async () => {
    const history = createHistoryDouble();
    mount(history.host);

    for (let count = 0; count < 5; count += 1) {
      recordingChanged(history);
    }

    expect(history.readsOf('info')).toHaveLength(1);
    await answer(history, 0, infoOf([recordedOf(POD)]));
    expect(history.readsOf('info')).toHaveLength(2);
    await answer(history, 1, infoOf([recordedOf(POD)]));
    await pass(TEN_MINUTES);

    expect(history.readsOf('info')).toHaveLength(2);
  });

  it('picks up a kind that moves from starting to recording the moment the host says so, and holds what it knew while the next read is out', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD, { state: 'starting' })]));
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('starting');

    recordingChanged(history);
    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('starting');
    await answer(history, 1, infoOf([recordedOf(POD, { state: 'recording' })]));

    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('recording');
  });

  it('keeps the answer it holds when a later read fails, and asks again for the next change and for nothing else', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));
    recordingChanged(history);
    await fail(history, 1);
    expect(result.current.kind).toBe('ready');

    await pass(TEN_MINUTES);
    expect(history.readsOf('info')).toHaveLength(2);
    recordingChanged(history);
    await answer(history, 2, infoOf([recordedOf(POD, { state: 'interrupted' })]));

    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('interrupted');
  });

  it('says it could not read when the first read fails, and is ready when the host says again and answers', async () => {
    const history = createHistoryDouble();
    const { result } = mount(history.host);
    await fail(history, 0);
    expect(result.current).toEqual({ kind: 'failed' });

    await pass(TEN_MINUTES);
    expect(history.readsOf('info')).toHaveLength(1);
    recordingChanged(history);
    await answer(history, 1, infoOf([recordedOf(POD)]));

    expect(result.current.kind).toBe('ready');
  });

  it('asks nothing while the host says the page is not told of changes, and once when it says it is told again', async () => {
    const history = createHistoryDouble();
    mount(history.host);
    await answer(history, 0, infoOf([recordedOf(POD)]));

    history.live(false);
    recordingChanged(history);
    await pass(TEN_MINUTES);
    expect(history.readsOf('info')).toHaveLength(1);
    act(() => {
      history.live(true);
    });

    expect(history.readsOf('info')).toHaveLength(2);
  });

  it('ends the read in flight and lets go of the host when the page goes, and asks nothing after', async () => {
    const history = createHistoryDouble();
    const { unmount } = mount(history.host);
    expect(history.listening()).toEqual({ changes: 1, live: 1 });

    unmount();
    recordingChanged(history);
    await pass(TEN_MINUTES);

    expect(history.readsOf('info')[0]?.aborted()).toBe(true);
    expect(history.listening()).toEqual({ changes: 0, live: 0 });
    expect(history.readsOf('info')).toHaveLength(1);
  });

  it('starts over for another handle: reading, then what that host says, and the old handle is no longer followed', async () => {
    const first = createHistoryDouble();
    const second = createHistoryDouble();
    const { result, rerender } = mount(first.host);
    await answer(first, 0, infoOf([recordedOf(POD)]));
    expect(result.current.kind).toBe('ready');

    rerender(second.host);
    expect(result.current).toEqual({ kind: 'reading' });
    expect(first.listening()).toEqual({ changes: 0, live: 0 });
    await answer(second, 0, infoOf([recordedOf(POD, { state: 'starting' })]));

    expect(result.current.kind === 'ready' && stateOf(result.current.info)).toBe('starting');
    expect(first.readsOf('info')).toHaveLength(1);
  });
});
