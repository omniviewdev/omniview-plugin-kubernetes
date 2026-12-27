import type { PodRow } from '../kinds/pods/row';

import { narrowed, NOT_READ_YET, type ClusterRow } from './model';
import type { Observation } from './observation';

// How many Pods are in each state, by the word that the Pods list shows of each (kubectl's STATUS), the most first.

/** The most states that have a row of their own: the rest are one. */
const SHOWN = 8;

/** How many of the rows show each word: one pass over them, which the page keeps until they change. */
export function stateCounts(rows: readonly PodRow[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { status } of rows) {
    const word = status?.word ?? 'Unknown';
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  return counts;
}

export function podStatesOf(pods: Observation, counts: ReadonlyMap<string, number>): readonly ClusterRow[] {
  if (!pods.served) {
    return [];
  }

  const note = pods.problem === undefined ? {} : { note: 'could not be refreshed' };
  if (counts.size === 0) {
    if (pods.complete && pods.problem === undefined) {
      return [{ id: 'none', label: 'Pods', value: { kind: 'text', text: 'None' } }];
    }

    if (pods.unread === true) {
      return [{ id: 'unknown', label: 'Pods', value: { kind: 'words', text: NOT_READ_YET } }];
    }

    return [{
      id: 'unknown',
      label: 'Pods',
      value: pods.problem === undefined ? { kind: 'loading' } : { kind: 'words', text: pods.problem.denied ? 'Access denied' : 'Could not be read' },
    }];
  }

  const ordered = [...counts].sort(([a, one], [b, other]) => other - one || a.localeCompare(b));
  const others = ordered.slice(SHOWN);
  const rest = others.reduce((total, [, count]) => total + count, 0);
  if (rest > 0) {
    ordered.length = SHOWN;
    ordered.push(['Other states', rest]);
  }

  // Of a set that is not whole there are at least that many in each state.
  const more = pods.complete && pods.problem === undefined ? '' : '+';
  return ordered.map(([word, count], at) => {
    const words = rest > 0 && at === SHOWN ? others.map(([other]) => other) : [word];
    return { id: word, label: word, value: { kind: 'link', text: `${count.toLocaleString('en-US')}${more}`, to: narrowed(pods.kind.page, 'reason', words), ...note } };
  });
}
