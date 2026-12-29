import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { ConnectionReadinessPhase, PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RETRIES } from '../../saved/store';

import { admit, documentOf, EMPTY, merge, openedOf, operations, RECENT_KEY, RECENT_LIMITS, record, recorded, recordedEach, recordOpen, refusal, SENTENCES, THROTTLE, useRecent, useRecordOpen, type RecentV1 } from './recent';
import { diskOf, type Disk } from './testing';

// The connections the person opened lately (`recent.ts`): how the document is read and written, what an open records and what it does not, and the window's own hold on how often it asks. The host's saved data is a stand-in with the host's
// own rules (one disk, revisions, compare-and-swap, windows told of a write a moment after it), and the runtime's connections are a fake of one world.

const world = vi.hoisted(() => ({
  /** The store the runtime gives a page for `recent.v1`. None is a host that predates `pluginData`. */
  store: undefined as PluginData | undefined,
  asked: [] as Array<{ pluginID: string; key: string }>,
  phase: 'connected' as ConnectionReadinessPhase,
  connections: [{ id: 'north' }, { id: 'south' }] as Array<{ id: string }>,
}));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    get pluginData() {
      return world.store === undefined
        ? undefined
        : (options: { pluginID: string; key: string }) => {
            world.asked.push(options);
            return world.store;
          };
    },
    useConnections: () => ({ connections: { data: world.connections, isPending: false } }),
    useConnectionReadiness: ({ enabled }: { enabled?: boolean }) => ({ phase: enabled === false ? 'checking' : world.phase, connect: () => Promise.resolve(), retry: () => Promise.resolve() }),
  };
});

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const MINUTE = 60_000;

beforeEach(() => {
  world.store = undefined;
  world.asked = [];
  world.phase = 'connected';
  world.connections = [{ id: 'north' }, { id: 'south' }];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** A window over the disk that has read it. */
async function readyWindow(disk: Disk): Promise<PluginData> {
  const window = disk.window();
  window.subscribe(() => undefined);
  await window.refresh();
  return window;
}

/** What the recent connections say after an open at `now`; a sentence is a failure of the test. */
function opened(from: RecentV1, key: string, now: number): RecentV1 {
  const next = record(key, now)(from);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
}

/** What the recent connections say once these are mixed in; a sentence is a failure of the test. */
function merged(from: RecentV1, more: ReadonlyArray<{ key: string; at: number }>): RecentV1 {
  const next = merge(more)(from);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
}

const keysOf = (recent: RecentV1): readonly string[] => recent.entries.map((entry) => entry.key);

/** The entries a document that was written says, as the store reads them. */
function entriesOf(document: unknown) {
  const admitted = admit(document);
  return admitted.kind === 'ready' ? admitted.document.entries.map(({ key, at }) => ({ key, at })) : [];
}

describe('the document', () => {
  it('is read by its SHAPE: nothing stored is an empty list that may be written; a later version, whatever else it says, and what is not the shape of this version are never read, so never written over; no limit is read', () => {
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
    expect(admit({ version: 1 })).toMatchObject({ kind: 'ready', document: { entries: [] } });

    expect(admit({ version: 2, entries: [{ key: 'a', at: 1 }] })).toEqual({ kind: 'unreadable', why: 'newer' });
    expect(admit({ version: 2, entries: 'whatever' })).toEqual({ kind: 'unreadable', why: 'newer' });
    for (const malformed of [null, 'text', 3, [], {}, { entries: [] }, { version: '1', entries: [] }, { version: 1.5, entries: [] }, { version: 0, entries: [] }, { version: 1, entries: 'a' }, { version: 1, entries: { key: 'a', at: 1 } }]) {
      expect(admit(malformed), JSON.stringify(malformed)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }

    // A count past the limit of a writer is read as it is.
    const many = Array.from({ length: RECENT_LIMITS.entries + 50 }, (_, index) => ({ key: `c${String(index)}`, at: index }));
    expect(entriesOf({ version: 1, entries: many })).toHaveLength(RECENT_LIMITS.entries + 50);
  });

  it('reads an entry by its shape (a key that is text and not empty, a time that is a number), the newest first and one for each connection (its newest); what is not an entry is no entry and is kept', () => {
    const items = [{ key: 'a', at: 5 }, { key: 'b', at: 9, count: 3 }, { key: 'a', at: 7 }, { key: '', at: 8 }, { key: 'c' }, { key: 'd', at: 'noon' }, { key: 'e', at: Number.NaN }, { key: 7, at: 1 }, 'junk', null, ['f']];
    const admitted = admit({ version: 1, entries: items });

    expect(admitted.kind === 'ready' && admitted.document.entries.map(({ key, at }) => [key, at])).toEqual([['b', 9], ['a', 7]]);
    // Every item is kept as it was read, in the document that is written back.
    expect(admitted.kind === 'ready' && documentOf(admitted.document)).toEqual({ version: 1, entries: items });
    // Stamped alike, they stay in the order they were stored in.
    expect(entriesOf({ version: 1, entries: [{ key: 'x', at: 4 }, { key: 'y', at: 4 }, { key: 'z', at: 4 }] }).map((entry) => entry.key)).toEqual(['x', 'y', 'z']);
    // The map the pages read is the times, newest first, and nothing for a document that is not read.
    expect([...openedOf({ version: 1, entries: items })]).toEqual([['b', 9], ['a', 7]]);
    expect(openedOf({ version: 2, entries: items }).size).toBe(0);
    expect(openedOf(null).size).toBe(0);
  });
});

describe('what an open records', () => {
  it('puts the connection first with the time, and leaves the others as they were; the same connection again, after the throttle, is moved to the front with no second entry', () => {
    let recent = opened(EMPTY, 'north', T0);
    expect(documentOf(recent)).toEqual({ version: 1, entries: [{ key: 'north', at: T0 }] });

    recent = opened(recent, 'south', T0 + MINUTE);
    expect(documentOf(recent)).toEqual({ version: 1, entries: [{ key: 'south', at: T0 + MINUTE }, { key: 'north', at: T0 }] });

    recent = opened(recent, 'north', T0 + THROTTLE);
    expect(documentOf(recent)).toEqual({ version: 1, entries: [{ key: 'north', at: T0 + THROTTLE }, { key: 'south', at: T0 + MINUTE }] });
  });

  it('is nothing to change only while the connection is ALREADY the newest entry with a time younger than the throttle; a time in the future (a clock put back) is not younger, and is written over', () => {
    const recent = opened(EMPTY, 'north', T0);

    expect(record('north', T0)(recent)).toBe(recent);
    expect(record('north', T0 + THROTTLE - 1)(recent)).toBe(recent);
    expect(record('north', T0 + THROTTLE)(recent)).not.toBe(recent);
    // Another connection is never held by this one's time.
    expect(record('south', T0 + 1)(recent)).not.toBe(recent);
    // A time ahead of the clock does not hold the record for ever.
    const ahead = opened(EMPTY, 'north', T0 + 3 * THROTTLE);
    expect(record('north', T0)(ahead)).not.toBe(ahead);
    expect(opened(ahead, 'north', T0).entries[0]).toMatchObject({ key: 'north', at: T0 });
  });

  it('puts a connection back in front when it is opened again after another, though its time is younger than the throttle: the newest open is first (A, then B, then A)', () => {
    const both = opened(opened(EMPTY, 'north', T0), 'south', T0 + MINUTE);
    expect(keysOf(both)).toEqual(['south', 'north']);

    const back = opened(both, 'north', T0 + 2 * MINUTE);
    expect(documentOf(back)).toEqual({ version: 1, entries: [{ key: 'north', at: T0 + 2 * MINUTE }, { key: 'south', at: T0 + MINUTE }] });
    // Now it is first and young: nothing to change.
    expect(record('north', T0 + 3 * MINUTE)(back)).toBe(back);
  });

  it('keeps the most recent connections only: past the bound the oldest drop off as the write is made, and an older entry of the connection that is recorded drops with it', () => {
    expect(RECENT_LIMITS.entries).toBe(100);
    let recent = EMPTY;
    for (let index = 0; index < RECENT_LIMITS.entries + 5; index += 1) {
      recent = opened(recent, `c${String(index)}`, T0 + index * 1_000);
    }

    expect(recent.entries).toHaveLength(RECENT_LIMITS.entries);
    expect(recent.entries[0]?.key).toBe(`c${String(RECENT_LIMITS.entries + 4)}`);
    expect(recent.entries.at(-1)?.key).toBe('c5');
    expect(keysOf(recent)).not.toContain('c4');
    expect(recent.items).toHaveLength(RECENT_LIMITS.entries);

    // A connection that is there already is not a new one: nothing drops for it.
    const again = opened(recent, 'c50', T0 + THROTTLE * 10);
    expect(again.entries).toHaveLength(RECENT_LIMITS.entries);
    expect(again.entries[0]).toMatchObject({ key: 'c50' });
    expect(keysOf(again)).toContain('c5');

    // A document that was read past the bound is cut to it by the next write, to the newest.
    const long = admit({ version: 1, entries: Array.from({ length: 150 }, (_, index) => ({ key: `k${String(index)}`, at: index })) });
    const cut = long.kind === 'ready' ? opened(long.document, 'fresh', 1_000) : EMPTY;
    expect(cut.entries).toHaveLength(RECENT_LIMITS.entries);
    expect(cut.entries[0]?.key).toBe('fresh');
    expect(cut.entries.at(-1)?.key).toBe('k51');
  });

  it('writes back what it has no meaning for, as it was, at every depth (the members of the document, the members of an entry, a `count` an earlier build wrote, the items that are no entry), whichever operation makes the write', () => {
    const stored = {
      version: 1,
      folders: [{ id: 'later' }],
      entries: [{ key: 'north', at: T0, count: 4, tags: ['x'] }, 'junk', { key: 5 }, { key: 'south', at: T0 + 1, note: { deep: true } }],
    };
    const admitted = admit(stored);
    expect(admitted.kind).toBe('ready');
    const recent = admitted.kind === 'ready' ? admitted.document : EMPTY;

    // Every operation there is is held here: one added to `operations` and not to this list fails this test.
    const rounds = {
      record: [(current: RecentV1) => opened(current, 'north', T0 + THROTTLE), [{ key: 'north', at: T0 + THROTTLE, count: 4, tags: ['x'] }, 'junk', { key: 5 }, { key: 'south', at: T0 + 1, note: { deep: true } }]],
      merge: [(current: RecentV1) => merged(current, [{ key: 'east', at: T0 + 5 }, { key: 'north', at: T0 + 9 }]), [{ key: 'east', at: T0 + 5 }, { key: 'south', at: T0 + 1, note: { deep: true } }, { key: 'north', at: T0, count: 4, tags: ['x'] }, 'junk', { key: 5 }]],
    } as const;
    expect(Object.keys(operations)).toEqual(Object.keys(rounds));
    for (const [round, entries] of Object.values(rounds)) {
      expect(documentOf(round(recent))).toEqual({ version: 1, folders: [{ id: 'later' }], entries });
    }
    expect(documentOf(opened(recent, 'east', T0 + THROTTLE))).toEqual({ ...stored, entries: [{ key: 'east', at: T0 + THROTTLE }, ...stored.entries] });
  });

  it('mixes entries offered into the free places only, the newest offered first, and what the log holds wins and is never pushed out: a connection with an entry keeps its time whatever is offered, the oldest offered are left out first, and a full log takes none, so it is the document itself', () => {
    const held = admit({ version: 1, entries: [{ key: 'b', at: T0 + 2 }, { key: 'a', at: T0 }] });
    const from = held.kind === 'ready' ? held.document : EMPTY;
    const next = merged(from, [{ key: 'a', at: T0 + 9 }, { key: 'c', at: T0 + 1 }, { key: 'd', at: T0 + 3 }]);
    expect(next.entries.map(({ key, at }) => [key, at])).toEqual([['d', T0 + 3], ['b', T0 + 2], ['c', T0 + 1], ['a', T0]]);
    expect(merge([{ key: 'a', at: T0 + 9 }, { key: 'b', at: 1 }])(from)).toBe(from);

    let log = EMPTY;
    for (let index = 0; index < RECENT_LIMITS.entries - 2; index += 1) {
      log = opened(log, `k${String(index)}`, T0 + index * 1_000);
    }
    const some = merged(log, [{ key: 'old', at: 1 }, { key: 'mid', at: T0 + 49_500 }, { key: 'new', at: T0 + 999_000 }, { key: 'older', at: 2 }]);
    expect([some.entries.length, keysOf(some)[0], ...['mid', 'k0', 'old', 'older'].map((key) => keysOf(some).includes(key))]).toEqual([RECENT_LIMITS.entries, 'new', true, true, false, false]);
    expect(merge([{ key: 'later', at: T0 + 9_999_999 }, { key: 'even', at: T0 + 9_999_998 }])(some)).toBe(some);
    const over = admit({ version: 1, entries: Array.from({ length: RECENT_LIMITS.entries + 1 }, (_, at) => ({ key: `k${String(at)}`, at: T0 + at })) });
    expect(over.kind === 'ready' && merge([{ key: 'x', at: T0 + 999 }, { key: 'y', at: T0 + 998 }])(over.document) === over.document).toBe(true);
    expect(merge([{ key: '', at: T0 }])(from)).toBe(SENTENCES.key);
  });

  it('refuses a key it may not write (empty, or past the length the organization holds a key to) with a sentence, and changes nothing', () => {
    expect(record('', T0)(EMPTY)).toBe(SENTENCES.key);
    expect(record('é'.repeat(49), T0)(EMPTY)).toBe(SENTENCES.key);
    expect(typeof record('é'.repeat(48), T0)(EMPTY)).toBe('object');
    expect(record('x'.repeat(97), T0)(EMPTY)).toBe(SENTENCES.key);
    expect(typeof record('x'.repeat(96), T0)(EMPTY)).toBe('object');
  });

  it('refuses a write that makes the document pass its size limit and larger than it was, with a sentence, as the organization does, and allows one that does not make it larger; the most this build writes is far under the limit', () => {
    const big = admit({ version: 1, entries: [{ key: 'old', at: T0 - 3 * THROTTLE }, 'x'.repeat(RECENT_LIMITS.bytes)] });
    const before = big.kind === 'ready' ? big.document : EMPTY;

    expect(refusal(before, opened(before, 'new', T0))).toBe(SENTENCES.tooLarge);
    // Past the limit already, and no larger: allowed, so that the next write is not stuck behind it.
    expect(refusal(before, opened(before, 'old', T0))).toBeUndefined();
    expect(refusal(EMPTY, opened(EMPTY, 'north', T0))).toBeUndefined();

    let worst = EMPTY;
    for (let index = 0; index < RECENT_LIMITS.entries; index += 1) {
      worst = opened(worst, `${'k'.repeat(88)}${String(index).padStart(8, '0')}`, T0 + index * 1_000);
    }
    expect(new TextEncoder().encode(JSON.stringify(documentOf(worst))).length).toBeLessThan(RECENT_LIMITS.bytes / 3);
  });
});

describe('recording an open', () => {
  const stored = (disk: Disk) => entriesOf(disk.stored());

  it('writes once for two page views within the throttle, and again after it: a window asks at most once for a connection each ten minutes', async () => {
    expect(THROTTLE).toBe(10 * MINUTE);
    const disk = diskOf();
    const window = await readyWindow(disk);

    await recordOpen(window, 'north', T0);
    await recordOpen(window, 'north', T0 + MINUTE);
    await recordOpen(window, 'north', T0 + THROTTLE - 1);
    expect(disk.writes()).toBe(1);
    expect(stored(disk)).toEqual([{ key: 'north', at: T0 }]);

    await recordOpen(window, 'north', T0 + THROTTLE);
    expect(disk.writes()).toBe(2);
    expect(stored(disk)).toEqual([{ key: 'north', at: T0 + THROTTLE }]);

    // Another connection is recorded at once.
    await recordOpen(window, 'south', T0 + THROTTLE + 1);
    expect(disk.writes()).toBe(3);
    expect(stored(disk).map((entry) => entry.key)).toEqual(['south', 'north']);
  });

  it('writes again when the window goes to another connection and back within the throttle (the newest open is first), and once for a connection it stays in', async () => {
    const disk = diskOf();
    const window = await readyWindow(disk);

    await recordOpen(window, 'north', T0);
    await recordOpen(window, 'south', T0 + MINUTE);
    await recordOpen(window, 'north', T0 + 2 * MINUTE);
    expect(disk.writes()).toBe(3);
    expect(stored(disk)).toEqual([{ key: 'north', at: T0 + 2 * MINUTE }, { key: 'south', at: T0 + MINUTE }]);

    await recordOpen(window, 'north', T0 + 3 * MINUTE);
    await recordOpen(window, 'north', T0 + 4 * MINUTE);
    expect(disk.writes()).toBe(3);
  });

  it('writes nothing while another window\'s time for the connection is the newest and younger than the throttle, and holds its own hold from the attempt: it asks again ten minutes after it, and finds the time stale', async () => {
    const disk = diskOf();
    const [a, b] = [await readyWindow(disk), await readyWindow(disk)];

    await recordOpen(a, 'north', T0);
    await act(async () => {
      await Promise.resolve();
    });
    // The second window has been told of the write: the time it holds is the first's, which is the newest and younger than the throttle.
    await recordOpen(b, 'north', T0 + 2 * MINUTE);
    expect(disk.writes()).toBe(1);
    expect(disk.conflicts()).toBe(0);
    await recordOpen(b, 'north', T0 + 11 * MINUTE);
    expect(disk.writes()).toBe(1);
    await recordOpen(b, 'north', T0 + 12 * MINUTE);
    expect(disk.writes()).toBe(2);
    expect(stored(disk)).toEqual([{ key: 'north', at: T0 + 12 * MINUTE }]);
  });

  it('writes nothing while the store has not answered or cannot read the key, and does not read or wait for it; an attempt that was not made does not use up the throttle', async () => {
    const swap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'swapped' }));
    const refresh = vi.fn<PluginData['refresh']>(() => Promise.resolve());
    let snapshot: PluginDataSnapshot = { phase: 'loading', value: undefined, revision: '' };
    const store: PluginData = { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh, swap };

    await recordOpen(store, 'north', T0);
    snapshot = { phase: 'error', value: undefined, revision: '' };
    await recordOpen(store, 'north', T0 + 1);
    expect(swap).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();

    // It answers: the next view records, though it is inside the throttle of the first, which was not an attempt.
    snapshot = { phase: 'ready', value: undefined, revision: '' };
    await recordOpen(store, 'north', T0 + 2);
    expect(swap).toHaveBeenCalledTimes(1);
  });

  it('never writes over a document it cannot read (a later version, not the shape of this version, a stored null), and says nothing and tries nothing more for it', async () => {
    for (const planted of [{ version: 2, entries: [{ key: 'a', at: 1 }] }, { version: 1, entries: 'a' }, null]) {
      const disk = diskOf(planted);
      const window = await readyWindow(disk);
      await recordOpen(window, 'north', T0);
      await recordOpen(window, 'north', T0 + THROTTLE * 2);
      expect(disk.writes(), JSON.stringify(planted)).toBe(0);
      expect(disk.stored()).toEqual(planted);
    }
  });

  it('does not loop on a conflict beyond what the store does: a rival that always wins is the first try and four more, and a second view within the throttle asks nothing', async () => {
    const swap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'conflict' }));
    const store: PluginData = { subscribe: () => () => undefined, getSnapshot: () => ({ phase: 'ready', value: undefined, revision: '' }), refresh: () => Promise.resolve(), swap };

    await recordOpen(store, 'north', T0);
    expect(swap).toHaveBeenCalledTimes(RETRIES + 1);
    await recordOpen(store, 'north', T0 + MINUTE);
    expect(swap).toHaveBeenCalledTimes(RETRIES + 1);
  });

  it('tells nobody of a write the host refused or could not make, and does not try again within the throttle', async () => {
    const swap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'failed', error: new Error('no answer') }));
    const store: PluginData = { subscribe: () => () => undefined, getSnapshot: () => ({ phase: 'ready', value: undefined, revision: '' }), refresh: () => Promise.resolve(), swap };

    await expect(recordOpen(store, 'north', T0)).resolves.toBeUndefined();
    await recordOpen(store, 'north', T0 + MINUTE);
    expect(swap).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for a document that a size limit refuses, and leaves it as it was', async () => {
    const planted = { version: 1, entries: [{ key: 'old', at: T0 - 3 * THROTTLE }, 'x'.repeat(RECENT_LIMITS.bytes)] };
    const disk = diskOf(planted);
    const window = await readyWindow(disk);

    await recordOpen(window, 'new', T0);
    expect(disk.writes()).toBe(0);
    expect(disk.stored()).toEqual(planted);
  });
});

describe('the page that records', () => {
  /** The context of a page of the plugin: in `north` unless the test says another connection, or none (`undefined`). */
  const context = (page: string, ...connection: [connection?: string]): ContextV1 => ({ plugin: 'the-plugin-id', route: { page, connection: connection.length === 0 ? 'north' : connection[0], params: {} } });
  const flush = () =>
    act(async () => {
      for (let turn = 0; turn < 6; turn += 1) {
        await Promise.resolve();
      }
    });

  it('records the connection it reads, once its store has answered, under the plugin and the key of the document, and a view of another page within the throttle writes nothing more; after the throttle, the next view does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const disk = diskOf();
    world.store = disk.window();
    const { rerender } = renderHook(({ page }: { page: string }) => useRecordOpen(context(page)), { initialProps: { page: 'pods' } });
    expect(world.asked.at(-1)).toEqual({ pluginID: 'the-plugin-id', key: 'recent.v1' });
    expect(disk.writes()).toBe(0);
    await flush();
    expect(disk.writes()).toBe(1);
    expect(entriesOf(disk.stored())).toEqual([{ key: 'north', at: T0 }]);

    // Two minutes of moving about in the cluster: a page after a page. Nothing is written.
    for (const [index, page] of ['deployments', 'nodes', 'services', 'pods'].entries()) {
      vi.setSystemTime(T0 + (index + 1) * 30_000);
      rerender({ page });
      await flush();
    }
    expect(disk.writes()).toBe(1);

    vi.setSystemTime(T0 + THROTTLE - 1);
    rerender({ page: 'jobs' });
    await flush();
    expect(disk.writes()).toBe(1);

    vi.setSystemTime(T0 + THROTTLE);
    rerender({ page: 'cronjobs' });
    await flush();
    expect(disk.writes()).toBe(2);
    expect(entriesOf(disk.stored())).toEqual([{ key: 'north', at: T0 + THROTTLE }]);
  });

  it('records only a connected route and never substitutes a connection for a retired one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const disk = diskOf();
    world.store = disk.window();
    world.phase = 'connecting';
    const { rerender } = renderHook(({ phase }: { phase: string }) => useRecordOpen(context(phase, 'south')), { initialProps: { phase: 'a' } });
    await flush();
    for (const phase of ['disconnected', 'unauthorized', 'error', 'checking'] as const) {
      world.phase = phase;
      rerender({ phase });
      await flush();
    }
    expect(disk.writes()).toBe(0);

    world.phase = 'connected';
    rerender({ phase: 'connected' });
    await flush();
    expect(entriesOf(disk.stored())).toEqual([{ key: 'south', at: T0 }]);

    // An unnamed route records nothing among several connections: the page reads none of them.
    vi.setSystemTime(T0 + THROTTLE);
    renderHook(() => useRecordOpen(context('home', undefined)));
    await flush();
    expect(entriesOf(disk.stored())).toEqual([{ key: 'south', at: T0 }]);
    // Where the plugin has one, it is that one.
    world.connections = [{ id: 'north' }];
    renderHook(() => useRecordOpen(context('home', undefined)));
    await flush();
    expect(entriesOf(disk.stored())).toEqual([{ key: 'north', at: T0 + THROTTLE }, { key: 'south', at: T0 }]);
    vi.setSystemTime(T0 + 2 * THROTTLE);
    renderHook(() => useRecordOpen(context('home', 'gone')));
    await flush();
    expect(entriesOf(disk.stored())[0]).toEqual({ key: 'north', at: T0 + THROTTLE });

    // A plugin that has no connection has none to record.
    world.connections = [];
    vi.setSystemTime(T0 + 4 * THROTTLE);
    renderHook(() => useRecordOpen(context('home', 'north')));
    await flush();
    expect(disk.writes()).toBe(2);
  });

  it('records when the connection comes to be connected, though the page has not moved: a page that is on screen while its connection starts records the open when it is up', async () => {
    const disk = diskOf();
    world.store = disk.window();
    world.phase = 'connecting';
    const page = context('pods');
    const { rerender } = renderHook(() => useRecordOpen(page));
    await flush();
    expect(disk.writes()).toBe(0);

    world.phase = 'connected';
    rerender();
    await flush();
    expect(disk.writes()).toBe(1);
    expect(entriesOf(disk.stored()).map((entry) => entry.key)).toEqual(['north']);
  });

  it('asks once for each view of a page, and not when what another window writes changes the store under a page that is on screen: a page that stays up for hours records when it is shown and when it moves, and never by itself', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const disk = diskOf();
    world.store = disk.window();
    renderHook(() => useRecordOpen(context('pods')));
    await flush();
    expect(disk.writes()).toBe(1);

    // An hour on, another window records another connection. The store changes under this page, whose hold has long run out; nothing here asks.
    vi.setSystemTime(T0 + 6 * THROTTLE);
    const other = await readyWindow(disk);
    await act(async () => {
      await recordOpen(other, 'south', T0 + 6 * THROTTLE);
    });
    await flush();
    expect(disk.writes()).toBe(2);
    expect(entriesOf(disk.stored())).toEqual([{ key: 'south', at: T0 + 6 * THROTTLE }, { key: 'north', at: T0 }]);
  });

  it('subscribes to nothing on a store that has answered, and once to one that has not, however many times that tells it changed: the first answer is the page view\'s one chance, and the subscription is let go of then', async () => {
    const listeners = new Set<() => void>();
    const stops = vi.fn();
    let snapshot: PluginDataSnapshot = { phase: 'loading', value: undefined, revision: '' };
    const swap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'swapped' }));
    const subscribe = vi.fn<PluginData['subscribe']>((listener) => {
      listeners.add(listener);
      return () => {
        stops();
        listeners.delete(listener);
      };
    });
    const tell = () => {
      for (const listener of [...listeners]) {
        listener();
      }
    };
    world.store = { subscribe, getSnapshot: () => snapshot, refresh: () => Promise.resolve(), swap };

    renderHook(() => useRecordOpen(context('pods')));
    await flush();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(swap).not.toHaveBeenCalled();

    // It answers: one record, and the subscription is let go of before the page goes.
    snapshot = { phase: 'ready', value: undefined, revision: '' };
    tell();
    await flush();
    expect(swap).toHaveBeenCalledTimes(1);
    expect(stops).toHaveBeenCalledTimes(1);

    // It changes twice more: nothing is listening.
    snapshot = { phase: 'ready', value: undefined, revision: 'r2' };
    tell();
    tell();
    await flush();
    expect(swap).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    // A store that has answered is not subscribed to at all.
    cleanup();
    const answered = vi.fn<PluginData['subscribe']>(() => () => undefined);
    const answeredSwap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'swapped' }));
    world.store = { subscribe: answered, getSnapshot: () => ({ phase: 'ready', value: undefined, revision: '' }), refresh: () => Promise.resolve(), swap: answeredSwap };
    renderHook(() => useRecordOpen(context('pods', 'south')));
    await flush();
    expect(answered).not.toHaveBeenCalled();
    expect(answeredSwap).toHaveBeenCalledTimes(1);
  });

  it('records nothing where the host has no `pluginData` (a host that predates it), and nothing for a page that is not on screen: the host draws a page that is hidden with its effects stopped, and it records when it comes on screen', async () => {
    renderHook(() => useRecordOpen(context('pods')));
    await flush();
    expect(world.asked).toEqual([]);

    const disk = diskOf();
    world.store = disk.window();
    const page = recorded({ usePage: (given: ContextV1) => given.route.page });
    const Probe = ({ given }: { given: ContextV1 }) => {
      page.usePage(given);
      return null;
    };
    const { rerender } = render(
      <Activity mode="hidden">
        <Probe given={context('pods')} />
      </Activity>,
    );
    await flush();
    expect(disk.writes()).toBe(0);

    rerender(
      <Activity mode="visible">
        <Probe given={context('pods')} />
      </Activity>,
    );
    await flush();
    expect(disk.writes()).toBe(1);
  });

  it('is run by the data hook of every page of a connection and by no page of the landing: a page that has a hook is wrapped, its hook still answers what it did, and a custom page is as it was', () => {
    const list = { kind: 'list', definition: { word: 'list' }, usePage: vi.fn(() => 'view') };
    const custom = { kind: 'custom', Body: () => null };
    const wrapped = recordedEach({ list, custom } as never);

    expect(wrapped.custom).toBe(custom);
    expect(wrapped.list).toMatchObject({ kind: 'list', definition: { word: 'list' } });
    expect((wrapped.list as unknown as typeof list).usePage).not.toBe(list.usePage);
    const view = renderHook(() => (wrapped.list as unknown as typeof list).usePage(context('pods')));
    expect(view.result.current).toBe('view');
  });
});

describe('what the pages read', () => {
  it('answers when each connection was last opened, newest first, follows what another window records with no reload, and answers nothing where the host has no `pluginData` or the caller is not enabled (and then asks the host for nothing)', async () => {
    expect(renderHook(() => useRecent('kubernetes')).result.current).toBeUndefined();

    const disk = diskOf({ version: 1, entries: [{ key: 'south', at: 200 }, { key: 'north', at: 300 }] });
    world.store = disk.window();
    expect(renderHook(() => useRecent('kubernetes', false)).result.current).toBeUndefined();
    expect(world.asked).toEqual([]);

    const { result } = renderHook(() => useRecent('kubernetes'));
    expect(result.current?.size).toBe(0);
    await act(async () => {
      await Promise.resolve();
    });
    expect([...(result.current ?? [])]).toEqual([['north', 300], ['south', 200]]);

    const other = await readyWindow(disk);
    await act(async () => {
      await recordOpen(other, 'east', 500);
    });
    expect([...(result.current ?? [])]).toEqual([['east', 500], ['north', 300], ['south', 200]]);

    await act(async () => {
      disk.plant({ version: 2, entries: [] });
      await Promise.resolve();
    });
    expect(result.current?.size).toBe(0);
    expect(RECENT_KEY).toBe('recent.v1');
  });
});
