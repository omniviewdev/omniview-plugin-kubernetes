import type { DataTableLayout } from '@omniviewdev/kit';
import type { ColumnLayoutSnapshotV1, ColumnLayoutsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';

// Test support only: nothing in the data layer imports this file. A stand-in for the host's store of the columns a person chose (`context.columns`), as far as a page reads it, and made the way the host's is: one snapshot object for each scope, the same one
// until THAT scope's choice or whether a choice can be kept changes; a choice is applied in the call of the writer, before it returns; the first read is out until `answer`, and a read that `fail`s leaves the lists unread and unwritable.
//
// A choice is SHOWN at once and KEPT later, as the host's is (it writes once for each burst of choices, 300 ms after the last, and when the page is hidden): until `flush` says that time has passed, what was chosen is only in this window, and `restart` is a
// window that starts again over what the host kept, which is none of it. A page cannot tell the two apart (the snapshot is the same object either way), and nothing it is handed says when a choice is kept.

/** What the host's first read has come to: still out, answered, or failed (what the host holds cannot be read). */
export type Phase = 'waiting' | 'ready' | 'failed';

export type FakeColumns = {
  readonly host: ColumnLayoutsHostV1;
  /** What the pages told the writer of each scope, in order. */
  readonly written: Array<{ readonly scope: string; readonly layout: DataTableLayout }>;
  /** What the store shows for a scope now: what the host kept, and what was chosen and is not kept yet. */
  readonly held: (scope: string) => DataTableLayout | undefined;
  /** What the host has kept for a scope: what a window that starts again would read. */
  readonly saved: (scope: string) => DataTableLayout | undefined;
  /** The host's write delay passes, or the page is hidden: what was chosen is kept. */
  readonly flush: () => void;
  /** The window starts again: a store over what the host kept, and nothing of what it did not. */
  readonly restart: (first?: Phase) => FakeColumns;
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
  const kept = new Map(Object.entries(start));
  // What was chosen and is not kept yet, by scope: the list to show (`null`: the scope's list taken out).
  const chosen = new Map<string, DataTableLayout | null>();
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

  const shown = (scope: string): DataTableLayout | undefined => (chosen.has(scope) ? (chosen.get(scope) ?? undefined) : kept.get(scope));

  const snapshot = (scope: string): ColumnLayoutSnapshotV1 => {
    const layout = phase === 'ready' ? shown(scope) : undefined;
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
          chosen.set(scope, silent(next) ? null : next);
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
    held: shown,
    saved: (scope) => kept.get(scope),
    flush: () => {
      for (const [scope, layout] of chosen) {
        if (layout === null) {
          kept.delete(scope);
        } else {
          kept.set(scope, layout);
        }
      }

      chosen.clear();
      // The echo of the write: the host tells the page again, and nothing it reads has changed.
      notify();
    },
    restart: (again = 'ready') => fakeColumns(Object.fromEntries(kept), again),
    answer: () => {
      phase = 'ready';
      notify();
    },
    fail: () => {
      phase = 'failed';
      notify();
    },
    remote: (scope, layout) => {
      chosen.delete(scope);
      if (layout === undefined) {
        kept.delete(scope);
      } else {
        kept.set(scope, layout);
      }

      notify();
    },
    followers: () => listeners.size,
  };
}
