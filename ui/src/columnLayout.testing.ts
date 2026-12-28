import type { DataTableLayout } from '@omniviewdev/kit';
import type { ColumnLayoutSnapshotV1, ColumnLayoutsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';

// Test support only: nothing in the data layer imports this file. A stand-in for the host's store of the columns a person chose (`context.columns`), as far as a page reads it, and made the way the host's is: one snapshot object for each scope, the same one
// until THAT scope's choice or whether a choice can be kept changes; a choice is applied in the call of the writer, before it returns; the first read is out until `answer`, and a read that `fail`s leaves the lists unread and unwritable.

/** What the host's first read has come to: still out, answered, or failed (what the host holds cannot be read). */
export type Phase = 'waiting' | 'ready' | 'failed';

export type FakeColumns = {
  readonly host: ColumnLayoutsHostV1;
  /** What the pages told the writer of each scope, in order. */
  readonly written: Array<{ readonly scope: string; readonly layout: DataTableLayout }>;
  /** What the store shows for a scope now. */
  readonly held: (scope: string) => DataTableLayout | undefined;
  /** The host's first read arrives. */
  readonly answer: () => void;
  /** The host's read fails, or what it holds is a document this build cannot read. */
  readonly fail: () => void;
  /** Another window changed the list of a scope and the host kept it (`undefined` takes it out). */
  readonly remote: (scope: string, layout: DataTableLayout | undefined) => void;
  /** How many listeners follow the store. */
  readonly followers: () => number;
};

/** A layout that says nothing is no list: the host takes the scope out of its document. */
const silent = ({ order, hidden, widths }: DataTableLayout): boolean => (order?.length ?? 0) === 0 && (hidden?.length ?? 0) === 0 && Object.keys(widths ?? {}).length === 0;

export function fakeColumns(start: Readonly<Record<string, DataTableLayout>> = {}, first: Phase = 'ready'): FakeColumns {
  const layouts = new Map(Object.entries(start));
  const listeners = new Set<() => void>();
  const cache = new Map<string, ColumnLayoutSnapshotV1>();
  const writers = new Map<string, (next: DataTableLayout) => void>();
  const written: Array<{ readonly scope: string; readonly layout: DataTableLayout }> = [];
  let phase = first;
  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const snapshot = (scope: string): ColumnLayoutSnapshotV1 => {
    const layout = phase === 'ready' ? layouts.get(scope) : undefined;
    const writable = phase === 'ready';
    const cached = cache.get(scope);
    if (cached !== undefined && cached.layout === layout && cached.writable === writable) {
      return cached;
    }

    const state = { layout, writable };
    cache.set(scope, state);
    return state;
  };

  const host: ColumnLayoutsHostV1 = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot,
    waiting: () => phase === 'waiting',
    unreadable: () => phase === 'failed',
    writer: (scope) => {
      let writer = writers.get(scope);
      if (writer === undefined) {
        writer = (next) => {
          if (phase !== 'ready') {
            return;
          }

          written.push({ scope, layout: next });
          if (silent(next)) {
            layouts.delete(scope);
          } else {
            layouts.set(scope, next);
          }

          notify();
        };

        writers.set(scope, writer);
      }

      return writer;
    },
  };
  return {
    host,
    written,
    held: (scope) => layouts.get(scope),
    answer: () => {
      phase = 'ready';
      notify();
    },
    fail: () => {
      phase = 'failed';
      notify();
    },
    remote: (scope, layout) => {
      if (layout === undefined) {
        layouts.delete(scope);
      } else {
        layouts.set(scope, layout);
      }

      notify();
    },
    followers: () => listeners.size,
  };
}
