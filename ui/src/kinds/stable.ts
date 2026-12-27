import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { KindRow } from './definition';
import { standsFor } from './rows';

// The host's list keeps what a person is doing to a row by the row's object: it dismisses the menu that is open on a row when that row is not among the rows it is given next, and the table keeps its own state by them. The rows of one publication are
// made from the records of that publication, so a publication that makes new records of members that did not change replaces every row. A following source does so (it makes a record of every member of a snapshot it publishes), and the snapshot that
// replaces the first rows is such a publication. At that hand-over a row stands for the row before it when the two say the same and so do the records they are made from; the rows of the changes that follow are those of the records that changed.

/**
 * Whether two values say the same: the same fields with the same values, to any depth. Only plain data is compared (an object, an array, a primitive); anything else (a function, an instance of a class) says the same only as itself.
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }

  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((member: unknown, index) => sameData(member, b[index]));
  }

  const prototype = Object.getPrototypeOf(a) as unknown;
  if ((prototype !== Object.prototype && prototype !== null) || Object.getPrototypeOf(b) !== prototype) {
    return false;
  }

  const fields = Object.keys(a);
  const others = b as Record<string, unknown>;
  return fields.length === Object.keys(b).length && fields.every((field) => Object.hasOwn(others, field) && sameData((a as Record<string, unknown>)[field], others[field]));
}

/**
 * Whether two records are the same evidence for a row: what the row is made from, and everything else that reads the record the row stands for (the filters read its labels and annotations, a row's extension facts read its body). A source revision
 * names one version of an object, so records that say theirs are the same when it is, and are not when it is not; a record that says none is compared by what it holds.
 */
export function sameEvidence(a: HostRecord, b: HostRecord): boolean {
  if (a === b || a.record === b.record) {
    return true;
  }

  const { sourceRevision: before } = a.record;
  const { sourceRevision: after } = b.record;
  const versioned = typeof before === 'string' && before !== '' && typeof after === 'string' && after !== '';
  if (versioned && before !== after) {
    return false;
  }

  return a.key === b.key && a.targetId === b.targetId && sameData(a.route, b.route) && sameData(a.record.reference, b.record.reference)
    && sameData(a.record.representation, b.record.representation) && sameData(a.record.coverage, b.record.coverage) && (versioned || (sameData(a.record.body, b.record.body) && sameData(a.record.bodyKinds, b.record.bodyKinds)));
}

/** A publication of a list: the rows it shows and the records they are made from, in the same order. */
export type Handed<TRow extends KindRow> = { readonly rows: readonly TRow[]; readonly records: readonly HostRecord[] };

/** The rows a publication's rows come to, so that one array of rows gives the same array out however often it is asked. */
const published = new WeakMap<readonly KindRow[], readonly KindRow[]>();
/** The row of an earlier publication that a row was found to stand for: it is not compared again, whichever later publication carries it. */
const standing = new WeakMap<KindRow, KindRow>();

/**
 * The rows of a publication, `records` being what they are made from. Where it follows another that was handed over (`earlier`: the page the snapshot replaces, or the snapshot that was read again) each row that says the same as the row of that key,
 * and is made of a record that says the same, is replaced by that row; a row that changed, a row of a member that is another object (another incarnation under the same key) and a row whose record changed in what the row does not say is a new row,
 * and the host dismisses a menu that is open on it. A change follows no hand-over, and is compared with nothing: the rows that stood for others at the hand-over keep standing for them, and the rest are the rows of the records that changed.
 * The same array in gives the same array out.
 */
export function stableRows<TRow extends KindRow>(rows: readonly TRow[], records: readonly HostRecord[], earlier?: Handed<TRow>): readonly TRow[] {
  if (rows.length === 0) {
    return rows;
  }

  const known = published.get(rows);
  if (known !== undefined) {
    return known as readonly TRow[];
  }

  let places: Map<string, number> | undefined;
  let moved = false;
  const stable = rows.map((row, at): TRow => {
    const kept = standing.get(row);
    if (kept !== undefined) {
      moved = true;
      standsFor(kept, records[at]);
      return kept as TRow;
    }

    if (earlier === undefined) {
      return row;
    }

    places ??= new Map(earlier.rows.map((previous, place) => [previous.key, place]));
    const place = places.get(row.key);
    const previous = place === undefined ? undefined : earlier.rows[place];
    const before = place === undefined ? undefined : earlier.records[place];
    const record = records[at];
    if (previous === undefined || previous === row || before === undefined || record === undefined || !sameData(previous, row) || !sameEvidence(before, record)) {
      return row;
    }

    standing.set(row, previous);
    standsFor(previous, record);
    moved = true;
    return previous;
  });
  const result = moved ? stable : rows;
  published.set(rows, result);
  return result;
}
