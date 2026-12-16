import { useEffect, useRef } from 'react';

import type { KindCount } from '../kinds/useKindRows';

import { invalidateCounts } from './countStores';
import { ALL_NAMESPACES, scopeKey, type NamespaceScope } from './scope';

// The sidebar reads the count of a kind once and does not poll (`store.ts`), so it has to be told when a kind changed. The runtime's curated entry has no hook that says it, but a page that holds a LIVE view of a kind open (the
// overview holds nine: its collections follow the cluster) sees the membership of the kind change as it happens, and its complete set is counted by its rows. This is the page's way of passing that on: when the count of the
// complete set of a live view is not what it was, the kind changed in that connection, and the sidebar is told (`invalidateCounts`), which reads the kind again once, a short window after the first of any number of
// changes. It says nothing for a set that is not complete (the number is provisional), for a view that does not follow the cluster, and for a change that is not of the kind: another connection, or other namespaces read.

/** What a page that holds a view of a kind open says of it: whether it follows the cluster, whether its set is complete, and the count of the set. */
export type CountedView = {
  readonly live: boolean;
  readonly complete: boolean;
  readonly count: KindCount;
};

/**
 * Tells the sidebar that the kind changed in the connection, each time the count of the complete set of the live `view` is not what it was in the same connection and namespaces. `scope` is what the view reads: every namespace when
 * it is not said, and for a kind that lives in no namespace, whatever is chosen (the view reads the same objects in any choice).
 */
export function useCountChanges(plugin: string, connection: string | undefined, kind: { readonly type: string; readonly namespaced: boolean }, scope: NamespaceScope | undefined, view: CountedView): void {
  const counted = view.live && view.complete && view.count.kind === 'exact' ? view.count.value : undefined;
  // What the count is of: a different connection or other namespaces is a count of something else, not a change.
  const countOf = connection === undefined ? undefined : JSON.stringify([plugin, connection, kind.type, scopeKey(kind.namespaced ? (scope ?? ALL_NAMESPACES) : ALL_NAMESPACES)]);
  const last = useRef<{ readonly countOf: string | undefined; readonly counted: string | undefined } | undefined>(undefined);
  useEffect(() => {
    const before = last.current;
    last.current = { countOf, counted };
    if (connection !== undefined && counted !== undefined && before !== undefined && before.countOf === countOf && before.counted !== undefined && before.counted !== counted) {
      invalidateCounts(plugin, connection, kind.type);
    }
  }, [plugin, connection, kind.type, countOf, counted]);
}
