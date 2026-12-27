import { sizeOfContent, textOfContent, type Content } from './content';
import { diffLines, type LineStat } from './diff';
import { isChanged, standingOf, type Draft, type Working } from './draft';
import { storedContent, type Entry, type ObjectData } from './entries';

// What the review says of the draft, one line for each key that changed: what was done to it, how big it was and is, and, for text that the page holds both sides of, how many lines it adds and removes. The comparison
// itself is the editor's; this is what stands beside it. What is compared with is what the cluster holds now, where the record says it.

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
  /** What the draft would write over, and what the person put there, for the comparison. Either is absent when the page does not hold it. */
  readonly before: Content | undefined;
  readonly after: Content | undefined;
  /** The cluster holds something else for the key than the person saw, or no longer holds it. */
  readonly moved: 'changed' | 'removed' | undefined;
  /** The cluster's key of a `changed` line, to reveal what it holds. */
  readonly theirs: Entry | undefined;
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
    const theirs = data.entries.find((entry) => entry.key === (item.origin ?? item.key));
    const held = theirs === undefined ? undefined : storedContent(theirs.stored);
    // A value the record holds says itself whether it is the one seen. A Secret's does not: the refusal of the key, and the answer to it, say that it is not.
    const differs = standingOf({ ...item, forced: false }, draft, data, draft.incarnation) !== 'clean';
    const moved = differs || item.conflict || (held === undefined && item.forced);
    // A key the person added has nothing to have been removed.
    const cluster = !moved ? undefined : theirs !== undefined ? 'changed' : item.origin === undefined ? undefined : 'removed';
    // A refusal can come before the record that shows what it refused: what that record holds is not what would be written over.
    const behind = item.conflict && !differs && data.version !== draft.version;
    const before = behind ? undefined : held ?? (cluster === undefined ? item.base : undefined);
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
      moved: cluster,
      theirs: cluster === 'changed' ? theirs : undefined,
    });
  }

  return items.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}
