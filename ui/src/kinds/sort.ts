import type { KindField, KindRow, KindSort, SortValue } from './definition';

// Sorting as the mock does it (MOCK k8s-resources.js:387-421): the column's kind picks the comparison, a missing value is always last whatever the direction, and a tie is broken by the host
// key, ascending. What a column compares by is its field's `sortValue`.

// Digits compare as numbers: pod-2 before pod-10, 10.0.0.9 before 10.0.0.10.
const collator = new Intl.Collator(undefined, { numeric: true });

const isMissing = (value: SortValue): boolean => value === undefined || value === '';
const fraction = (value: { readonly ready: number; readonly total: number }) => (value.total === 0 ? 1 : value.ready / value.total);

function compare(a: NonNullable<SortValue>, b: NonNullable<SortValue>): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }

  if (typeof a === 'string' && typeof b === 'string') {
    return collator.compare(a, b);
  }

  if (typeof a === 'object' && typeof b === 'object') {
    return fraction(a) - fraction(b) || a.total - b.total;
  }

  return 0;
}

/**
 * The rows in the order of `sort`; the input is not touched. A missing value is last whatever the direction, and a tie is broken
 * by the host key, ascending (the mock's rule).
 */
export function createRowSorter<TRow extends KindRow>(fields: ReadonlyArray<KindField<TRow>>, { id, direction }: KindSort) {
  const field = fields.find((candidate) => candidate.id === id);
  if (field === undefined) {
    throw new Error(`The kind has no field ${id} to sort by`);
  }

  const sign = direction === 'desc' ? -1 : 1;
  type Entry = { index: number; key: string; value: SortValue };
  const compareEntries = (a: Entry, b: Entry) => {
    const missingA = isMissing(a.value);
    const missingB = isMissing(b.value);
    if (missingA || missingB) {
      return missingA && missingB ? a.key.localeCompare(b.key) : missingA ? 1 : -1;
    }

    return compare(a.value!, b.value!) * sign || a.key.localeCompare(b.key);
  };

  // One permutation per view, never a record or row. An unchanged sort still has to deliver the current payload.
  let order: Entry[] = [];
  return (rows: readonly TRow[]): readonly TRow[] => {
    if (rows.length === 0) {
      order = [];
      return rows;
    }

    if (order.length !== rows.length || !order.every(({ index, key, value }) => {
      const row = rows[index]!;
      return row.key === key && Object.is(field.sortValue(row), value);
    })) {
      order = rows.map((row, index) => ({ index, key: row.key, value: field.sortValue(row) })).sort(compareEntries);
    }

    return order.map(({ index }) => rows[index]!);
  };
}
