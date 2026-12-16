import { useEffect } from 'react';

import type { KindCount } from '../kinds/useKindRows';

import { invalidateCounts, lastCount } from './countStores';
import { ALL_NAMESPACES, scopeKey, scopeOfKey, type NamespaceScope } from './scope';

// The sidebar reads the count of a kind once and does not poll (`store.ts`), so it has to be told when a kind changed. The runtime's curated entry has no hook that says it, but a page that holds a LIVE view of a kind open (the
// overview holds nine: its collections follow the cluster) sees the membership of the kind change as it happens, and its complete set is counted by its rows. This is the page's way of passing that on: when the count of the
// complete set of a live view is not the number the sidebar holds for the kind, the kind changed in that connection, and the sidebar is told (`invalidateCounts`), which reads the kind again once, a short window after the first of any number of
// changes. What the view is compared with is what the sidebar draws, and not the view's own earlier count: a kind may have changed while no page held it open, and the first set that completes is then the first to say so (the sidebar read the kind
// when it came on screen, which can be long before the page opened). It says nothing for a set that is not complete (the number is provisional), for a view that does not follow the cluster, for a kind the sidebar holds no number for (it reads one
// when it needs it), and for a count that is of something else than what the sidebar counted: another connection, or other namespaces.

/** What a page that holds a view of a kind open says of it: whether it follows the cluster, whether its set is complete, and the count of the set. */
export type CountedView = {
  readonly live: boolean;
  readonly complete: boolean;
  readonly count: KindCount;
};

/**
 * Tells the sidebar that the kind changed in the connection, each time the count of the complete set of the live `view` is not the number the sidebar holds for the kind in the same connection and namespaces. `scope` is what the view reads: every
 * namespace when it is not said, and for a kind that lives in no namespace, whatever is chosen (the view reads the same objects in any choice).
 */
export function useCountChanges(plugin: string, connection: string | undefined, kind: { readonly type: string; readonly namespaced: boolean }, scope: NamespaceScope | undefined, view: CountedView): void {
  const counted = view.live && view.complete && view.count.kind === 'exact' ? view.count.value : undefined;
  const { type, namespaced } = kind;
  // What the count is of: a different connection or other namespaces is a count of something else, not a change.
  const choice = scopeKey(namespaced ? (scope ?? ALL_NAMESPACES) : ALL_NAMESPACES);
  useEffect(() => {
    if (connection === undefined || counted === undefined) {
      return;
    }

    const held = lastCount(plugin, connection, { type, namespaced }, scopeOfKey(choice));
    if (held !== undefined && String(held) !== counted) {
      invalidateCounts(plugin, connection, type);
    }
  }, [plugin, connection, type, namespaced, choice, counted]);
}
