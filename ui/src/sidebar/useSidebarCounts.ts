import { useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, useResources, type AccessRoute, type QueryScope, type ResourceType } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import type { ShellCount } from '../contract/shell';
import { KINDS, kindsOnScreen } from '../kinds';
import { kindFailure } from '../kinds/state';

import { sidebarCount, sumCounts, type SidebarCounts } from './count';
import { getOpenCounts, openKey, openKeyParts, subscribeOpenCounts, type OpenCounts } from './openCounts';
import { ALL_NAMESPACES, isNamespaced, MAX_NAMESPACE_READS, namespacesOf, scopeConstraint, scopeKey, scopeOfKey, type NamespaceScope } from './scope';
import { createCountStore, type CountStore } from './store';

// The counts of the sidebar's entries, read through the runtime's own hooks: a count is a page of one of the kind (`useResources` with `pageSize: 1`, no collection), which the plugin's backend answers with
// the page's count (`sourcePage.count`: exact, an estimate, or unknown) and keeps 30 s, at most four at a time. The runtime has no hook that reads a number of kinds, and a hook cannot run in a loop (the number
// of kinds on screen changes with the groups that are open), so the reads go through FOUR SLOTS, the backend's own limit, written out below as four calls of one hook. A store with no React in it (`store.ts`)
// says which kind each slot reads; the slot's hook reads it and says what it answered.
//
// What costs a read is held to what is on screen:
//   - only the kinds of the top level (Nodes, Namespaces), which are always on screen, and of the groups the host says are open (`open`);
//   - only while the connection is connected (a read never connects, plan D4), and only for the kinds the catalog serves;
//   - never for a kind whose list is open in the scope counted (`openCounts.ts`): the list owns the count, even when it is unknown. What is in flight for it is cancelled, and the number the sidebar has is kept and drawn until the list has one;
//   - a count is read again after REFRESH_MS, and not before, however often the sidebar renders; a group that is collapsed stops its reads (what is in flight is cancelled) and one that is opened again reads
//     only what is not already known;
//   - a kind the user may not list (the read was refused: a 403) is NOT read again on a timer, however long the sidebar stays: only when something asks again, which is its group being opened again, the connection
//     or the namespaces counted changing, or its list having been open (`store.ts`). A 403 asked every minute is noise in the audit log of a cluster, for exactly the users who get one;
//   - a count of a choice of several namespaces is the sum of one read for each of them (the backend has no count for several), through the same four slots and the same cache, drawn only when every part is known and never
//     read above MAX_NAMESPACE_READS namespaces (`scope.ts`).

export type SidebarCountsInput = {
  /** The id the plugin is installed under, which the host tells a contribution. */
  readonly plugin: string;
  /** The connection to count. Absent while the plugin's connections are on their way, or when it has none: nothing is read. */
  readonly connection: string | undefined;
  /** The ids of the groups that are open on screen (`SidebarContextV1.open`). */
  readonly open: readonly string[];
  /** The namespaces counted: what the person chose (`ContextV1.scope`). A change of scope reads again what depends on it, and only that. */
  readonly scope: NamespaceScope;
};

/** What one slot reads: a kind, in a connection and a scope. The key says which read it is; the rest is what the slot's hook asks for. */
type CountJob = {
  readonly key: string;
  readonly route: AccessRoute;
  readonly type: string;
  readonly scope: QueryScope | undefined;
};

/** What one entry of the sidebar draws the count of: the kind, the open list that can say it, and the reads it is made of. */
type CountEntry = {
  /** The id of the entry the count is drawn on: the page of the kind. */
  readonly page: string;
  /** Where an open list of the kind says how many (`openCounts`): the key of a list that reads the scope this count is of, and no other. */
  readonly live: string;
  /** The reads the count is the sum of: one for every namespace chosen, up to the cap; one for a choice of every namespace and for a kind that lives in none; none above the cap. */
  readonly jobs: readonly CountJob[];
};

const NO_ENTRIES: readonly CountEntry[] = [];
const NO_COUNTS: SidebarCounts = new Map();
/** The route of a slot that reads nothing. */
const IDLE: AccessRoute = { connection: '' };

/** No jobs: the same array, so that a wish of nothing is not a new wish. */
const NO_JOBS: readonly CountJob[] = [];

/** The independent reads that make up a scope's count, shared by scheduling and list handoff. */
function countScopes(scope: NamespaceScope): readonly NamespaceScope[] {
  const namespaces = namespacesOf(scope);
  return namespaces.length === 0 ? [ALL_NAMESPACES] : namespaces.length > MAX_NAMESPACE_READS ? []
    : namespaces.map<NamespaceScope>((namespace) => ({ kind: 'oneOf', namespaces: [namespace] }));
}

/**
 * One entry for each kind the catalog serves, in the order of the sidebar. A kind that lives in no namespace is read in none, whatever is chosen (it counts the same in any scope, so a change of scope does not read it again). A namespaced kind is read in
 * the namespaces chosen: one read for every namespace, the same read whether it is counted alone or as a part of a sum, so a part that is known is known for every choice that has it. The backend has no count for several namespaces (it answers unknown), so a choice
 * of several is the sum of its parts, and above the cap it is not counted at all.
 *
 * An open list says how many its kind has in the scope it reads, and that answers this count only when this count is of that scope: a list of every namespace is not the count of a few, nor a list of a few the count of every namespace or of other ones.
 */
function entriesOf(plugin: string, route: AccessRoute, catalog: readonly ResourceType[], scope: NamespaceScope): readonly CountEntry[] {
  return KINDS.flatMap((kind) => {
    const served = catalog.find((candidate) => candidate.type === kind.type);
    if (served === undefined) {
      return [];
    }

    const counted = isNamespaced(served) ? scope : ALL_NAMESPACES;
    return [{
      page: kind.page,
      live: openKey(plugin, route.connection, kind.type, counted),
      jobs: countScopes(counted).map((part) => ({ key: openKey(plugin, route.connection, kind.type, part), route, type: kind.type, scope: scopeConstraint(part) })),
    }];
  });
}

/**
 * What an entry draws: the open list's count when it has one (`null` too: a source that cannot count), and otherwise the sidebar's own answer. A list that is open and pending says nothing, so the answer the sidebar had stays on screen.
 * The answer is the sum of its parts when every one is read. While one is not (a choice of several namespaces whose parts were never read), it is the number a list of that very choice said when it went, if there is one: it is
 * kept under the list's own key (`seed`), and the parts are read in the meantime.
 */
function countsOf(entries: readonly CountEntry[], lists: OpenCounts, answers: ReadonlyMap<string, ShellCount | null>): SidebarCounts {
  if (entries.length === 0) {
    return NO_COUNTS;
  }

  return new Map(entries.map((entry) => {
    const listed = lists.get(entry.live);
    if (listed !== undefined) {
      return [entry.page, listed];
    }

    const parts = entry.jobs.map((job) => answers.get(job.key));
    return [entry.page, parts.includes(undefined) ? (answers.get(entry.live) ?? null) : sumCounts(parts)];
  }));
}

/**
 * One slot of the pool: reads the kind the store hands it, and says what it answered. The runtime drops a read when nobody observes its request any more, so a slot that is handed on or freed cancels what
 * it was reading, and a free slot reads nothing. A read that answered or failed settles the slot (a count that failed, or was cancelled, draws nothing), and one that was refused (a 403) refuses it, which
 * the store keeps from reading again by the clock: the store records it and hands the slot to the next kind that is due. Called as written below, four times: a hook cannot be called in a loop.
 */
function useCountSlot(store: CountStore<CountJob>, slot: number, pluginID: string): void {
  const job = useSyncExternalStore(store.subscribe, () => store.getSnapshot().slots[slot]);
  const target = useResolvedResourceTarget({ pluginID, route: job?.route ?? IDLE, type: job?.type ?? '', scope: job?.scope, enabled: job !== undefined });
  const request = job === undefined || target.data === undefined ? undefined : { targetId: target.data.targetId, request: { target: target.data.target, pageSize: 1 } };
  const { resources } = useResources({ pluginID, request, collection: false });
  // A target that failed stays in the runtime's cache with its error while it is resolved again, and the attempt on its way may succeed: its old error is not an answer until the attempt ends.
  const error = (target.isFetching ? null : target.error) ?? resources.error;
  const page = resources.data;

  useEffect(() => {
    if (job === undefined) {
      return;
    }

    if (error !== null && error !== undefined) {
      if (kindFailure(error)?.kind === 'denied') {
        store.refuse(slot, job.key);
      } else {
        store.settle(slot, job.key, null);
      }
    } else if (page !== undefined) {
      store.settle(slot, job.key, sidebarCount(page.sourcePage.count));
    }
  }, [store, slot, job, error, page]);
}

/** What a sidebar of a plugin keeps beside what it draws: the scheduler and its answers, which outlive the sidebar's own mounts (a rail switch unmounts it and mounts it again), so a sidebar that comes back draws what it had. */
const stores = new Map<string, { readonly store: CountStore<CountJob>; readonly stop: () => void }>();

/**
 * The store of a plugin's counts. A list that opens takes its kind's count over from the sidebar's own read (`cancel`: what is in flight is cancelled, the answer it has is kept, so the number goes on being drawn
 * while the list has none to say), and a list that goes leaves the number it had said as the sidebar's answer (`seed`), so the kind is neither blank nor read again until it is due. Both are done here and not in the
 * hook, so that they happen while no sidebar is mounted too.
 */
function storeOf(plugin: string): CountStore<CountJob> {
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

/** Forgets every plugin's counts, and stops listening to the lists. For tests, which share this module. */
export function forgetSidebarCounts(): void {
  for (const { store, stop } of stores.values()) {
    stop();
    store.reset();
  }
  stores.clear();
}

/**
 * The counts of the sidebar's entries, by the id of the page each entry opens: a number, an approximate number, or `null` (nothing to draw: not read yet, unknown, refused). The same map until a count
 * changes. A number that is drawn is not blanked by anything that is not a change of that number: a list that opens and has none yet, a list that goes, a catalog that is read again, and a sidebar that is mounted
 * again (`MAX_ANSWER_AGE_MS`). It is forgotten when the connection is no longer there (`reset`, of that connection), and not when it is being checked.
 */
export function useSidebarCounts({ plugin, connection, open, scope }: SidebarCountsInput): SidebarCounts {
  const reading = connection !== undefined;
  const route = useMemo(() => ({ connection: connection ?? '' }), [connection]);
  const readiness = useConnectionReadiness({ pluginID: plugin, connectionID: route.connection, enabled: reading });
  const { resourceTypes } = useResourceTypes({ pluginID: plugin, route, enabled: reading });
  const connected = reading && readiness.phase === 'connected';
  // Nothing is read before the connection is ready: an old catalog never speaks for a connection the runtime has since replaced.
  const catalog = connected ? resourceTypes.data : undefined;
  // The entries are drawn from the last catalog of this connection while the catalog of a new generation is on its way, or while the connection is being checked: the kinds are the same, and the numbers must not go.
  const [held, hold] = useState<{ readonly plugin: string; readonly connection: string; readonly catalog: readonly ResourceType[] } | undefined>(undefined);
  if (catalog !== undefined && (held?.catalog !== catalog || held.plugin !== plugin || held.connection !== route.connection)) {
    hold({ plugin, connection: route.connection, catalog });
  }

  const retained = held?.plugin === plugin && held.connection === route.connection ? held.catalog : undefined;
  const drawn = reading && (connected || readiness.phase === 'checking') ? (catalog ?? retained) : undefined;
  const store = useMemo(() => storeOf(plugin), [plugin]);
  const lists = useSyncExternalStore(subscribeOpenCounts, getOpenCounts);

  // The scope is held by its key: a new object that says the same choice reads nothing again.
  const choice = scopeKey(scope);
  const entries = useMemo(() => (drawn === undefined ? NO_ENTRIES : entriesOf(plugin, route, drawn, scopeOfKey(choice))), [plugin, route, drawn, choice]);
  const wanted = useMemo(() => {
    if (catalog === undefined) {
      return NO_JOBS;
    }

    const onScreen = kindsOnScreen(open).map((kind) => kind.page);
    return entries.filter((entry) => onScreen.includes(entry.page) && !lists.has(entry.live)).flatMap((entry) => entry.jobs);
  }, [catalog, entries, open, lists]);

  useEffect(() => {
    if (connected) {
      store.want(wanted);
      return;
    }

    store.want([]);
    if (reading && readiness.phase !== 'checking') {
      store.reset((key) => {
        const owner = openKeyParts(key);
        return owner.plugin === plugin && owner.connection === route.connection;
      });
    }
  }, [store, connected, reading, readiness.phase, plugin, route, wanted]);
  useEffect(() => () => {
    store.want([]);
  }, [store]);

  useCountSlot(store, 0, plugin);
  useCountSlot(store, 1, plugin);
  useCountSlot(store, 2, plugin);
  useCountSlot(store, 3, plugin);

  const answers = useSyncExternalStore(store.subscribe, () => store.getSnapshot().answers);
  return useMemo(() => countsOf(entries, lists, answers), [entries, lists, answers]);
}
