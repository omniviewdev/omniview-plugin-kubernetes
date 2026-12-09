import { createHistoryDouble, type HistoryHostV1 } from '@omniviewdev/runtime/ui/v1';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { follow, followsChanges, recordingChanged, useLive } from './follow';

// How a read follows the history: once when it is shown, and again for what the host tells and for nothing else. The handle is the runtime's test double, which tells when the test says; the clock is the test's. What is under test is how many reads
// there are: none for time passing, one for a burst of changes that came while one was in flight, none while the host says the page is not told, and none once the page has gone.

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A read that waits for the test to end it, and counts how many were made. */
function reader() {
  const open: Array<{ readonly signal: AbortSignal; readonly end: () => void }> = [];
  return {
    read: async (signal: AbortSignal) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      open.push({ signal, end: resolve });
      return promise;
    },
    made: () => open.length,
    signalOf: (index: number) => open[index]?.signal,
    /** The read of that number is over, and what its end sets off runs. */
    async end(index: number) {
      open[index]?.end();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

const TEN_MINUTES = 10 * 60_000;

describe('a read that follows the history', () => {
  it('is made once when it starts, whatever the host says of the page, and never again for time passing', async () => {
    const history = createHistoryDouble();
    history.live(false);
    const reads = reader();

    follow(history.host, reads.read);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    await reads.end(0);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(reads.made()).toBe(1);
  });

  it('is made again at once for a change that comes when none is in flight, and the change of a record alone asks nothing', async () => {
    const history = createHistoryDouble();
    const reads = reader();
    follow(history.host, reads.read);
    await reads.end(0);

    history.change({ record: true });
    expect(reads.made()).toBe(1);
    history.change({ data: true });

    expect(reads.made()).toBe(2);
  });

  it('is never made twice at once: any number of changes that came while one was in flight is one more read, made when that one is over', async () => {
    const history = createHistoryDouble();
    const reads = reader();
    follow(history.host, reads.read);

    for (let count = 0; count < 7; count += 1) {
      history.change({ data: true });
    }

    expect(reads.made()).toBe(1);
    await reads.end(0);
    expect(reads.made()).toBe(2);
    history.change({ recording: true });
    history.change({ data: true });
    expect(reads.made()).toBe(2);
    await reads.end(1);
    expect(reads.made()).toBe(3);
    await reads.end(2);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(reads.made()).toBe(3);
  });

  it('is not made while the host says the page is not told of changes, and once when it says it is told again, for all that came meanwhile', async () => {
    const history = createHistoryDouble();
    const reads = reader();
    follow(history.host, reads.read);
    await reads.end(0);

    history.live(false);
    history.change({ data: true });
    history.change({ data: true });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(reads.made()).toBe(1);

    history.live(true);
    expect(reads.made()).toBe(2);
    await reads.end(1);
    history.live(false);
    history.live(true);

    expect(reads.made()).toBe(2);
  });

  it('is made once for the change the host tells when it tells the page again, in whichever order the two come', async () => {
    const history = createHistoryDouble();
    const reads = reader();
    follow(history.host, reads.read);
    await reads.end(0);
    history.live(false);

    history.change({ data: true, recording: true, record: true });
    history.live(true);
    expect(reads.made()).toBe(2);
    await reads.end(1);
    history.live(false);
    history.live(true);
    history.change({ data: true, recording: true, record: true });

    expect(reads.made()).toBe(3);
  });

  it('asks only for the changes it names, and not at all while it says that nothing is to be read again', async () => {
    const history = createHistoryDouble();
    const recorded = reader();
    const still = reader();
    follow(history.host, recorded.read, { when: recordingChanged });
    follow(history.host, still.read, { again: () => false });
    await recorded.end(0);
    await still.end(0);

    history.change({ data: true });
    expect(recorded.made()).toBe(1);
    history.change({ recording: true });

    expect(recorded.made()).toBe(2);
    expect(still.made()).toBe(1);
  });

  it('is made again after a read that failed by the next change and by nothing else', async () => {
    const history = createHistoryDouble();
    let made = 0;
    follow(history.host, async () => {
      made += 1;
      throw new Error('The history could not be read.');
    });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(made).toBe(1);

    history.change({ data: true });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);

    expect(made).toBe(2);
  });

  it('ends the read in flight and lets go of the host when it is stopped, and reads nothing for what comes after', async () => {
    const history = createHistoryDouble();
    const reads = reader();

    const stop = follow(history.host, reads.read);
    expect(history.listening()).toEqual({ changes: 1, live: 1 });
    stop();
    history.change({ data: true });
    await reads.end(0);

    expect(reads.signalOf(0)?.aborted).toBe(true);
    expect(history.listening()).toEqual({ changes: 0, live: 0 });
    expect(reads.made()).toBe(1);
  });
});

describe('the handles that tell a page of changes', () => {
  it('are the ones that have onChange and onLive', () => {
    const history = createHistoryDouble();
    const without = (name: keyof HistoryHostV1): HistoryHostV1 => {
      const older = { ...history.host };
      Reflect.deleteProperty(older, name);
      return older;
    };

    expect(followsChanges(history.host)).toBe(true);
    expect(followsChanges(undefined)).toBe(false);
    expect(followsChanges(without('onChange'))).toBe(false);
    expect(followsChanges(without('onLive'))).toBe(false);
  });

  it('say whether the page is told: not until the host says so, and each time it says otherwise', () => {
    const history = createHistoryDouble();
    history.live(false);
    const { result } = renderHook(() => useLive(history.host));
    expect(result.current).toBe(false);

    act(() => {
      history.live(true);
    });
    expect(result.current).toBe(true);
    act(() => {
      history.live(false);
    });

    expect(result.current).toBe(false);
  });
});
