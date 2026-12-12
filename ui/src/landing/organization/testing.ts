import type { PluginData, PluginDataSnapshot } from '@omniviewdev/runtime/ui/v2';
import { act } from '@testing-library/react';

// Test support only: nothing in the product imports this file. The host's saved data of ONE key as a test holds it: the stored value and the revision that names it (the host's data service), and any number of WINDOWS over it,
// each a store of the runtime's `pluginData` kind that has its own snapshot, reads the disk when it is first subscribed and when it is told of a write (the host's `plugin/data/changed`, which arrives a moment after the write
// and never with it), and writes by compare-and-swap. So a window that has not yet been told still holds the revision it read, and a write over it is a `conflict`, as on a real host.

export type Disk = {
  /** A window over the disk: a store with a snapshot of its own. */
  readonly window: () => PluginData;
  /** What the host holds now. */
  readonly stored: () => unknown;
  /** How many writes landed. */
  readonly writes: () => number;
  /** How many writes lost the race: swaps made on a revision that was no longer the host's. */
  readonly conflicts: () => number;
  /** A write that no window made (the person's other tool, a newer version of the plugin): every window is told. */
  readonly plant: (next: unknown) => void;
};

export function diskOf(first?: unknown): Disk {
  let value: unknown = first === undefined ? undefined : structuredClone(first);
  let revision = first === undefined ? '' : 'rev-0';
  let writes = 0;
  let conflicts = 0;
  const reads = new Set<() => Promise<void>>();

  const write = (next: unknown): void => {
    value = structuredClone(next);
    writes += 1;
    revision = `rev-${String(writes)}`;
  };
  const tell = (): void => {
    for (const read of reads) {
      queueMicrotask(() => void read());
    }
  };

  const window = (): PluginData => {
    let snapshot: PluginDataSnapshot = { phase: 'loading', value: undefined, revision: '' };
    const listeners = new Set<() => void>();
    // A read is answered a moment after it is asked, as the host's is.
    const refresh = async (): Promise<void> => {
      await Promise.resolve();
      if (snapshot.phase !== 'ready' || snapshot.revision !== revision) {
        snapshot = { phase: 'ready', value: structuredClone(value), revision };
        for (const listener of [...listeners]) {
          listener();
        }
      }
    };
    reads.add(refresh);
    return {
      subscribe: (listener) => {
        listeners.add(listener);
        if (listeners.size === 1) {
          void refresh();
        }

        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      refresh,
      swap: async (expected, next) => {
        const swapped = expected === revision;
        if (swapped) {
          write(next);
          tell();
        } else {
          conflicts += 1;
        }

        await refresh();
        return swapped ? { kind: 'swapped' } : { kind: 'conflict' };
      },
    };
  };

  return {
    window,
    stored: () => structuredClone(value),
    writes: () => writes,
    conflicts: () => conflicts,
    plant: (next) => {
      write(next);
      tell();
    },
  };
}

/** What the host answers comes a moment after a page asks (the first read of the saved data, every write): lets it, inside `act`. */
export const settle = (): Promise<void> =>
  act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  });
