import { sizeOfContent, textOfContent, type Content } from './content';
import { diffLines, type LineStat } from './diff';
import { isChanged, type Draft, type Working } from './draft';
import type { ObjectData } from './entries';

// What the review says of the draft, one line for each key that changed: what was done to it, how big it was and is, and, for text that the page holds both sides of, how many lines it adds and removes. The comparison
// itself is the editor's; this is what stands beside it.

export type ReviewKind = 'added' | 'changed' | 'removed' | 'renamed';

export type ReviewItem = {
  readonly id: string;
  readonly kind: ReviewKind;
  /** The key now; for a removal, the key that goes. */
  readonly key: string;
  /** The key it had, for a rename. */
  readonly from: string | undefined;
  /** Bytes before, when the cluster has the key. */
  readonly was: number | undefined;
  /** Bytes after, when the key is to hold a value. */
  readonly now: number | undefined;
  /** The lines added and removed, for text on both sides. */
  readonly lines: LineStat | undefined;
  /** What the person saw and what they put there, for the comparison. Either is absent when the page does not hold it. */
  readonly before: Content | undefined;
  readonly after: Content | undefined;
};

const kindOf = (item: Working): ReviewKind => (item.removed ? 'removed' : item.origin === undefined ? 'added' : item.key !== item.origin ? 'renamed' : 'changed');

/** One line for each key of the draft that changed, in the order of the keys. */
export function reviewOf(draft: Draft, data: ObjectData): readonly ReviewItem[] {
  const sizes = new Map(data.entries.map((entry) => [entry.key, entry.size]));
  const items: ReviewItem[] = [];
  for (const item of draft.items.values()) {
    if (!isChanged(item)) {
      continue;
    }

    const kind = kindOf(item);
    const before = kind === 'added' ? undefined : item.base;
    const after = kind === 'removed' ? undefined : item.value;
    const was = item.origin === undefined ? undefined : (before === undefined ? sizes.get(item.origin) : sizeOfContent(before));
    const text = { before: before === undefined ? undefined : textOfContent(before), after: after === undefined ? undefined : textOfContent(after) };
    items.push({
      id: item.id,
      kind,
      key: kind === 'removed' ? (item.origin ?? item.key) : item.key,
      from: kind === 'renamed' ? item.origin : undefined,
      was,
      now: after === undefined ? undefined : sizeOfContent(after),
      lines: kind === 'changed' && text.before !== undefined && text.after !== undefined ? diffLines(text.before, text.after) : undefined,
      before,
      after,
    });
  }

  return items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}
