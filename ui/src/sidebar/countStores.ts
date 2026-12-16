import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';
import type { AccessRoute, QueryScope } from '@omniviewdev/runtime/ui/v2';

import { sumCounts } from './count';
import { getOpenCounts, openKey, openKeyParts, subscribeOpenCounts } from './openCounts';
import { ALL_NAMESPACES, MAX_NAMESPACE_READS, namespacesOf, scopeOfKey, type NamespaceScope } from './scope';
import { createCountStore, type CountSnapshot, type CountStore } from './store';

// What a sidebar of a plugin keeps beside what it draws: the scheduler of its counts and its answers. They outlive the sidebar's own mounts (a rail switch unmounts it and mounts it again), so a sidebar that comes back
// draws what it had, and they are held here, apart from the hook that draws them, so that code that only wants to know a number (a prefetch deciding whether a list is too big to read ahead) need not import the sidebar.

/** What one slot reads: a kind, in a connection and a scope. The key says which read it is; the rest is what the slot's hook asks for. */
export type CountJob = {
  readonly key: string;
  readonly route: AccessRoute;
  readonly type: string;
  readonly scope: QueryScope | undefined;
};

/** The independent reads that make up a scope's count, shared by scheduling and list handoff. */
export function countScopes(scope: NamespaceScope): readonly NamespaceScope[] {
  const namespaces = namespacesOf(scope);
  return namespaces.length === 0 ? [ALL_NAMESPACES] : namespaces.length > MAX_NAMESPACE_READS ? []
    : namespaces.map<NamespaceScope>((namespace) => ({ kind: 'oneOf', namespaces: [namespace] }));
}

/**
 * What the sidebar's answers say of one entry: the sum of its parts when every one is read, else the number a list of that very choice said when it went (`seed`, under `live`), else `undefined`. A part that is `null` makes the sum `null`.
 * When the list's number is newer than some part, it is the answer: a part the sidebar read before the list opened is not the count after the list went, whatever the parts add up to. The sum is drawn again when every part is read again.
 * The one place that says it, for what the sidebar draws and for what a prefetch knows.
 */
export function answerOf(snapshot: Pick<CountSnapshot<CountJob>, 'answers' | 'at'> | undefined, live: string, parts: readonly string[]): ShellCount | null | undefined {
  const answers = snapshot?.answers;
  const own = answers?.get(live);
  const read = parts.map((part) => answers?.get(part));
  if (read.includes(undefined)) {
    return own;
  }

  if (own !== undefined && !parts.includes(live)) {
    const listed = snapshot?.at(live) ?? -Infinity;
    if (parts.some((part) => (snapshot?.at(part) ?? Infinity) < listed)) {
      return own;
    }
  }

  return sumCounts(read);
}

const stores = new Map<string, { readonly store: CountStore<CountJob>; readonly stop: () => void }>();

/**
 * The store of a plugin's counts. A list that opens takes its kind's count over from the sidebar's own read (`cancel`: what is in flight is cancelled, the answer it has is kept, so the number goes on being drawn
 * while the list has none to say), and a list that goes leaves the number it had said as the sidebar's answer (`seed`), so the kind is neither blank nor read again. A list that goes with no number to say leaves the answer
 * the sidebar had, which is not current any more (the kind changed unseen while the list was open): the kind is read when it is wanted. Both are done here and not in the hook, so that they happen while no sidebar is mounted too.
 */
export function storeOf(plugin: string): CountStore<CountJob> {
  const held = stores.get(plugin);
  if (held !== undefined) {
    return held.store;
  }

  const store = createCountStore<CountJob>(() => Date.now());
  const stop = subscribeOpenCounts((event) => {
    if (event === undefined) {
      return;
    }

    if ('claimed' in event) {
      const { plugin: owner, connection, type, scope } = openKeyParts(event.claimed);
      if (owner === plugin) {
        store.cancel(new Set(countScopes(scopeOfKey(scope)).map((part) => openKey(owner, connection, type, part))));
      }
      return;
    }

    const { key, count } = event.withdrawn;
    // A choice above the cap is never read, so a number that is no longer the list's would never be read again.
    if (count !== undefined && count !== null && openKeyParts(key).plugin === plugin && countScopes(scopeOfKey(openKeyParts(key).scope)).length > 0) {
      store.seed(key, count);
    }
  });
  stores.set(plugin, { store, stop });
  return store;
}

/**
 * Says that the number of objects a kind has in a connection may have changed: the one way in for a source that sees it (a change of the kind's entry in the catalog, a live view of the kind that counts another number
 * (`useCountChanges`), and the runtime's change events for a type when it offers them).
 * It reads nothing at once and asks for nothing that is not on screen: the store gathers the events of a burst and reads each kind that is wanted again, once, when the burst is over (`CountStore.invalidate`). A plugin whose sidebar
 * never ran has no counts to change, and nothing is made for it.
 */
export function invalidateCounts(plugin: string, connection: string, type: string): void {
  stores.get(plugin)?.store.invalidate((key) => {
    const owner = openKeyParts(key);
    return owner.plugin === plugin && owner.connection === connection && owner.type === type;
  });
}

/** Forgets every plugin's counts, and stops listening to the lists. For tests, which share this module. */
export function forgetSidebarCounts(): void {
  for (const { store, stop } of stores.values()) {
    stop();
    store.reset();
  }
  stores.clear();
}

/**
 * The last number the plugin has for how many objects a kind has in a scope, from an open list of it or from the sidebar's own answers, or `undefined` when it has none (nothing counted it, or it cannot count it). It reads and
 * schedules nothing, and creates no store: it says what is known, as a person who looks at the sidebar would. An estimate is its number.
 */
export function lastCount(plugin: string, connection: string, kind: { readonly type: string; readonly namespaced: boolean }, scope: NamespaceScope): number | undefined {
  const counted = kind.namespaced ? scope : ALL_NAMESPACES;
  const live = openKey(plugin, connection, kind.type, counted);
  const snapshot = stores.get(plugin)?.store.getSnapshot();
  const listed = getOpenCounts().get(live);
  // As the sidebar draws it (`countsOf`): the open list's number when it has one, else the sum of the parts when every one is read, else the number a list of this very choice said when it went if that is newer than a part.
  const count = listed !== undefined ? listed : answerOf(snapshot, live, countScopes(counted).map((part) => openKey(plugin, connection, kind.type, part)));
  return count === undefined || count === null ? undefined : typeof count === 'number' ? count : count.value;
}
