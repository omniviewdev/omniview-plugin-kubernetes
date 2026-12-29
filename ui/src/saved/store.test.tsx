import type * as runtime from '@omniviewdev/runtime/ui/v2';
import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readDocument } from './document';
import { CHANGED, changeIn, reset, RETRIES, SENTENCES, storeOf, useAnswered, useStored, type Kind } from './store';

// The engine over a kind of document that nobody in the plugin keeps: a list of words, at most four of them.

const host = vi.hoisted(() => ({ stores: undefined as Record<string, PluginData> | undefined }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  // A host that predates `pluginData` leaves the name out of the entry.
  get pluginData() {
    const { stores } = host;
    return stores && (({ pluginID, key }: { pluginID: string; key: string }) => stores[`${pluginID} ${key}`]);
  },
}));
beforeEach(() => {
  host.stores = undefined;
});

type Words = { readonly words: readonly unknown[]; readonly carried: Readonly<Record<string, unknown>> };
const words: Kind<Words> = {
  admit: (value) => {
    const read = readDocument(value, 'words', 1);
    return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? { words: [], carried: {} } : { words: read.held, carried: read.carried } };
  },
  written: ({ words: list, carried }) => ({ ...carried, version: 1, words: list }),
  refusal: (before, after) => (after.words.length > 4 && after.words.length > before.words.length ? 'Too many words' : undefined),
  unreadable: { newer: 'Newer words', malformed: 'Broken words' },
  tooLarge: 'Words too large',
};
const say =
  (word: string) =>
  (current: Words): Words => ({ ...current, words: [...current.words, word] });

/** What the host holds of one key, and the windows over it: each writes by compare-and-swap, and reads again only when a write lost or when it is asked to. */
function keyOf(first: unknown) {
  const held = { value: first, revision: 0, swaps: 0, open: 0, most: 0 };
  const window = (): PluginData => {
    const listeners = new Set<() => void>();
    const read = (): PluginDataSnapshot => ({ phase: 'ready', value: held.value, revision: String(held.revision) });
    let snapshot = read();
    const refresh = async () => {
      await Promise.resolve();
      snapshot = read();
      for (const listener of listeners) {
        listener();
      }
    };
    return {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      refresh,
      swap: async (revision, value) => {
        held.swaps += 1;
        held.open += 1;
        held.most = Math.max(held.most, held.open);
        await Promise.resolve();
        const won = revision === String(held.revision);
        if (won) {
          held.value = value;
          held.revision += 1;
        }

        await refresh();
        held.open -= 1;
        return { kind: won ? 'swapped' : 'conflict' };
      },
    };
  };
  return { held, window };
}

/** A store that does not change by itself and answers each swap the same. */
const fixed = (snapshot: PluginDataSnapshot, answer: Awaited<ReturnType<PluginData['swap']>> = { kind: 'swapped' }) => {
  const listeners = new Set<() => void>();
  let now = snapshot;
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => now,
    refresh: vi.fn<PluginData['refresh']>(() => Promise.resolve()),
    swap: vi.fn<PluginData['swap']>(() => Promise.resolve(answer)),
    listeners,
    become: (next: PluginDataSnapshot) => {
      now = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
};
const LOADING: PluginDataSnapshot = { phase: 'loading', value: undefined, revision: '' };
const FAILED: PluginDataSnapshot = { phase: 'error', value: undefined, revision: '' };
const READY: PluginDataSnapshot = { phase: 'ready', value: { version: 1, words: ['kept'] }, revision: 'r' };

describe('changeIn', () => {
  it('makes a change again on what another window saved, and keeps the members that nobody here knows', async () => {
    const { held, window } = keyOf({ version: 1, words: ['a', 7], later: { x: 1 } });
    const [one, two] = [window(), window()];
    expect(await Promise.all([changeIn(one, words, say('b')), changeIn(two, words, say('c'))])).toEqual([undefined, undefined]);
    expect(held.value).toEqual({ version: 1, words: ['a', 7, 'b', 'c'], later: { x: 1 } });
    expect(held.swaps).toBe(3);
  });

  it('makes the changes of one window one after the other, in their order, whatever kind of document asks', async () => {
    const { held, window } = keyOf(undefined);
    const store = window();
    await Promise.all([changeIn(store, words, say('a')), changeIn(store, { ...words }, say('b')), changeIn(store, words, say('c'))]);
    expect(held).toMatchObject({ value: { version: 1, words: ['a', 'b', 'c'] }, swaps: 3, most: 1 });
  });

  it('goes on after a change that threw', async () => {
    const { held, window } = keyOf(undefined);
    const store = window();
    const thrown = changeIn(store, words, () => {
      throw new Error('boom');
    });
    const next = changeIn(store, words, say('a'));
    await expect(thrown).rejects.toThrow('boom');
    expect(await next).toBeUndefined();
    expect(held.value).toEqual({ version: 1, words: ['a'] });
  });

  it('gives up after the first try and four more', async () => {
    const store = fixed(READY, { kind: 'conflict' });
    expect(await changeIn(store, words, say('a'))).toBe(SENTENCES.busy);
    expect(RETRIES).toBe(4);
    expect(store.swap).toHaveBeenCalledTimes(5);
  });

  it('writes nothing over a document that is newer or damaged, past a limit, or when there is nothing to change', async () => {
    for (const [value, operation, sentence] of [
      [{ version: 2, words: [] }, say('a'), 'Newer words'],
      [{ version: 1, words: 'a' }, say('a'), 'Broken words'],
      [{ version: 1, words: ['a', 'b', 'c', 'd'] }, say('e'), 'Too many words'],
      [{ version: 1, words: [] }, () => 'Why not', 'Why not'],
      [{ version: 1, words: [] }, (current: Words) => current, undefined],
    ] as const) {
      const store = fixed({ ...READY, value });
      expect(await changeIn(store, words, operation)).toBe(sentence);
      expect(store.swap).not.toHaveBeenCalled();
    }
  });

  it('says why the host did not take it', async () => {
    for (const [answer, sentence] of [
      [{ kind: 'refused', reason: 'too-large' }, 'Words too large'],
      [{ kind: 'refused', reason: 'not-json' }, SENTENCES.unsaved],
      [{ kind: 'failed', error: new Error('no answer') }, SENTENCES.unsaved],
    ] as const) {
      expect(await changeIn(fixed(READY, answer), words, say('a'))).toBe(sentence);
    }
  });

  it('reads once more what was not read, and changes nothing when that does not help', async () => {
    for (const [snapshot, sentence] of [[LOADING, SENTENCES.reading], [FAILED, SENTENCES.unread]] as const) {
      const store = fixed(snapshot);
      expect(await changeIn(store, words, say('a'))).toBe(sentence);
      expect(store.refresh).toHaveBeenCalledTimes(1);
      expect(store.swap).not.toHaveBeenCalled();
    }
  });
});

describe('reset', () => {
  it('replaces only what the person was shown', async () => {
    const { held, window } = keyOf('broken');
    const [shown, other] = [window(), window()];
    await other.swap('0', { version: 1, words: ['new'] });
    expect(await reset(shown, '0', { version: 1, words: [] })).toBe(CHANGED);
    expect(held.value).toEqual({ version: 1, words: ['new'] });
    expect(await reset(shown, '1', { version: 1, words: [] })).toBeUndefined();
    expect(held.value).toEqual({ version: 1, words: [] });
    expect(await reset(fixed(READY, { kind: 'failed', error: new Error('no answer') }), 'r', {})).toBe(SENTENCES.unsaved);
  });
});

describe('the hooks', () => {
  it('have no store, and wait for nothing, on a host that keeps no saved data', () => {
    expect(storeOf('p', 'words.v1')).toBeUndefined();
    expect(renderHook(() => useStored('p', 'words.v1')).result.current).toEqual({ store: undefined, snapshot: LOADING });
    expect(renderHook(() => useAnswered('p', ['words.v1'])).result.current).toBe(true);
  });

  it('follow the store of the plugin and the key, and none while they are not enabled', () => {
    const store = fixed(READY);
    host.stores = { 'p words.v1': store };
    const { result, rerender } = renderHook(({ enabled }) => useStored('p', 'words.v1', enabled), { initialProps: { enabled: false } });
    expect(result.current).toEqual({ store: undefined, snapshot: LOADING });
    expect(store.listeners.size).toBe(0);
    rerender({ enabled: true });
    expect(result.current).toEqual({ store, snapshot: READY });
    act(() => { store.become(FAILED); });
    expect(result.current.snapshot).toBe(FAILED);
  });

  it('say that all is answered once every key is, with a value or with a failure', () => {
    const [one, two] = [fixed(LOADING), fixed(LOADING)];
    host.stores = { 'p one': one, 'p two': two };
    const keys = ['one', 'two'];
    const { result, unmount } = renderHook(() => useAnswered('p', keys));
    expect(result.current).toBe(false);
    act(() => { one.become(READY); });
    expect(result.current).toBe(false);
    act(() => { two.become(FAILED); });
    expect(result.current).toBe(true);
    unmount();
    expect(one.listeners.size + two.listeners.size).toBe(0);
  });
});
