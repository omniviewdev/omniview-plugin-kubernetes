import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CHANGED, RETRIES, reset, SENTENCES } from '../../saved/store';

import { recordOpen } from './recent';
import { admit, LIMITS, pin, REFUSED, UNREADABLE, unpin } from './schema';
import { change, useOrganization } from './store';
import { diskOf, type Disk } from './testing';

// How an organization is read and written over the host's saved data: the store of the runtime is a stand-in with the host's own rules (one disk, revisions, compare-and-swap, windows told of a write a moment after it).

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined, asked: [] as Array<{ pluginID: string; key: string }> }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    // A host that predates `pluginData` leaves the name out of the entry.
    get pluginData() {
      return host.store === undefined
        ? undefined
        : (options: { pluginID: string; key: string }) => {
            host.asked.push(options);
            return host.store;
          };
    },
  };
});

// Every file of the plugin, as text: the rule that only `change` swaps is held to them.
const sources = import.meta.glob<string>('../../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });

/** Two windows over one disk, each having read it. */
async function twoWindows(disk: Disk) {
  const windows = [disk.window(), disk.window()] as const;
  for (const window of windows) {
    window.subscribe(() => undefined);
    await window.refresh();
  }

  return windows;
}

/** The pins a written document says: read as the store reads what it holds. */
const pinsOf = (document: unknown): readonly string[] => {
  const admitted = admit(document);
  return admitted.kind === 'ready' ? admitted.organization.pins : [];
};

/** A store that answers every swap with `conflict` while another writer pins one more connection each time, as a rival that always wins the race would. */
function rival() {
  let rivals = 0;
  const swap = vi.fn<PluginData['swap']>(() => {
    rivals += 1;
    return Promise.resolve({ kind: 'conflict' });
  });
  const store: PluginData = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ phase: 'ready', value: { version: 1, pins: Array.from({ length: rivals }, (_, index) => `rival-${String(index)}`) }, revision: `rev-${String(rivals)}` }),
    refresh: () => Promise.resolve(),
    swap,
  };
  return { store, swap };
}

/** A store that holds `first` until it is read again, and then `after`. */
function reading(first: PluginDataSnapshot, after: PluginDataSnapshot) {
  let snapshot = first;
  const refresh = vi.fn<PluginData['refresh']>(() => {
    snapshot = after;
    return Promise.resolve();
  });
  const swap = vi.fn<PluginData['swap']>(() => Promise.resolve({ kind: 'swapped' }));
  const store: PluginData = { subscribe: () => () => undefined, getSnapshot: () => snapshot, refresh, swap };
  return { store, refresh, swap };
}

describe('change', () => {
  it('ends with both pinned when two windows pin different connections at the same moment: the one that lost the race applies its operation again to what won, and does not send the document it had read', async () => {
    const disk = diskOf({ version: 1, pins: ['first'], folders: [{ id: 'f' }] });
    const [a, b] = await twoWindows(disk);

    expect(await Promise.all([change(a, pin('north')), change(b, pin('south'))])).toEqual([undefined, undefined]);
    // Both pins, in the order the writes landed, and what the build has no meaning for is as it was.
    expect(disk.stored()).toEqual({ version: 1, pins: ['first', 'north', 'south'], folders: [{ id: 'f' }] });
    expect(disk.writes()).toBe(2);

    // The same connection pinned in both at the same moment is pinned once, and written once: the second finds it there.
    const same = diskOf();
    const [c, d] = await twoWindows(same);
    expect(await Promise.all([change(c, pin('north')), change(d, pin('north'))])).toEqual([undefined, undefined]);
    expect(same.stored()).toEqual({ version: 1, pins: ['north'] });
    expect(same.writes()).toBe(1);
  });

  it('applies the changes of one window in the order they were made, though they are all made at once: twelve started together are all stored in order, with nothing to retry and nothing told', async () => {
    const disk = diskOf();
    const [window] = await twoWindows(disk);
    const connections = Array.from({ length: 12 }, (_, index) => `connection-${String(index).padStart(2, '0')}`);

    expect(await Promise.all(connections.map((key) => change(window, pin(key))))).toEqual(connections.map(() => undefined));
    expect(disk.stored()).toEqual({ version: 1, pins: connections });
    expect(disk.writes()).toBe(12);
    expect(disk.conflicts()).toBe(0);

    // A change that depends on the one before it sees it: pinned and then unpinned, started together, is not pinned.
    expect(await Promise.all([change(window, pin('x')), change(window, unpin('x')), change(window, pin('y'))])).toEqual([undefined, undefined, undefined]);
    expect(pinsOf(disk.stored())).toEqual([...connections, 'y']);
  });

  it('is made again at most four times on a rival that always wins, each time on the document as it is then, and then says one sentence and writes nothing more', async () => {
    const { store, swap } = rival();

    expect(await change(store, pin('mine'))).toBe(SENTENCES.busy);
    expect(RETRIES).toBe(4);
    // The first try and four more, each on the revision that was read and the pins that were there then, never on the first document again.
    expect(swap.mock.calls.map(([revision, document]) => [revision, pinsOf(document)])).toEqual([
      ['rev-0', ['mine']],
      ['rev-1', ['rival-0', 'mine']],
      ['rev-2', ['rival-0', 'rival-1', 'mine']],
      ['rev-3', ['rival-0', 'rival-1', 'rival-2', 'mine']],
      ['rev-4', ['rival-0', 'rival-1', 'rival-2', 'rival-3', 'mine']],
    ]);
  });

  it('never writes over a document it cannot read, whether it was like that at the start or turned so in the middle of a retry: a later version, one that is not the shape of this version, a stored null', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, pins: ['a'], folders: [{ id: 'later' }] }, UNREADABLE.newer],
      [{ version: 1, pins: 'a' }, UNREADABLE.malformed],
      [null, UNREADABLE.malformed],
    ] as const) {
      const disk = diskOf(stored);
      const [window] = await twoWindows(disk);
      expect(await change(window, pin('north'))).toBe(sentence);
      expect(disk.stored()).toEqual(stored);
      expect(disk.writes()).toBe(0);
    }

    // A window that read an organization, and then a newer version wrote the document: its write loses the race, reads again, finds a document it does not read and leaves it.
    const disk = diskOf({ version: 1, pins: [] });
    const [window] = await twoWindows(disk);
    const later = { version: 2, pins: ['a'] };
    disk.plant(later);
    expect(await change(window, pin('north'))).toBe(UNREADABLE.newer);
    expect(disk.stored()).toEqual(later);
    expect(disk.writes()).toBe(1);
  });

  it('reads a document past a limit as it is and lets it be unpinned out of: what makes it smaller is written, what makes it larger is refused with one sentence and is not written', async () => {
    const gone = Array.from({ length: LIMITS.pins + 100 }, (_, index) => `gone-${String(index)}`);
    const past = diskOf({ version: 1, pins: [...gone, 'a'], folders: [{ id: 'later' }] });
    const [window] = await twoWindows(past);
    expect(await change(window, pin('b'))).toBe(REFUSED.pins);
    expect(past.writes()).toBe(0);
    expect(await change(window, unpin('a'))).toBeUndefined();
    expect(past.stored()).toEqual({ version: 1, pins: gone, folders: [{ id: 'later' }] });

    // Past the size in bytes, as a build that adds members to version 1 may leave it.
    const big = diskOf({ version: 1, pins: ['a', 'b'], filler: 'x'.repeat(LIMITS.bytes) });
    const [large] = await twoWindows(big);
    expect(await change(large, pin('c'))).toBe(REFUSED.bytes);
    expect(big.writes()).toBe(0);
    expect(await change(large, unpin('a'))).toBeUndefined();
    expect(big.stored()).toEqual({ version: 1, pins: ['b'], filler: 'x'.repeat(LIMITS.bytes) });

    // A key longer than a writer may write is a pin like another when it is read, and it is unpinned by its key.
    const long = 'k'.repeat(LIMITS.key * 2);
    const keyed = diskOf({ version: 1, pins: [long, 'a'] });
    const [reader] = await twoWindows(keyed);
    expect(await change(reader, unpin(long))).toBeUndefined();
    expect(keyed.stored()).toEqual({ version: 1, pins: ['a'] });
  });

  it('says one sentence when the host refuses the value or fails, and when what it would write is too large to add to (and then asks the host nothing); nothing is written when there is nothing to change, and an operation that says why not is believed', async () => {
    const swap = vi.fn<PluginData['swap']>();
    const answering = (value: unknown = { version: 1, pins: ['kept'] }): PluginData => ({
      subscribe: () => () => undefined,
      getSnapshot: () => ({ phase: 'ready', value, revision: 'rev-0' }),
      refresh: () => Promise.resolve(),
      swap,
    });

    swap.mockResolvedValueOnce({ kind: 'refused', reason: 'too-large' });
    expect(await change(answering(), pin('a'))).toBe(REFUSED.bytes);
    swap.mockResolvedValueOnce({ kind: 'refused', reason: 'not-json' });
    expect(await change(answering(), pin('a'))).toBe(SENTENCES.unsaved);
    swap.mockResolvedValueOnce({ kind: 'failed', error: new Error('no answer') });
    expect(await change(answering(), pin('a'))).toBe(SENTENCES.unsaved);
    expect(swap).toHaveBeenCalledTimes(3);

    swap.mockClear();
    expect(await change(answering({ version: 1, pins: ['kept'], filler: 'x'.repeat(LIMITS.bytes) }), pin('a'))).toBe(REFUSED.bytes);
    expect(await change(answering(), pin('kept'))).toBeUndefined();
    expect(await change(answering(), () => 'No.')).toBe('No.');
    expect(swap).not.toHaveBeenCalled();
  });

  it('reads once more before it changes what has not been read: a store that has not answered its first read, or whose last read failed, is refreshed (once), and the change is made on what that read answered', async () => {
    const ok = { phase: 'ready', value: { version: 1, pins: ['kept'] }, revision: 'rev-1' } as const;
    for (const first of [
      { phase: 'loading', value: undefined, revision: '' },
      { phase: 'error', value: undefined, revision: '' },
    ] as const) {
      const { store, refresh, swap } = reading(first, ok);
      expect(await change(store, pin('a'))).toBeUndefined();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(swap).toHaveBeenCalledWith('rev-1', { version: 1, pins: ['kept', 'a'] });
    }

    // A store that is ready is not read again first.
    const settled = reading(ok, ok);
    expect(await change(settled.store, pin('a'))).toBeUndefined();
    expect(settled.refresh).not.toHaveBeenCalled();
  });

  it('says one sentence when the read it makes does not answer either, and never that it could not be read while it is still being read', async () => {
    const error = { phase: 'error', value: undefined, revision: '' } as const;
    const loading = { phase: 'loading', value: undefined, revision: '' } as const;

    const failed = reading(error, error);
    expect(await change(failed.store, pin('a'))).toBe(SENTENCES.unread);
    expect(failed.refresh).toHaveBeenCalledTimes(1);
    expect(failed.swap).not.toHaveBeenCalled();

    const waiting = reading(loading, loading);
    expect(await change(waiting.store, pin('a'))).toBe(SENTENCES.reading);
    expect(SENTENCES.reading).not.toMatch(/cannot be read/);
    expect(waiting.swap).not.toHaveBeenCalled();
  });

  it('goes on with the changes after one that threw, and the one that threw is told to whoever asked', async () => {
    const disk = diskOf();
    const [window] = await twoWindows(disk);
    const boom = () => {
      throw new Error('boom');
    };

    const [thrown, next] = await Promise.allSettled([change(window, boom), change(window, pin('a'))]);
    expect(thrown.status).toBe('rejected');
    expect(next).toEqual({ status: 'fulfilled', value: undefined });
    expect(pinsOf(disk.stored())).toEqual(['a']);
  });

  it('is the only place that writes: no other file of the plugin swaps the saved data', () => {
    const writers = Object.entries(sources)
      .filter(([file, text]) => !/\.test\.|\/testing\.ts$/.test(file) && /\.swap\(/.test(text))
      .map(([file]) => file);
    expect(writers).toEqual(['../../saved/store.ts']);
  });

  it('keeps one line of changes for each store: a write of another key that never answers does not hold a pin back', async () => {
    const stuck: PluginData = { subscribe: () => () => undefined, getSnapshot: () => ({ phase: 'ready', value: undefined, revision: '' }), refresh: () => Promise.resolve(), swap: () => new Promise(() => undefined) };
    void recordOpen(stuck, 'north', 1);
    const disk = diskOf();
    const [window] = await twoWindows(disk);

    expect(await change(window, pin('a'))).toBeUndefined();
    expect(pinsOf(disk.stored())).toEqual(['a']);
  });

  it('resets a document it cannot read by swapping the empty one it is given over the revision the person was shown, and only over it: what another window saved since is never lost, and a second try on the stale revision is told so', async () => {
    const disk = diskOf({ version: 1, pins: 'broken' });
    const [shown, other] = await twoWindows(disk);
    const { revision } = shown.getSnapshot();
    await other.swap(revision, { version: 1, pins: ['kept'] });
    expect(await reset(shown, revision, { version: 1, pins: [] })).toBe(CHANGED);
    expect(disk.stored()).toEqual({ version: 1, pins: ['kept'] });
    expect(await reset(shown, shown.getSnapshot().revision, { version: 1, pins: [] })).toBeUndefined();
    expect(disk.stored()).toEqual({ version: 1, pins: [] });
  });
});

describe('useOrganization', () => {
  it('answers nothing where the host has no `pluginData`, so that the pages draw no control of the organization', () => {
    host.store = undefined;
    expect(renderHook(() => useOrganization('kubernetes')).result.current).toBeUndefined();
  });

  it('answers the pins that are stored, in their order, follows a change another window makes, and writes through `change`; a document it cannot read is no pin and one sentence', async () => {
    const disk = diskOf({ version: 1, pins: ['b', 'a'] });
    host.store = disk.window();
    host.asked = [];
    const { result } = renderHook(() => useOrganization('the-plugin-id'));
    // It is the plugin the page is of that is asked for, under the key of the document.
    expect(host.asked.at(-1)).toEqual({ pluginID: 'the-plugin-id', key: 'organization.v1' });
    // Nothing is known until the first read answers.
    expect(result.current).toMatchObject({ pins: [], sentence: undefined, locked: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toMatchObject({ pins: ['b', 'a'], sentence: undefined, locked: false });

    await act(async () => {
      expect(await result.current?.change(pin('c'))).toBeUndefined();
    });
    expect(result.current?.pins).toEqual(['b', 'a', 'c']);
    // Another window's write is followed with no reload.
    const other = disk.window();
    other.subscribe(() => undefined);
    await act(async () => {
      await other.refresh();
      await other.swap(other.getSnapshot().revision, { version: 1, pins: ['b', 'a', 'c', 'd'] });
    });
    expect(result.current?.pins).toEqual(['b', 'a', 'c', 'd']);

    await act(async () => {
      disk.plant({ version: 2, pins: ['z'] });
      await Promise.resolve();
    });
    expect(result.current).toMatchObject({ pins: [], sentence: UNREADABLE.newer, locked: true });
  });

  it('says one sentence while the host cannot read the key, with the pins it last read, and does not lock: a change reads the key again first', () => {
    // A store gives the same snapshot object until it changes.
    const snapshot = { phase: 'error', value: { version: 1, pins: ['a'] }, revision: 'rev-0' } as const;
    host.store = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      refresh: () => Promise.resolve(),
      swap: () => Promise.resolve({ kind: 'failed', error: new Error('no answer') }),
    };
    expect(renderHook(() => useOrganization('kubernetes')).result.current).toMatchObject({ pins: ['a'], sentence: SENTENCES.unread, locked: false });
  });

  it('says nothing while the first read has not answered: no sentence, no lock, no pin', () => {
    const snapshot = { phase: 'loading', value: undefined, revision: '' } as const;
    host.store = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      refresh: () => new Promise<void>(() => undefined),
      swap: () => Promise.resolve({ kind: 'swapped' }),
    };
    expect(renderHook(() => useOrganization('kubernetes')).result.current).toMatchObject({ pins: [], sentence: undefined, locked: false });
  });
});
