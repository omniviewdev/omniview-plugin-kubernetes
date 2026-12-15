// How many lines a change adds and removes, for the review's one line of a key (`+3 −1`). The comparison the person reads is the editor's own (`DiffEditor`); this is only the count, from the shortest script of line inserts and
// deletes (Myers). A text too different to compare cheaply is counted whole: all its lines out and all the other's in.

export type LineStat = { readonly added: number; readonly removed: number };

/** The most inserts and deletes the comparison looks for before it gives up: a change this large is a different text. */
const LIMIT = 2000;

const linesOf = (text: string): string[] => {
  if (text === '') {
    return [];
  }

  const lines = text.replaceAll('\r\n', '\n').split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }

  return lines;
};

/** The number of inserts and deletes of the shortest script from `from` to `to`, or undefined when it is longer than `max`. */
function distance(from: readonly string[], to: readonly string[], max: number): number | undefined {
  const n = from.length;
  const m = to.length;
  const bound = Math.min(max, n + m);
  const offset = bound + 1;
  const reach = new Int32Array(2 * bound + 3);
  for (let d = 0; d <= bound; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (reach[offset + k - 1] ?? 0) < (reach[offset + k + 1] ?? 0)) ? (reach[offset + k + 1] ?? 0) : (reach[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && from[x] === to[y]) {
        x += 1;
        y += 1;
      }

      reach[offset + k] = x;
      if (x >= n && y >= m) {
        return d;
      }
    }
  }

  return undefined;
}

/** The lines `after` adds to `before` and removes from it. */
export function diffLines(before: string, after: string): LineStat {
  const from = linesOf(before);
  const to = linesOf(after);
  let start = 0;
  while (start < from.length && start < to.length && from[start] === to[start]) {
    start += 1;
  }

  let end = 0;
  while (end < from.length - start && end < to.length - start && from[from.length - 1 - end] === to[to.length - 1 - end]) {
    end += 1;
  }

  const left = from.slice(start, from.length - end);
  const right = to.slice(start, to.length - end);
  const edits = distance(left, right, LIMIT);
  if (edits === undefined) {
    return { added: right.length, removed: left.length };
  }

  return { removed: (left.length - right.length + edits) / 2, added: (right.length - left.length + edits) / 2 };
}
