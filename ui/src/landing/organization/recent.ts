import { useConnectionReadiness, type PluginData } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo } from 'react';

import { useChosenConnection } from '../../connection';
import type { ContextV1, PageV1 } from '../../contract/v1';
import { isObject } from '../../kinds/object';

import { bytesOf, LIMITS, readDocument, writable } from './schema';
import { changeIn, storeOf, useStored, type Admission, type Kind } from './store';

// The connections the person opened lately, as this plugin keeps them in its own saved data: ONE JSON document under the key `recent.v1`, apart from `organization.v1` because it is written WITHOUT a click, so it must never conflict with what the
// person edits. It keeps the rule of `schema.ts` (`readDocument`: reading is shape, a later version or a document that is not the shape of this version is never interpreted and never written over, what it does not know is carried at every depth),
// with the one exception that rule names for a BOUNDED LOG: the oldest valid entries drop off when a write is made, while the items that are not entries are still carried. It is written through the same engine as the organization (`store.ts`,
// `changeIn`: one line of changes for the store, a write made again on the document that won a race, at most four more times). Nothing of it is given to another plugin: the facts of the connection menu hold none of it, and the privacy rule of the
// organization covers it.
//
//   { "version": 1, "entries": [ { "key": "<the connection's key>", "at": <when it was last opened, ms since the epoch> }, … ] }      newest first
//
// WHAT "RECENT" MEANS: a page of the connection was on screen while it was connected. A tab restored from the saved session counts the moment its page is shown; a connection that is connected but whose page was never shown does not. The host keeps a
// list of its own for its Home (per window, not saved); this one is saved and shared by every window: two lists, a product decision for later.
//
// CHEAP, because nothing waits for a click: a window makes an attempt for a connection only when it is not the connection it last tried within the `THROTTLE` (moving about one connection writes once; going to another and back writes again, so that
// the newest open is first), nothing is written when the connection is already the newest entry with a time younger than that (another window recorded it), nothing while the store has not answered its first read or cannot read the key (the
// subscription of the page makes it answer, and the answer tries again), and there is no retry of its own: the four of the engine are all there are.

/** The key of the plugin's saved data that holds the document. */
export const RECENT_KEY = 'recent.v1';

const VERSION = 1;

/**
 * What binds a WRITER: the most recent connections kept (the plan's 100, the mock's `LIMIT.recent`; the older ones drop off as a write is made), a key held to the length the organization holds it to (`LIMITS.key`), and the document at most `bytes`
 * bytes of JSON text (what this build writes is about 16 KB at the most: 100 entries, each a key of at most 128 bytes and a time).
 */
export const RECENT_LIMITS = { entries: 100, bytes: 64 * 1_024 } as const;

/** How long an open stands for the ones after it: a connection recorded this lately, by this window or by another, is not recorded again. */
export const THROTTLE = 10 * 60 * 1_000;

/** One connection's entry as this build reads it, and the entry as it was stored (kept, so that a member it has no meaning for, a `count` an earlier build wrote, is written back as it was). */
export type Entry = {
  readonly key: string;
  /** When the connection was last opened: milliseconds since the epoch. */
  readonly at: number;
  readonly item: Readonly<Record<string, unknown>>;
};

export type RecentV1 = {
  readonly version: typeof VERSION;
  /** The `entries` member as it was read, item by item: an entry, or an item this build cannot read (kept as it was, never shown, never dropped). */
  readonly items: readonly unknown[];
  /** The entries this build can read, one for each connection (its newest), newest first. */
  readonly entries: readonly Entry[];
  /** The members of the document that this build has no meaning for, kept as they were read and written back as they were. */
  readonly carried: Readonly<Record<string, unknown>>;
};

/** The entry an item says: it has a key (text, not empty) and a time (a finite number). Nothing else is read. */
function entryOf(item: unknown): Entry | undefined {
  if (!isObject(item)) {
    return undefined;
  }

  const { key, at } = item;
  return typeof key === 'string' && key !== '' && typeof at === 'number' && Number.isFinite(at) ? { key, at, item } : undefined;
}

function make(carried: Readonly<Record<string, unknown>>, items: readonly unknown[]): RecentV1 {
  const newest = new Map<string, Entry>();
  for (const entry of items.flatMap((item) => entryOf(item) ?? [])) {
    const seen = newest.get(entry.key);
    if (seen === undefined || entry.at > seen.at) {
      newest.set(entry.key, entry);
    }
  }

  // The sort is stable: entries stamped alike stay in the order they were stored in.
  return { version: VERSION, items, carried, entries: [...newest.values()].sort((a, b) => b.at - a.at) };
}

export const EMPTY: RecentV1 = make({}, []);

/** What admission makes of a stored value (`readDocument`): the recent connections, or the reason they are not read (and so never written over). */
export function admit(value: unknown): Admission<RecentV1> {
  const read = readDocument(value, 'entries', VERSION);
  if (read.kind === 'unreadable') {
    return read;
  }

  return { kind: 'ready', document: read.kind === 'empty' ? EMPTY : make(read.carried, read.held) };
}

/** What a change says of a document it cannot read, that the host refused as too large or that a limit refuses: nobody is told (an open is recorded without a click), so these are for a test and for the console of whoever looks. */
export const SENTENCES = {
  newer: 'Your recent connections were written by a newer version of this plugin, so they are left as they are.',
  malformed: 'Your recent connections could not be read, so they are left as they are.',
  tooLarge: 'Your recent connections are too large to add to.',
  key: 'That connection cannot be recorded.',
} as const;

/** The JSON that the store holds for the recent connections: the members of a later slice as they were read, the version and the entries as they were read and changed. */
export const documentOf = ({ items, carried }: RecentV1): Readonly<Record<string, unknown>> => ({ ...carried, version: VERSION, entries: items });

/**
 * Whether a write may be made: the size binds the WRITER, as the organization's does. A write that makes the document pass `RECENT_LIMITS.bytes` and makes it larger than it was is refused with its sentence; one that leaves it no larger is
 * allowed, even where it is past the limit already (another tool took it there), so that the next write is not stuck behind it. (The count is not refused: a bounded log drops its oldest entries instead, `record`.)
 */
export function refusal(before: RecentV1, after: RecentV1): string | undefined {
  const size = bytesOf(documentOf(after));
  return size > RECENT_LIMITS.bytes && size > bytesOf(documentOf(before)) ? SENTENCES.tooLarge : undefined;
}

/** Whether a time stamped `at` stands for an open at `now`: it is younger than the throttle and not in the future (a clock that was put back must not hold the record for ever). */
const fresh = (now: number, at: number): boolean => now >= at && now - at < THROTTLE;

/**
 * Records that a connection was opened at `now`: its entry comes first, with the time and the members it had that this build does not know (a `count` an earlier build wrote is carried as it was). Nothing to change (`current` itself) when the
 * connection is ALREADY the newest entry with a time younger than the throttle: any other case is a write, so that going from A to B and back to A puts A first. Every other entry stays as it was, but the oldest past `RECENT_LIMITS.entries`
 * (and an older entry of the same connection), which drop off; an item that is not an entry is kept where it is. A key a writer may not write (empty, or past `LIMITS.key`) is a sentence.
 */
export const record =
  (key: string, now: number) =>
  (current: RecentV1): RecentV1 | string => {
    const known = current.entries.find((entry) => entry.key === key);
    if (known !== undefined && known === current.entries[0] && fresh(now, known.at)) {
      return current;
    }

    if (key === '' || bytesOf(key) - 2 > LIMITS.key) {
      return SENTENCES.key;
    }

    const kept = new Set<unknown>(
      current.entries
        .filter((entry) => entry.key !== key)
        .slice(0, RECENT_LIMITS.entries - 1)
        .map(({ item }) => item),
    );
    const entry = { ...known?.item, key, at: now };
    return make(current.carried, [entry, ...current.items.filter((item) => kept.has(item) || entryOf(item) === undefined)]);
  };

/** Mixes connections opened elsewhere (the import's) into the log, by time: one that has an entry keeps it, and one offered takes only a FREE place of the log's `RECENT_LIMITS.entries`, the newest first, so that what is held is never pushed out. Nothing to add: `current` itself. */
export const merge =
  (more: ReadonlyArray<Pick<Entry, 'key' | 'at'>>) =>
  (current: RecentV1): RecentV1 | string => {
    const have = new Set(current.entries.map(({ key }) => key));
    const fresh = more.filter(({ key }) => !have.has(key)).sort((a, b) => b.at - a.at).slice(0, Math.max(0, RECENT_LIMITS.entries - have.size));
    if (!fresh.every(({ key }) => writable(key))) {
      return SENTENCES.key;
    }

    const all = [...current.entries, ...fresh.map(({ key, at }) => ({ key, at, item: { key, at } }))].sort((a, b) => b.at - a.at);
    return fresh.length === 0 ? current : make(current.carried, [...all.map(({ item }) => item), ...current.items.filter((item) => entryOf(item) === undefined)]);
  };

/** Every operation on the document, by name: `recent.test.tsx` makes each one over a document full of what this build does not know, and fails when one is added here and not there. */
export const operations = { record, merge } as const;

const kind: Kind<RecentV1> = { admit, written: documentOf, refusal, unreadable: SENTENCES, tooLarge: SENTENCES.tooLarge };

/** A change of the recent connections (`changeIn`). */
export const change = (store: PluginData, operation: (current: RecentV1) => RecentV1 | string): Promise<string | undefined> => changeIn(store, kind, operation);

/** The connection this window last tried to record, and when, for each store: the memory that holds a window to one attempt for a connection each `THROTTLE`. */
const last = new WeakMap<PluginData, { readonly key: string; readonly at: number }>();

/**
 * Records that a connection was opened, if it is time to: this window did not try for this very connection within the throttle (it tried for another since, or not at all), the store has answered (nothing is read, refreshed or waited for
 * here: a store that has not answered is left, and the page's subscription calls this again when it does) and the document stored says the connection is not already the newest with a young time (`record`). The attempt is the memory's even
 * where nothing is written. `now` is the clock, for a test.
 */
export async function recordOpen(store: PluginData, key: string, now: number = Date.now()): Promise<void> {
  const held = last.get(store);
  if ((held !== undefined && held.key === key && fresh(now, held.at)) || store.getSnapshot().phase !== 'ready') {
    return;
  }

  last.set(store, { key, at: now });
  await changeIn(store, kind, record(key, now));
}

const NONE: ReadonlyMap<string, number> = new Map();

/** When each connection was last opened (ms since the epoch), newest first: nothing for a document that is not read. */
export const openedOf = (value: unknown): ReadonlyMap<string, number> => {
  const admitted = admit(value);
  return admitted.kind === 'ready' ? new Map(admitted.document.entries.map(({ key, at }) => [key, at])) : NONE;
};

/** When each connection was last opened, from the host's saved data of this plugin, followed across windows; nothing where the host has no `pluginData`, or where the caller is not `enabled` (it then subscribes to nothing). */
export function useRecent(plugin: string, enabled = true): ReadonlyMap<string, number> | undefined {
  const { store, snapshot } = useStored(plugin, RECENT_KEY, enabled);
  return useMemo(() => (store === undefined ? undefined : openedOf(snapshot.value)), [store, snapshot.value]);
}

/**
 * Records the open of the connection a page reads, while that page is on screen and the connection is connected: the data hook of a page of a connection runs it (`recorded`). The host draws a page that is not on screen (another tab's, which
 * it keeps) with its effects stopped, so the effect runs when the page comes on screen, again when it goes to another page of the plugin, and when the connection comes to be connected: each is ONE attempt, which the hold of `recordOpen`
 * limits. A store that has not answered yet is waited for, once, by a subscription that also makes it read (the answer is that page view's one chance, and the subscription is let go of then); a store that has answered is not subscribed to,
 * so what another window writes starts no record here. A host that predates `pluginData` records nothing.
 */
export function useRecordOpen({ plugin, route }: Pick<ContextV1, 'plugin' | 'route'>): void {
  const { chosen } = useChosenConnection(plugin, route.connection);
  const id = chosen?.id;
  const { phase } = useConnectionReadiness({ pluginID: plugin, connectionID: id ?? '', enabled: id !== undefined });
  const open = phase === 'connected' ? id : undefined;
  useEffect(() => {
    const store = storeOf(plugin, RECENT_KEY);
    if (store === undefined || open === undefined) {
      return undefined;
    }

    if (store.getSnapshot().phase === 'ready') {
      void recordOpen(store, open);
      return undefined;
    }

    const stop = store.subscribe(() => {
      if (store.getSnapshot().phase === 'ready') {
        stop();
        void recordOpen(store, open);
      }
    });
    return stop;
  }, [plugin, open, route]);
}

/** A page of a connection whose data hook records the open first (`useRecordOpen`); the page is otherwise the one given. */
export function recorded<Page extends { readonly usePage: (context: ContextV1) => unknown }>(page: Page): Page {
  return {
    ...page,
    usePage: (context: ContextV1) => {
      useRecordOpen(context);
      return page.usePage(context);
    },
  };
}

/** `recorded` for each page that has a data hook, and the pages that have none (a custom page: the landing's) as they are. */
export const recordedEach = (pages: Readonly<Record<string, PageV1>>): Readonly<Record<string, PageV1>> =>
  Object.fromEntries(Object.entries(pages).map(([id, page]) => [id, page.kind === 'custom' ? page : recorded(page)]));
