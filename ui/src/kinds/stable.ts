import type { KindRow } from './definition';

// The host's list keeps what a person is doing to a row by the row's object: it dismisses the menu that is open on a row when that row is not among the rows it is given next, and the table keeps its own state by them. The rows of one publication are
// made from the records of that publication, so a publication that makes new records of members that did not change replaces every row. A following source does so (it makes a record of every member of a snapshot it publishes), and the snapshot that
// replaces the early first page is such a publication. A row stands for the row of the publication before it when the two say the same, and is another object when they do not.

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

/** What each list last handed over: the rows of its latest publication, by the binding it reads. A list is not kept alive by it. */
const latest = new Map<string, WeakRef<readonly KindRow[]>>();
/** The rows a publication's rows come to, so that one array of rows gives the same array out however often it is asked. */
const published = new WeakMap<readonly KindRow[], readonly KindRow[]>();
/** The row of an earlier publication that a row was found to say the same as: it is not compared again, whichever later publication carries it. */
const standing = new WeakMap<KindRow, KindRow>();

/**
 * The rows of a publication of the list that reads `owner`, with each row that says the same as the row of that key in the publication before it replaced by that row. A row that changed, and a row whose object is another (another
 * incarnation under the same key), is a new row: the host dismisses a menu that is open on it, and takes the selection it held for the object that is gone as gone. The same array in gives the same array out.
 */
export function stableRows<TRow extends KindRow>(owner: string, rows: readonly TRow[]): readonly TRow[] {
  // A publication with no row has none to keep, and is no earlier publication for the next to be compared with: what the list held last stays what it is compared with.
  if (rows.length === 0) {
    return rows;
  }

  const known = published.get(rows);
  if (known !== undefined) {
    return known as readonly TRow[];
  }

  const before = latest.get(owner)?.deref() as readonly TRow[] | undefined;
  let earlier: Map<string, TRow> | undefined;
  let moved = false;
  const stable = rows.map((row): TRow => {
    const kept = standing.get(row);
    if (kept !== undefined) {
      moved = true;
      return kept as TRow;
    }

    if (before === undefined) {
      return row;
    }

    earlier ??= new Map(before.map((previous) => [previous.key, previous]));
    const previous = earlier.get(row.key);
    if (previous === undefined || previous === row || !sameData(previous, row)) {
      return row;
    }

    standing.set(row, previous);
    moved = true;
    return previous;
  });
  const result = moved ? stable : rows;
  published.set(rows, result);
  latest.set(owner, new WeakRef(result));
  return result;
}
