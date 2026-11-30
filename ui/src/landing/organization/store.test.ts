import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { admit, LIMITS, pin, UNREADABLE } from './schema';
import { change, RETRIES, SENTENCES, useOrganization } from './store';
import { diskOf, type Disk } from './testing';

// How an organization is read and written over the host's saved data: the store of the runtime is a stand-in with the host's own rules (one disk, revisions, compare-and-swap, windows told of a write a moment after it).

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined, asked: [] as Array<{ pluginID: string; key: string }> }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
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

describe('change', () => {
  it('ends with both pinned when two windows pin different connections at the same moment: the one that lost the race applies its operation again to what won it, and does not send the document it had read', async () => {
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

  it('never writes over a document it cannot read, whether it was like that at the start or turned so in the middle of a retry: a later version, one that is not what this version writes, a stored null', async () => {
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

  it('says one sentence when the host refuses the value or fails, when the document was not read, and when it would pass 256 KiB (and then asks the host nothing), and writes nothing when there is nothing to change', async () => {
    const swap = vi.fn<PluginData['swap']>();
    const answering = (phase: 'ready' | 'loading' | 'error', value: unknown = { version: 1, pins: ['kept'] }): PluginData => ({
      subscribe: () => () => undefined,
      getSnapshot: () => ({ phase, value, revision: 'rev-0' }),
      refresh: () => Promise.resolve(),
      swap,
    });

    swap.mockResolvedValueOnce({ kind: 'refused', reason: 'too-large' });
    expect(await change(answering('ready'), pin('a'))).toBe(SENTENCES.large);
    swap.mockResolvedValueOnce({ kind: 'refused', reason: 'not-json' });
    expect(await change(answering('ready'), pin('a'))).toBe(SENTENCES.unsaved);
    swap.mockResolvedValueOnce({ kind: 'failed', error: new Error('no answer') });
    expect(await change(answering('ready'), pin('a'))).toBe(SENTENCES.unsaved);
    expect(swap).toHaveBeenCalledTimes(3);

    swap.mockClear();
    expect(await change(answering('loading', undefined), pin('a'))).toBe(SENTENCES.unread);
    expect(await change(answering('error'), pin('a'))).toBe(SENTENCES.unread);
    expect(await change(answering('ready', { version: 1, pins: ['kept'], filler: 'x'.repeat(LIMITS.bytes) }), pin('a'))).toBe(SENTENCES.large);
    expect(await change(answering('ready'), pin('kept'))).toBeUndefined();
    expect(await change(answering('ready'), () => 'No.')).toBe('No.');
    expect(swap).not.toHaveBeenCalled();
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
    expect(result.current).toMatchObject({ pins: [], sentence: undefined });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toMatchObject({ pins: ['b', 'a'], sentence: undefined });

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
    expect(result.current).toMatchObject({ pins: [], sentence: UNREADABLE.newer });
  });

  it('says one sentence while the host cannot answer, and keeps what it last read', () => {
    // A store gives the same snapshot object until it changes.
    const snapshot = { phase: 'error', value: { version: 1, pins: ['a'] }, revision: 'rev-0' } as const;
    host.store = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      refresh: () => Promise.resolve(),
      swap: () => Promise.resolve({ kind: 'failed', error: new Error('no answer') }),
    };
    expect(renderHook(() => useOrganization('kubernetes')).result.current).toMatchObject({ pins: ['a'], sentence: SENTENCES.unread });
  });
});
