import type { KindRow } from './definition';

// The rows of the early first page are some of the set, read before the snapshot that replaces them. The host's own commands name no row of a page that has no type to act on (`typeTarget`), but the host also adds other plugins' items to a row's menu
// from the point and the facts a list's `rowOutlet` gives the row, without asking the page whether the row can be acted on: so the outlet itself is withheld from them.

/** The rows that are the early first page of a list that is mounted. */
const provisional = new WeakSet<KindRow>();

/** Marks `rows` as the early first page, until the returned function says that they are not: the snapshot replaced them, or the list is gone. */
export function withhold(rows: readonly KindRow[]): () => void {
  for (const row of rows) {
    provisional.add(row);
  }

  return () => {
    for (const row of rows) {
      provisional.delete(row);
    }
  };
}

/** A kind's `rowOutlet`, for the rows that are not the early first page. */
export function unlessProvisional<TRow extends KindRow, TOutlet>(outlet: (row: TRow) => TOutlet | undefined): (row: TRow) => TOutlet | undefined {
  return (row) => (provisional.has(row) ? undefined : outlet(row));
}
