import type { KindRow } from './definition';

// The rows of the early first page are some of the set, read before the snapshot that replaces them. The host's own commands name no row of a page that has no type to act on (`typeTarget`), but the host also adds other plugins' items to a row's menu
// from the point and the facts a list's `rowOutlet` gives the row, without asking the page whether the row can be acted on: so the outlet itself is withheld from them.
//
// `rowOutlet` is asked of a row alone, by a definition that every reader of the kind shares, and the readers of one binding share the rows of its records: there is no one list to ask. So a row is withheld for as long as any reader holds it as a row of
// its page, and a reader that goes gives up its own hold and no other's.

/** How many readers hold a row as a row of the early first page. */
const holders = new WeakMap<KindRow, number>();

/** Holds `rows` as the early first page, until the returned function says that they are not: the snapshot replaced them, or the reader is gone. */
export function withhold(rows: readonly KindRow[]): () => void {
  for (const row of rows) {
    holders.set(row, (holders.get(row) ?? 0) + 1);
  }

  let held = true;
  return () => {
    if (!held) {
      return;
    }

    held = false;
    for (const row of rows) {
      const left = (holders.get(row) ?? 1) - 1;
      if (left > 0) {
        holders.set(row, left);
      } else {
        holders.delete(row);
      }
    }
  };
}

/** A kind's `rowOutlet`, for the rows that no reader holds as the early first page. */
export function unlessProvisional<TRow extends KindRow, TOutlet>(outlet: (row: TRow) => TOutlet | undefined): (row: TRow) => TOutlet | undefined {
  return (row) => (holders.has(row) ? undefined : outlet(row));
}
