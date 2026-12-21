import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';
import { useBinding, useConnectionReadiness, useResourceTypes, type AccessRoute, type DataState, type GraphAnswers, type GraphRequests, type PluginGraphBinding, type ResourceType } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { KINDS, kindsOnScreen } from '../kinds';

import { sumCounts, type SidebarCounts } from './count';
import { forgetConnectionCounts, recalledCount, rememberCount } from './countMemory';
import { getOpenCounts, openKey, subscribeOpenCounts, type OpenCounts } from './openCounts';
import { ALL_NAMESPACES, countScopes, isNamespaced, MAX_NAMESPACE_READS, namespacesOf, scopeKey, scopeOfKey, type NamespaceScope } from './scope';

// The counts of the sidebar's entries, read from the graph the host keeps (`useBinding({ source: 'graph', read: 'find' })` with the find's count mode): ONE binding counts every kind that is on screen in one namespace of the connection (or in every namespace), so
// a sidebar of every namespace holds one binding, and a choice of N namespaces holds N + 1: the one that counts the kinds that live in no namespace, and one for each namespace for the kinds that do. The host holds one upstream, and so one watch, for each, in a
// window that may hold 64 watches (`graphquery.MaxWatchesWindow`) and 256 views (`viewdata.MaxWindowViews`); the choice is capped at `MAX_NAMESPACE_READS` namespaces, so a sidebar holds at most 9 of each. A hook cannot run in a loop, so the bindings go through
// NINE SLOTS written out below as nine calls of one hook: the first is the one that is not of a namespace.
//
// What a count says is what the host says, and nothing the plugin adds:
//   - a number is drawn only for a count that the host says is exact. A count that a bound stopped (`atLeast`: the sidebar has no "N+") and one that the host has no count for (a type the history does not count, one that is still being read, one the person may not
//     list) draw nothing: the slot is held, and no zero stands for a number that is not known. A kind with no object is counted, and is a zero.
//   - NO TIMER, NO CHANGE EVENT, AND NO CLAIM OF LIVE. A count is drawn as the host last answered. The host's watch of a find that counts names the root and not the types it counts, so the state's `live` is no promise that a count is told when it changes: the
//     plugin reads every answer again when a group is opened, which is a person looking at the counts again (the host reads an upstream again at most once in 5 s), and draws what it has until the host answers.
//   - a count that a bound stopped draws nothing, and its size is kept apart (`countMemory.ts`) so that a hover does not read a collection that is known to be large.
//   - only the kinds on screen are counted: the top level (Nodes, Namespaces), which always is, and the groups the host says are open (`open`). A group that is opened changes the request of the bindings, and the numbers that were drawn stay drawn while the host answers.
//   - an open list of a kind says its own count (`openCounts.ts`: it is the very source the list shows, and the same number the person sees in its footer), whatever the graph says.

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

/** What one entry of the sidebar draws the count of: the kind, the open list that can say it, and the parts the count is the sum of. */
type CountEntry = {
  /** The id of the entry the count is drawn on: the page of the kind. */
  readonly page: string;
  readonly type: string;
  /** Where an open list of the kind says how many (`openCounts`): the key of a list that reads the scope this count is of, and no other. */
  readonly live: string;
  /** The parts the count is the sum of: one for every namespace chosen, up to the cap; one for a choice of every namespace and for a kind that lives in no namespace; none above the cap. Each is an `openKey` of the part. */
  readonly parts: readonly { readonly key: string; readonly scope: NamespaceScope }[];
};

/** One binding: the kinds that it counts in one namespace (or in none: every namespace, and the kinds that live in no namespace). */
type CountBinding = { readonly namespace: string | undefined; readonly types: readonly string[] };

/** What a slot's binding says of the kinds it counts, by the `openKey` of each; `undefined` while nothing is said (the binding is on its way, or not open). */
type SlotRead = {
  readonly counts: ReadonlyMap<string, ShellCount | null> | undefined;
  /** The parts whose count the host said is a lower bound, by key: at least this many. Never drawn; kept as size evidence (`countMemory.ts`). */
  readonly lower: ReadonlyMap<string, number> | undefined;
  /** The host answered: the answer is read again when a group is opened. */
  readonly behind: (() => Promise<void>) | undefined;
};

const NO_ENTRIES: readonly CountEntry[] = [];
const NO_COUNTS: SidebarCounts = new Map();
const NO_ANSWERS: ReadonlyMap<string, ShellCount | null> = new Map();
const NO_LOWER: ReadonlyMap<string, number> = new Map();
const NO_BINDINGS: readonly CountBinding[] = [];

/** The most bindings a sidebar holds: the one that is of no namespace, and one for each namespace of a choice (`MAX_NAMESPACE_READS`). */
export const MAX_COUNT_BINDINGS = MAX_NAMESPACE_READS + 1;

/**
 * One entry for each kind the catalog serves, in the order of the sidebar. A kind that lives in no namespace is counted in none, whatever is chosen (it counts the same in any scope, so a change of scope does not read it again). A namespaced kind is counted in
 * the namespaces chosen: one part for every namespace, the same part whether it is counted alone or as a piece of a sum. The graph has no count for several namespaces, so a choice of several is the sum of its parts, and above the cap it is not counted at all.
 *
 * An open list says how many its kind has in the scope it reads, and that answers this count only when this count is of that scope: a list of every namespace is not the count of a few, nor a list of a few the count of every namespace or of other ones.
 */
function entriesOf(plugin: string, connection: string, catalog: readonly ResourceType[], scope: NamespaceScope): readonly CountEntry[] {
  return KINDS.flatMap((kind) => {
    const served = catalog.find((candidate) => candidate.type === kind.type);
    if (served === undefined) {
      return [];
    }

    const counted = isNamespaced(served) ? scope : ALL_NAMESPACES;
    return [{
      page: kind.page,
      type: kind.type,
      live: openKey(plugin, connection, kind.type, counted),
      parts: countScopes(counted).map((part) => ({ key: openKey(plugin, connection, kind.type, part), scope: part })),
    }];
  });
}

/** The bindings that count the entries that are on screen: the kinds of one namespace (or of none) in one binding, the namespaces in order and the one of none first. At most `MAX_COUNT_BINDINGS`. */
function bindingsOf(entries: readonly CountEntry[], onScreen: ReadonlySet<string>): readonly CountBinding[] {
  const byNamespace = new Map<string, string[]>();
  for (const entry of entries) {
    if (!onScreen.has(entry.page)) {
      continue;
    }

    for (const part of entry.parts) {
      const namespace = namespacesOf(part.scope)[0] ?? '';
      byNamespace.set(namespace, [...(byNamespace.get(namespace) ?? []), entry.type]);
    }
  }

  if (byNamespace.size === 0) {
    return NO_BINDINGS;
  }

  return [...byNamespace.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a === '' ? -1 : b === '' ? 1 : a < b ? -1 : 1))
    .map(([namespace, types]) => ({ namespace: namespace === '' ? undefined : namespace, types: types.toSorted() }));
}

type FindCounts = NonNullable<GraphAnswers['find']['counts']>;

/**
 * What the host's row of one kind says: its count when it is exact, and nothing for any other word. A count that a bound stopped is a lower bound, which the sidebar cannot draw; a row with no count says why it has none (a type the history never recorded
 * and cannot count, a read that is still on its way, a refusal) and no zero stands for it.
 */
function countOf(row: FindCounts[number] | undefined): ShellCount | null {
  const count = row?.count;
  if (count === undefined || count.atLeast || !Number.isSafeInteger(count.n) || count.n < 0) {
    return null;
  }

  return count.n;
}

function readOf(plugin: string, connection: string, part: CountBinding, answer: GraphAnswers['find'] | undefined, { phase }: DataState, retry: () => Promise<void>): SlotRead {
  const scope: NamespaceScope = part.namespace === undefined ? ALL_NAMESPACES : { kind: 'oneOf', namespaces: [part.namespace] };
  const said = (count: (type: string) => ShellCount | null): ReadonlyMap<string, ShellCount | null> => new Map(part.types.map((type) => [openKey(plugin, connection, type, scope), count(type)] as const));
  switch (phase) {
    case 'ready': {
      const rows = answer?.counts;
      const lower = new Map(part.types.flatMap((type) => {
        const count = rows?.find((row) => row.type === type)?.count;
        return count?.atLeast === true && Number.isSafeInteger(count.n) && count.n >= 0 ? [[openKey(plugin, connection, type, scope), count.n] as const] : [];
      }));
      // Every answer is a snapshot to read again when a group is opened, whatever the state says of following: the host's watch of a find that counts names the root and not the types it counts, so a `live` state is not a promise that a count is told when it changes.
      return { counts: said((type) => countOf(rows?.find((row) => row.type === type))), lower, behind: retry };
    }
    // A kind the person may not list, and a read that failed, draw no number. They are not held: what the host cannot confirm is not drawn as a count.
    case 'denied':
    case 'failed':
    case 'unavailable':
    case 'not-found':
    case 'replaced':
      return { counts: said(() => null), lower: undefined, behind: undefined };
    case 'idle':
    case 'loading':
      return { counts: undefined, lower: undefined, behind: undefined };
  }
}

/** One slot: the binding that counts one namespace's kinds (or the kinds of none), or nothing for a slot with no part. */
function useCountSlot(plugin: string, connection: string | undefined, part: CountBinding | undefined): SlotRead {
  const binding = useMemo<Extract<PluginGraphBinding, { readonly read: 'find' }> | undefined>(() => {
    if (connection === undefined || part === undefined) {
      return undefined;
    }

    const request: GraphRequests['find'] = {
      target: { pluginID: plugin, route: { connection } },
      ...(part.namespace === undefined ? {} : { scope: [{ dimension: 'namespace', value: part.namespace }] }),
      count: { types: part.types },
    };
    return { source: 'graph', read: 'find', request };
  }, [plugin, connection, part]);
  const { data, state, refresh } = useBinding(binding);
  return useMemo(() => (part === undefined || connection === undefined ? { counts: undefined, lower: undefined, behind: undefined } : readOf(plugin, connection, part, data, state, refresh)), [plugin, connection, part, data, state, refresh]);
}

/**
 * What an entry draws: the open list's count when it has one (`null` too: a source that cannot count), and otherwise the sum of the parts the host counted. A part that was not answered yet draws the number the sidebar had for it, and none if it never had one; a
 * sum is drawn only when every part is known (a partial sum is a wrong count).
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

    // A part the host answered with no number is `null` and stays so: only a part that was not answered at all is what the sidebar had.
    return [entry.page, sumCounts(entry.parts.map((part) => (answers.has(part.key) ? answers.get(part.key) : recalledCount(part.key))))];
  }));
}

/**
 * The counts of the sidebar's entries, by the id of the page each entry opens: a number, an approximate number, or `null` (nothing to draw: not read yet, not exact, refused). The same map until a count changes. A number that is drawn is not blanked by anything that
 * is not a change of that number: a group that is opened (the bindings are asked again), a catalog that is read again and a sidebar that is mounted again (`countMemory.ts`). It is forgotten when the connection is no longer there, and not when it is being checked.
 */
export function useSidebarCounts({ plugin, connection, open, scope }: SidebarCountsInput): SidebarCounts {
  const reading = connection !== undefined;
  const route = useMemo<AccessRoute>(() => ({ connection: connection ?? '' }), [connection]);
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
  const lists = useSyncExternalStore(subscribeOpenCounts, getOpenCounts);

  // The scope is held by its key: a new object that says the same choice reads nothing again.
  const choice = scopeKey(scope);
  const entries = useMemo(() => (drawn === undefined ? NO_ENTRIES : entriesOf(plugin, route.connection, drawn, scopeOfKey(choice))), [plugin, route.connection, drawn, choice]);
  // The kinds on screen, as the same list for as long as the groups that are open are the same.
  const groupsKey = JSON.stringify(open);
  const bindings = useMemo(() => {
    if (!connected || catalog === undefined) {
      return NO_BINDINGS;
    }

    const groups = JSON.parse(groupsKey) as string[];
    return bindingsOf(entries, new Set(kindsOnScreen(groups).map((kind) => kind.page)));
  }, [connected, catalog, entries, groupsKey]);

  // Written out as nine calls: a tenth would be a binding the cap does not allow.
  const [r0, r1, r2, r3, r4, r5, r6, r7, r8] = [
    useCountSlot(plugin, connection, bindings[0]),
    useCountSlot(plugin, connection, bindings[1]),
    useCountSlot(plugin, connection, bindings[2]),
    useCountSlot(plugin, connection, bindings[3]),
    useCountSlot(plugin, connection, bindings[4]),
    useCountSlot(plugin, connection, bindings[5]),
    useCountSlot(plugin, connection, bindings[6]),
    useCountSlot(plugin, connection, bindings[7]),
    useCountSlot(plugin, connection, bindings[8]),
  ];
  const answers = useMemo(() => {
    const merged = new Map<string, ShellCount | null>();
    for (const read of [r0, r1, r2, r3, r4, r5, r6, r7, r8]) {
      for (const [key, count] of read.counts ?? NO_ANSWERS) {
        merged.set(key, count);
      }
    }

    return merged;
  }, [r0, r1, r2, r3, r4, r5, r6, r7, r8]);
  const lowers = useMemo(() => {
    const merged = new Map<string, number>();
    for (const read of [r0, r1, r2, r3, r4, r5, r6, r7, r8]) {
      for (const [key, n] of read.lower ?? NO_LOWER) {
        merged.set(key, n);
      }
    }

    return merged;
  }, [r0, r1, r2, r3, r4, r5, r6, r7, r8]);
  const behind = useMemo(() => [r0, r1, r2, r3, r4, r5, r6, r7, r8].flatMap((read) => (read.behind === undefined ? [] : [read.behind])), [r0, r1, r2, r3, r4, r5, r6, r7, r8]);

  // What the host last said is what the sidebar keeps when it is mounted again, and what a prefetch asks (`countMemory.ts`).
  useEffect(() => {
    for (const [key, count] of answers) {
      rememberCount(key, count, lowers.get(key));
    }
  }, [answers, lowers]);

  // A group that is opened is a person looking at the counts again: every answer is read again (the host reads an upstream at most once in 5 s, and says so when it declines).
  const groups = useRef(open);
  const stale = useRef(behind);
  useEffect(() => {
    stale.current = behind;
  }, [behind]);
  useEffect(() => {
    const before = groups.current;
    groups.current = open;
    if (open.some((group) => !before.includes(group))) {
      for (const read of stale.current) {
        read().catch(() => undefined);
      }
    }
  }, [open]);

  // The connection is not there any more: nothing it said is true. A connection that is being checked keeps its numbers.
  useEffect(() => {
    if (reading && !connected && readiness.phase !== 'checking') {
      forgetConnectionCounts(plugin, route.connection);
    }
  }, [reading, connected, readiness.phase, plugin, route.connection]);

  return useMemo(() => countsOf(entries, lists, answers), [entries, lists, answers]);
}
