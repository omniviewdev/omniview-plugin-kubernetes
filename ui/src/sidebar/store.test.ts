import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCountStore, INVALIDATION_WINDOW_MS, MAX_ANSWER_AGE_MS, SLOTS, type CountStore } from './store';

// The scheduler of the sidebar's counts, with no React in it: what is wanted, in row order; four slots, the backend's CountConcurrency, that the reads go through; what each read answered and when; and the window in which the events
// that say a kind changed are gathered. NOTHING IN IT ASKS AGAIN BECAUSE TIME HAS PASSED: a read starts when a key comes on screen, and again when an event says the key changed. The React side (`useSidebarCounts`) only puts what a slot's
// read says into `settle`.

type Job = { readonly key: string };
const job = (key: string): Job => ({ key });
const jobs = (...keys: readonly string[]): readonly Job[] => keys.map(job);

type Store = CountStore<Job>;
const create = (now: () => number = () => Date.now()): Store => createCountStore<Job>(now);

/** The key each slot reads, by slot; undefined for a slot that is free. */
const reading = (store: Store): ReadonlyArray<string | undefined> => store.getSnapshot().slots.map((slot) => slot?.key);
const answers = (store: Store): Readonly<Record<string, unknown>> => Object.fromEntries(store.getSnapshot().answers);
/** What says a key changed: these keys, and no other. */
const only = (...keys: readonly string[]) => (key: string): boolean => keys.includes(key);
const free = [undefined, undefined, undefined, undefined];
const TEN_MINUTES = 600_000;

/** The keys that took a slot from now on, in order, each time: the reads that were made. */
function started(store: Store): readonly string[] {
  const log: string[] = [];
  let busy = new Set(reading(store).filter((key) => key !== undefined));
  store.subscribe(() => {
    const now = new Set(reading(store).filter((key) => key !== undefined));
    for (const key of now) {
      if (!busy.has(key)) {
        log.push(key);
      }
    }

    busy = now;
  });
  return log;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the slots: four reads at once, in the order of the wish', () => {
  it('has four slots, the number of count reads the backend runs at a time (CountConcurrency), and all are free to begin with', () => {
    expect(SLOTS).toBe(4);
    expect(reading(create())).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('gives the first keys of the wish to the slots, in the order of the wish', () => {
    const store = create();

    store.want(jobs('a', 'b', 'c', 'd', 'e', 'f'));

    expect(reading(store)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('never has more than four keys in its slots, however many are wanted', () => {
    const store = create();

    store.want(jobs(...Array.from({ length: 29 }, (_, index) => `kind-${String(index)}`)));

    expect(reading(store).filter((key) => key !== undefined)).toHaveLength(4);
  });

  it('leaves slots free when the wish is shorter than four', () => {
    const store = create();

    store.want(jobs('a', 'b'));

    expect(reading(store)).toEqual(['a', 'b', undefined, undefined]);
  });

  it('takes a key named twice as one key', () => {
    const store = create();

    store.want(jobs('a', 'b', 'a', 'c', 'b'));

    expect(reading(store)).toEqual(['a', 'b', 'c', undefined]);
  });

  it('hands over the job it was given, for the slot\'s read to read what to ask from', () => {
    const store = createCountStore<{ readonly key: string; readonly type: string }>(() => Date.now());
    const pods = { key: 'k1', type: 'k8s:/pods' };

    store.want([pods]);

    expect(store.getSnapshot().slots[0]).toBe(pods);
  });
});

describe('settle: an answer frees the slot, and the next key that is due takes it', () => {
  it('frees the slot of the key that settled and gives it to the next one of the wish', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e', 'f'));

    store.settle(1, 'b', 5);

    expect(reading(store)).toEqual(['a', 'e', 'c', 'd']);
    expect(answers(store)).toEqual({ b: 5 });

    store.settle(0, 'a', 7);

    expect(reading(store)).toEqual(['f', 'e', 'c', 'd']);
    expect(answers(store)).toEqual({ a: 7, b: 5 });
  });

  it('leaves the slot free when nothing else is due: the keys left have their answers, or are in a slot', () => {
    const store = create();
    store.want(jobs('a', 'b'));

    store.settle(0, 'a', 1);

    expect(reading(store)).toEqual([undefined, 'b', undefined, undefined]);
  });

  it('records what it is told: a number, an approximate number, or none', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c'));

    store.settle(0, 'a', 12);
    store.settle(1, 'b', { value: 1200, approximate: true });
    store.settle(2, 'c', null);

    expect(answers(store)).toEqual({ a: 12, b: { value: 1200, approximate: true }, c: null });
  });

  it('keeps the last answer of a key', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 1);
    store.invalidate(only('a'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reading(store)[0]).toBe('a');

    store.settle(0, 'a', 2);

    expect(answers(store)).toEqual({ a: 2 });
  });

  it('ignores the settling of a key that is not the job of that slot: the slot was handed on, or the read never was this key\'s', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e', 'f'));
    store.want(jobs('a', 'c', 'd', 'f', 'g'));
    expect(reading(store)).toEqual(['a', 'f', 'c', 'd']);
    const before = store.getSnapshot();

    store.settle(1, 'b', 5);
    store.settle(2, 'a', 5);
    store.settle(0, 'zzz', 5);

    expect(store.getSnapshot()).toBe(before);
    expect(answers(store)).toEqual({});
  });

  it('ignores the settling of a slot that is free, and of a slot there is not', () => {
    const store = create();
    store.want(jobs('a'));
    const before = store.getSnapshot();

    store.settle(3, 'a', 1);
    store.settle(4, 'a', 1);
    store.settle(-1, 'a', 1);

    expect(store.getSnapshot()).toBe(before);
  });

  it('gives a due key that had to wait the first slot that frees, and not before', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));
    store.settle(0, 'a', 1);
    store.settle(0, 'e', 1);
    expect(reading(store)).toEqual([undefined, 'b', 'c', 'd']);

    store.invalidate(only('a', 'e'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    // a and e are due together; one slot is free.
    expect(reading(store)).toEqual(['a', 'b', 'c', 'd']);

    store.settle(1, 'b', 1);

    expect(reading(store)).toEqual(['a', 'e', 'c', 'd']);
  });
});

describe('time alone: nothing is asked for again because it is old', () => {
  it('reads nothing, and starts no timer, however long it waits: ten minutes with every answer in and every key wanted', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c'));
    const reads = started(store);
    for (const [slot, key] of [[0, 'a'], [1, 'b'], [2, 'c']] as const) {
      store.settle(slot, key, 1);
    }

    const before = store.getSnapshot();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reading(store)).toEqual(free);
    expect(store.getSnapshot()).toBe(before);
    expect(answers(store)).toEqual({ a: 1, b: 1, c: 1 });
    expect(reads).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks for nothing when the same wish is made again after any time: the clock it was given dates the answers and starts no read', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a'));
    store.settle(0, 'a', 1);

    now = 6 * TEN_MINUTES;
    store.want(jobs('a'));

    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({ a: 1 });
  });

  it('keeps, and draws, the answer of a key that stays wanted for as long as it stays: it is never forgotten for being old', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a'));
    store.settle(0, 'a', 4);

    now = 3 * MAX_ANSWER_AGE_MS;
    expect(answers(store)).toEqual({ a: 4 });

    store.want(jobs('a'));
    expect(answers(store)).toEqual({ a: 4 });
    expect(reading(store)).toEqual(free);
  });

  it('records an answer of none like any other: it draws nothing, and it is not asked for again, by waiting or at once', () => {
    const store = create();
    store.want(jobs('a', 'b'));

    store.settle(0, 'a', null);

    expect(answers(store)).toEqual({ a: null });
    expect(reading(store)).toEqual([undefined, 'b', undefined, undefined]);
    store.want(jobs('a', 'b'));
    expect(reading(store)).toEqual([undefined, 'b', undefined, undefined]);

    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reading(store)).toEqual([undefined, 'b', undefined, undefined]);
  });

  it('leaves no timer running: not while a key is read, not when it answers, not when the wish is empty', () => {
    const store = create();
    expect(vi.getTimerCount()).toBe(0);

    store.want(jobs('a', 'b'));
    expect(vi.getTimerCount()).toBe(0);

    store.settle(0, 'a', 1);
    expect(vi.getTimerCount()).toBe(0);

    store.want([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('invalidate: something says a kind changed, and it is read again, once', () => {
  it('reads nothing at once: the answer stays, and the read waits for the end of the window in which the events are gathered', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 3);

    store.invalidate(only('a'));

    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({ a: 3 });
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS - 1);
    expect(reading(store)).toEqual(free);

    vi.advanceTimersByTime(1);

    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
    expect(answers(store)).toEqual({ a: 3 });
  });

  it('reads a key once, whatever the number of events: a hundred events at once are one read', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 3);
    store.settle(1, 'b', 4);
    const reads = started(store);

    for (let event = 0; event < 100; event += 1) {
      store.invalidate(only('a'));
    }

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reads).toEqual(['a']);
    store.settle(0, 'a', 5);
    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reads).toEqual(['a']);
    expect(answers(store)).toEqual({ a: 5, b: 4 });
  });

  it('reads a key once when a hundred events come over the window, and not once for each', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 3);
    const reads = started(store);

    for (let event = 0; event < 100; event += 1) {
      store.invalidate(only('a'));
      vi.advanceTimersByTime(10);
    }

    expect(reads).toEqual([]);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reads).toEqual(['a']);
    store.settle(0, 'a', 5);

    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reads).toEqual(['a']);
  });

  it('reads each kind that the events of a burst name once, and no kind that they do not name', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c'));
    for (const [slot, key] of [[0, 'a'], [1, 'b'], [2, 'c']] as const) {
      store.settle(slot, key, 1);
    }

    const reads = started(store);

    for (let event = 0; event < 20; event += 1) {
      store.invalidate(only('a'));
      store.invalidate(only('c'));
    }

    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reads).toEqual(['a', 'c']);
  });

  it('opens another window for the events that come after one has ended', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 1);
    const reads = started(store);

    store.invalidate(only('a'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    store.settle(0, 'a', 2);
    store.invalidate(only('a'));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reads).toEqual(['a', 'a']);
  });

  it('reads a key once more when the window ended while it was read, after the read that answered is let go of: the change may be newer than that read, and the slot is not handed back at once', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 1);
    store.invalidate(only('a'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reading(store)[0]).toBe('a');
    const reads = started(store);

    store.invalidate(only('a'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reads).toEqual([]);
    store.settle(0, 'a', 2);

    // The slot is let go of first: a read of the same key handed to the same slot would be the read that answered, and never answer again.
    expect(reading(store)).toEqual(free);
    expect(reads).toEqual([]);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reads).toEqual(['a']);
    expect(reading(store)[0]).toBe('a');
    store.settle(0, 'a', 3);
    expect(reading(store)).toEqual(free);
    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reads).toEqual(['a']);
    expect(answers(store)).toEqual({ a: 3 });
  });

  it('does not read a key that is not wanted: it is not on screen, and nothing is asked for it', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 2);
    store.want(jobs('b'));

    store.invalidate(only('a', 'b'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)).toEqual(['b', undefined, undefined, undefined]);
    expect(answers(store)).toEqual({ a: 1, b: 2 });
  });

  it('never asks again for a key that was refused: a read the user may not make is not made for an event', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.refuse(0, 'a');
    store.settle(1, 'b', 2);

    store.invalidate(() => true);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)).toEqual(['b', undefined, undefined, undefined]);
  });

  it('sets no timer for events that name nothing it holds', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 1);

    store.invalidate(only('zzz'));

    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks again for a key that failed to answer, like any other: it has nothing to draw, and the event is a reason to look', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', null);

    store.invalidate(only('a'));
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)[0]).toBe('a');
  });
});

describe('refuse: a read the user may not make is not asked for again', () => {
  it('frees the slot like an answer, records no count, and gives the slot to the next key that is due', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));

    store.refuse(0, 'a');

    expect(reading(store)).toEqual(['e', 'b', 'c', 'd']);
    expect(answers(store)).toEqual({ a: null });
  });

  it('never asks for it again by itself, however long it waits, and sets no timer for it', () => {
    const store = create();
    store.want(jobs('a'));

    store.refuse(0, 'a');

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(TEN_MINUTES);
    expect(reading(store)).toEqual(free);
    store.want(jobs('a'));
    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({ a: null });
  });

  it('goes on reading the keys that are not refused when an event says they changed: the refusal is the key\'s own', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.refuse(0, 'a');
    store.settle(1, 'b', null);

    store.invalidate(() => true);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)).toEqual(['b', undefined, undefined, undefined]);
    store.settle(0, 'b', null);
    vi.advanceTimersByTime(TEN_MINUTES);
    expect(reading(store)).toEqual(free);
  });

  it('asks for it once more when the wish drops it and names it again at once: a refusal is not kept as an answer is', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.refuse(0, 'a');
    store.settle(1, 'b', 7);

    store.want(jobs('b'));
    store.want(jobs('a', 'b'));

    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
  });

  it('asks for it once more when the wish names it again after any time, and for nothing more', () => {
    const store = create();
    store.want(jobs('a'));
    store.refuse(0, 'a');
    store.want([]);
    vi.advanceTimersByTime(TEN_MINUTES);

    store.want(jobs('a'));
    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
    store.refuse(0, 'a');
    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reading(store)).toEqual(free);
  });

  it('forgets the refusal, and the answer of none that stood for it, when the wish drops it', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.refuse(0, 'a');
    store.settle(1, 'b', 7);

    store.want(jobs('b'));

    expect(answers(store)).toEqual({ b: 7 });
  });

  it('forgets every refusal on a reset: the connection is not the one that refused', () => {
    const store = create();
    store.want(jobs('a'));
    store.refuse(0, 'a');

    store.reset();
    store.want(jobs('a'));

    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
  });

  it('ignores the refusal of a key that is not the job of that slot, as it ignores a settling', () => {
    const store = create();
    store.want(jobs('a', 'b'));

    store.refuse(0, 'b');
    store.refuse(3, 'a');

    expect(reading(store)).toEqual(['a', 'b', undefined, undefined]);
    expect(answers(store)).toEqual({});
  });

  it('tells its listeners that the slot was freed and the answer recorded', () => {
    const store = create();
    store.want(jobs('a'));
    const listener = vi.fn();
    store.subscribe(listener);

    store.refuse(0, 'a');

    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('want: the wish is replaced, and what it no longer names is dropped', () => {
  it('drops a key that is no longer wanted from its slot, and gives the slot to the next key that is due', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e', 'f'));

    store.want(jobs('a', 'c', 'f', 'g'));

    // b and d were being read and no longer are; f and g take their slots, in the order of the wish.
    expect(reading(store)).toEqual(['a', 'f', 'c', 'g']);
  });

  it('drops every slot when the wish goes empty', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));

    store.want([]);

    expect(reading(store)).toEqual(free);
  });

  it('leaves a key that is still wanted where it is, whatever else changed: a read in flight is not started again', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));
    const first = store.getSnapshot().slots[0];

    store.want([job('a'), job('x'), job('y'), job('z')]);

    expect(reading(store)).toEqual(['a', 'x', 'y', 'z']);
    expect(store.getSnapshot().slots[0]).toBe(first);
  });

  it('does not take a read in flight from its slot because the wish was put in another order', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));

    store.want(jobs('e', 'd', 'c', 'b', 'a'));
    expect(reading(store)).toEqual(['a', 'b', 'c', 'd']);

    store.settle(0, 'a', 1);
    expect(reading(store)).toEqual(['e', 'b', 'c', 'd']);
  });

  it('reads a key again when it is wanted again after it was dropped, and draws the answer it kept meanwhile: a group that is opened again is read again', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 4);

    store.want([]);
    vi.advanceTimersByTime(10_000);
    expect(answers(store)).toEqual({ a: 4 });
    store.want(jobs('a'));

    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
    expect(answers(store)).toEqual({ a: 4 });
  });

  it('reads the keys that come on screen when the wish grows, and not the ones that stay', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 2);

    store.want(jobs('a', 'b', 'c'));

    expect(reading(store)).toEqual(['c', undefined, undefined, undefined]);
  });

  it('does not read a key again because the wish was made again, with other jobs or in another order: it stays on screen', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 2);

    store.want([job('b'), job('a')]);
    store.want(jobs('a', 'b'));
    vi.advanceTimersByTime(TEN_MINUTES);
    store.want(jobs('a', 'b'));

    expect(reading(store)).toEqual(free);
  });

  it('reads every key it names again when the wish follows an empty one: the sidebar is on screen again, and what it had is old', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 2);
    store.want([]);
    // A number that came while nobody looked: a list that was open went.
    store.seed('a', 7);

    store.want(jobs('a', 'b'));

    expect(reading(store)).toEqual(['a', 'b', undefined, undefined]);
    expect(answers(store)).toEqual({ a: 7, b: 2 });
  });

  it('keeps the answer of a key that is no longer wanted for MAX_ANSWER_AGE_MS from the time it stopped being wanted, and forgets it after', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 2);

    // It was wanted for an hour: an answer is not old for being old while somebody wants it.
    now = 6 * TEN_MINUTES;
    store.want(jobs('b'));
    expect(answers(store)).toEqual({ a: 1, b: 2 });

    // Nothing has planned since, and the clock moves: what is drawn is what is kept.
    now += MAX_ANSWER_AGE_MS - 1;
    expect(answers(store)).toEqual({ a: 1, b: 2 });

    now += 1;
    expect(answers(store)).toEqual({ b: 2 });

    // Beyond the age nothing that nobody wants is kept, and a plan finds the same.
    store.want(jobs('b', 'c'));
    expect(answers(store)).toEqual({ b: 2 });
  });

  it('does not forget the answer of a key that comes back after it was kept for the age: it is wanted again, and drawn while it is read', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a', 'z'));
    store.settle(0, 'a', 1);
    store.want(jobs('z'));

    now = MAX_ANSWER_AGE_MS - 1;
    store.want(jobs('a', 'z'));
    now = 3 * MAX_ANSWER_AGE_MS;

    expect(answers(store)).toEqual({ a: 1 });
    expect(reading(store)).toEqual(['a', 'z', undefined, undefined]);
  });

  it('tells the age of an answer, so that the newer of two can be drawn', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a'));
    store.settle(0, 'a', 1);
    now = 5;
    store.seed('b', 2);

    const { at } = store.getSnapshot();
    expect([at('a'), at('b'), at('c')]).toEqual([0, 5, undefined]);
  });

  it('has no answer for a key whose read was dropped, so the key is due again at once when it is wanted again', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd'));
    store.want(jobs('b'));
    expect(reading(store)).toEqual([undefined, 'b', undefined, undefined]);

    store.want(jobs('a', 'b'));

    expect(reading(store)).toEqual(['a', 'b', undefined, undefined]);
  });
});

describe('who is told', () => {
  it('changes nothing and tells nobody when the same list is wanted again', () => {
    const store = create();
    const listener = vi.fn();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));
    store.subscribe(listener);
    const before = store.getSnapshot();

    store.want(jobs('a', 'b', 'c', 'd', 'e'));
    store.want([job('a'), job('b'), job('c'), job('d'), job('e')]);

    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
  });

  it('tells its listeners when a slot changes hands, and when an answer arrives', () => {
    const store = create();
    const listener = vi.fn();
    store.subscribe(listener);

    store.want(jobs('a', 'b'));
    expect(listener).toHaveBeenCalledTimes(1);

    store.settle(0, 'a', 1);
    expect(listener).toHaveBeenCalledTimes(2);

    store.want(jobs('b'));
    expect(listener).toHaveBeenCalledTimes(2);

    store.want([]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('tells its listeners when the window of events ends and a slot goes to a key that changed, and not before', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 1);
    const listener = vi.fn();
    store.subscribe(listener);

    store.invalidate(() => true);
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('tells nobody when the window ends on keys that are not wanted: there is nothing to read', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    store.settle(1, 'b', 1);
    store.want([]);
    const listener = vi.fn();
    store.subscribe(listener);

    store.invalidate(() => true);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(listener).not.toHaveBeenCalled();
  });

  it('stops telling a listener that has unsubscribed', () => {
    const store = create();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    unsubscribe();
    store.want(jobs('a'));

    expect(listener).not.toHaveBeenCalled();
  });

  it('gives the same snapshot until something changes', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    const first = store.getSnapshot();

    expect(store.getSnapshot()).toBe(first);

    store.settle(0, 'a', 1);

    expect(store.getSnapshot()).not.toBe(first);
    expect(store.getSnapshot()).toBe(store.getSnapshot());
  });
});

describe('reset: the connection is not the one the answers were read from', () => {
  it('frees every slot, forgets every answer and the events it gathered, and stops the timer', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));
    store.settle(0, 'a', 1);
    store.invalidate(() => true);
    expect(vi.getTimerCount()).toBe(1);

    store.reset();

    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells its listeners, and leaves the store ready to be wished into again, from nothing', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 1);
    const listener = vi.fn();
    store.subscribe(listener);

    store.reset();
    expect(listener).toHaveBeenCalledTimes(1);

    store.want(jobs('a', 'b'));
    expect(reading(store)).toEqual(['a', 'b', undefined, undefined]);
  });

  it('tells nobody when there is nothing to forget', () => {
    const store = create();
    const listener = vi.fn();
    store.subscribe(listener);

    store.reset();

    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores the settling of a read that began before it: it is not the slot\'s job any more', () => {
    const store = create();
    store.want(jobs('a'));

    store.reset();
    store.settle(0, 'a', 1);

    expect(answers(store)).toEqual({});
  });
});

describe('reset of some keys: one connection is not the one the answers were read from, and the others are', () => {
  const owned = (key: string) => key.startsWith('a:');

  it('forgets the wish, the reads and the answers of the keys it is given, and leaves every other', () => {
    const store = create();
    store.want(jobs('a:1', 'b:1', 'a:2', 'b:2', 'b:3'));
    store.settle(0, 'a:1', 1);
    store.settle(1, 'b:1', 2);

    store.reset(owned);

    expect(answers(store)).toEqual({ 'b:1': 2 });
    // b:2 kept its slot, a:2's slot went to nothing, and b:3 took the slot of the settled a:1.
    expect(reading(store)).toEqual(['b:3', undefined, undefined, 'b:2']);
  });

  it('asks for what it forgot again at once, and not for what it kept', () => {
    const store = create();
    store.want(jobs('a:1', 'b:1'));
    store.settle(0, 'a:1', 1);
    store.settle(1, 'b:1', 2);

    store.reset(owned);
    store.want(jobs('a:1', 'b:1'));

    expect(reading(store)).toEqual(['a:1', undefined, undefined, undefined]);
  });

  it('forgets the refusals of those keys only', () => {
    const store = create();
    store.want(jobs('a:1', 'b:1'));
    store.refuse(0, 'a:1');
    store.refuse(1, 'b:1');

    store.reset(owned);
    store.want(jobs('a:1', 'b:1'));

    expect(reading(store)).toEqual(['a:1', undefined, undefined, undefined]);
  });

  it('forgets the events it gathered for those keys only: the others are read at the end of the window, and the window is not left for nothing', () => {
    const store = create();
    store.want(jobs('a:1', 'b:1'));
    store.settle(0, 'a:1', 1);
    store.settle(1, 'b:1', 2);
    store.invalidate(() => true);

    store.reset(owned);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)).toEqual(['b:1', undefined, undefined, undefined]);

    store.settle(0, 'b:1', 3);
    store.invalidate(() => true);
    store.reset(() => true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells nobody when none of the keys is there', () => {
    const store = create();
    store.want(jobs('b:1'));
    store.settle(0, 'b:1', 1);
    const listener = vi.fn();
    store.subscribe(listener);

    store.reset(owned);

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('cancel: a list takes the count over, and what the sidebar has is kept', () => {
  it('frees the slot of a key that is read and stops wanting it, and gives the slot to the next', () => {
    const store = create();
    store.want(jobs('a', 'b', 'c', 'd', 'e'));

    store.cancel(new Set(['b']));

    expect(reading(store)).toEqual(['a', 'e', 'c', 'd']);
  });

  it('keeps the answer of the key, so that it is drawn while the list has no number; the key is read when it is wanted again, since the kind may have changed while the list was open', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(0, 'a', 7);
    store.settle(1, 'b', 8);

    store.cancel(new Set(['a']));
    expect(answers(store)).toEqual({ a: 7, b: 8 });
    store.want(jobs('a', 'b'));

    expect(answers(store)).toEqual({ a: 7, b: 8 });
    expect(reading(store)).toEqual(['a', undefined, undefined, undefined]);
  });

  it('keeps the answer while the key is read again, and cancels that read', () => {
    const store = create();
    store.want(jobs('a'));
    store.settle(0, 'a', 7);
    store.invalidate(() => true);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    expect(reading(store)[0]).toBe('a');

    store.cancel(new Set(['a']));

    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({ a: 7 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells nobody when it names no key that is wanted', () => {
    const store = create();
    store.want(jobs('a'));
    const listener = vi.fn();
    store.subscribe(listener);

    store.cancel(new Set(['z']));

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('seed: the number a list had said is the sidebar\'s answer when the list goes', () => {
  it('records it as a current answer: the key is not read for it, however long it waits', () => {
    const store = create();
    store.want(jobs('a', 'b'));
    store.settle(1, 'b', 1);
    store.cancel(new Set(['a']));

    store.seed('a', 12);
    store.want(jobs('a', 'b'));
    expect(answers(store)).toEqual({ a: 12, b: 1 });
    expect(reading(store)).toEqual(free);

    vi.advanceTimersByTime(TEN_MINUTES);

    expect(reading(store)).toEqual(free);
    expect(answers(store)).toEqual({ a: 12, b: 1 });
  });

  it('replaces an older answer and is the age of now, not of the answer it replaced', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('a'));
    store.settle(0, 'a', 3);

    now = 59_000;
    store.seed('a', 4);

    expect(answers(store)).toEqual({ a: 4 });
    expect(store.getSnapshot().at('a')).toBe(59_000);
    expect(reading(store)).toEqual(free);
  });

  it('lifts a refusal of the key: the list was able to read it, and an event asks again', () => {
    const store = create();
    store.want(jobs('a'));
    store.refuse(0, 'a');

    store.seed('a', 2);
    store.invalidate(() => true);
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);

    expect(reading(store)[0]).toBe('a');
  });

  it('keeps the number, and draws it, for MAX_ANSWER_AGE_MS from the seed when nobody wants the key', () => {
    let now = 0;
    const store = create(() => now);
    store.want(jobs('z'));

    now = 5_000;
    store.seed('a', 9);

    now = 5_000 + MAX_ANSWER_AGE_MS - 1;
    expect(answers(store)).toEqual({ a: 9 });

    now += 1;
    expect(answers(store)).toEqual({});
  });

  it('tells its listeners', () => {
    const store = create();
    const listener = vi.fn();
    store.subscribe(listener);

    store.seed('a', 1);

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
