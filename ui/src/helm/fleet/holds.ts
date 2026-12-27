import { useCallback, useEffect, useMemo, useRef } from 'react';

import { members, textOf } from '../fields';
import { bytesOf, changeIn, readRecordDocument, useStored, type Kind } from '../host';

import type { Cluster, FleetRow } from './rows';

// The releases that a person keeps at the version that they have. Updates then offers nothing for them, and no page marks them as behind. It stops no upgrade that somebody asks for.
// A hold is the word of a person about one installation in one cluster. Only a fact ends it: a later revision that is deployed at another version, a later first deployment, or the person himself. That something is not there proves nothing: a list can be cut, a server can be restored, and another window can be ahead of this one.
// It is kept in the plugin's own saved data on this machine. The cluster is told by the identity that it gave of itself, so a context can get another name, and one that is pointed at another cluster takes no hold with it.
//
//   { "version": 1, "entries": { "<identity of the cluster>": { "<namespace>/<release>": { "chart": "web", "at": "1.2.0", "revision": 3, "since": "2026-12-01T08:00:00.000Z", "seen": "2026-12-24" } } } }

const KEY = 'helm-holds.v1', VERSION = 1, MOST_BYTES = 512 * 1_024, MOST = 2_000;
const DAY = 86_400_000, FORGOTTEN = 90 * DAY, SEEN_AGAIN = 7 * DAY;
type Entries = Readonly<Record<string, unknown>>;
type Document = { readonly entries: Entries; readonly carried: Readonly<Record<string, unknown>> };
const kind: Kind<Document> = {
  admit(value) {
    const read = readRecordDocument(value, 'entries', VERSION);
    return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? { entries: {}, carried: {} } : { entries: read.held, carried: read.carried } };
  },
  written: ({ entries, carried }) => ({ ...carried, version: VERSION, entries }),
  refusal: (before, after) => bytesOf(after.entries) > MOST_BYTES && bytesOf(after.entries) > bytesOf(before.entries) ? 'Too many holds' : undefined,
  unreadable: { newer: 'Saved by a newer version', malformed: 'Saved holds not readable' }, tooLarge: 'Too many holds',
};

export type Holdable = Pick<FleetRow, 'identity' | 'identified' | 'namespace' | 'name' | 'chart' | 'version' | 'revision' | 'status' | 'firstDeployed'>;
/** Whether a person holds a release. `unsure`: something is held, and it is not known yet which cluster this one is in. */
export type HoldOf = (release: Holdable) => 'held' | 'unsure' | undefined;
export const nobody: HoldOf = () => undefined;
/** Why a release cannot be held. A login that may not see which cluster it reaches gives none that a hold could belong to. */
export const holdRefusal = ({ identity, chart, version }: Holdable) => !identity ? 'Cluster not identified' : !chart || !version ? 'Version not known' : undefined;

const nameOf = ({ namespace, name }: Pick<Holdable, 'namespace' | 'name'>) => `${namespace}/${name}`;
/** Whether this row proves that a hold is over. A row can also be of before the hold, and an upgrade can go on or fail and be taken back. */
function isOver(saved: unknown, { chart, version, revision, status, firstDeployed }: Holdable): boolean {
  const own = members(saved);
  if (!own) return true;
  if (firstDeployed && typeof own.since === 'string' && Date.parse(firstDeployed) > Date.parse(own.since)) return true;
  return status === 'Deployed' && typeof own.revision === 'number' && revision > own.revision && chart !== undefined && version !== undefined && (own.chart !== chart || own.at !== version);
}
const savedFor = (entries: Entries, release: Holdable) => release.identity === undefined ? undefined : members(entries[release.identity])?.[nameOf(release)];
/** The entries with one more or one less for each of the releases. */
function changed(entries: Entries, releases: readonly Holdable[], saved: (release: Holdable, last: unknown) => unknown): Entries {
  const next: Record<string, Record<string, unknown>> = {};
  for (const release of releases) {
    if (release.identity === undefined) continue;
    const own = next[release.identity] ??= { ...members(entries[release.identity]) }, name = nameOf(release), entry = saved(release, own[name]);
    if (entry === undefined) delete own[name]; else own[name] = entry;
  }
  return Object.fromEntries(Object.entries({ ...entries, ...next }).filter(([cluster]) => !next[cluster] || Object.keys(next[cluster]).length > 0));
}

/** The names with their entries of each cluster in the document. */
const each = (entries: Entries) => Object.entries(entries).flatMap(([identity, own]) => Object.entries(members(own) ?? {}).map(([name, entry]) => ({ identity, name, entry })));
type Entry = ReturnType<typeof each>[number];
const seenOf = ({ entry }: Entry) => { const seen = members(entry)?.seen, at = typeof seen === 'string' ? Date.parse(seen) : NaN; return Number.isNaN(at) ? 0 : at; };
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
/** Makes room, and only of holds whose release nobody saw for long, the longest first. */
function bounded(entries: Entries, now: number): Entries {
  const all = each(entries), over = all.length - MOST;
  return over <= 0 ? entries : without(entries, all.filter(item => now - seenOf(item) > FORGOTTEN).sort((a, b) => seenOf(a) - seenOf(b)).slice(0, over));
}

/** What was read of one cluster, as far as it can end a hold. */
export type HeldIn = Pick<Cluster, 'identity' | 'identified' | 'old'> & { readonly rows: readonly Omit<Holdable, 'identity' | 'identified'>[] };
/** What the rows say of the holds: which are over, and which releases are there after they were last seen long ago. */
export function toldBy(entries: Entries, clusters: readonly HeldIn[], now: number): { readonly ended: readonly Entry[]; readonly seen: readonly Entry[] } {
  const ended: Entry[] = [], seen: Entry[] = [];
  for (const { identity, identified, old, rows } of clusters) {
    // Only what was read from this very cluster is a fact.
    const own = identity === undefined || identified !== true || old ? undefined : members(entries[identity]);
    if (!identity || !own || !Object.keys(own).length) continue;
    for (const row of rows) {
      const name = nameOf(row), entry = own[name];
      if (entry === undefined) continue;
      const item = { identity, name, entry };
      if (isOver(entry, { ...row, identity, identified })) ended.push(item); else if (now - seenOf(item) > SEEN_AGAIN) seen.push(item);
    }
  }
  return { ended, seen };
}
/** The entries with the day of today for these. What another window saved since stays as it is. */
function touched(entries: Entries, seen: readonly Entry[], now: number): Entries {
  const next: Record<string, unknown> = { ...entries };
  for (const { identity, name, entry } of seen) {
    const own = members(next[identity]);
    if (own && JSON.stringify(own[name]) === JSON.stringify(entry)) next[identity] = { ...own, [name]: { ...members(entry), seen: dayOf(now) } };
  }
  return next;
}
function without(entries: Entries, ended: readonly Entry[]): Entries {
  const next = { ...entries };
  for (const { identity, name, entry } of ended) {
    const own = members(next[identity]);
    // What another window saved since is another hold.
    if (!own || JSON.stringify(own[name]) !== JSON.stringify(entry)) continue;
    const { [name]: _, ...rest } = own;
    if (Object.keys(rest).length) next[identity] = rest; else delete next[identity];
  }
  return next;
}

export type Holds = {
  readonly holdOf: HoldOf;
  /** The version that a release is held at. While an upgrade goes on it can have another one. */
  readonly heldAt: (release: Holdable) => string | undefined;
  /** Something of this name is held in one of the clusters. */
  readonly heldSomewhere: (release: Pick<Holdable, 'namespace' | 'name'>) => boolean;
  /** Holds these releases at the version that they have, or lets them go. Answers why not. */
  readonly hold: (releases: readonly Holdable[], on: boolean) => Promise<string | undefined>;
  /** The first read goes on, so nobody knows yet what is held. */
  readonly waiting: boolean;
  /** What is saved cannot be read, so a release can be held and nobody knows it. */
  readonly fault?: string | undefined;
  readonly retry: () => void;
};
export function useHolds(plugin: string, clusters: readonly HeldIn[]): Holds {
  const { store, snapshot: { phase, value } } = useStored(plugin, KEY);
  const { entries, fault } = useMemo((): { readonly entries: Entries; readonly fault: string | undefined } => {
    const read = kind.admit(value);
    return read.kind === 'ready' ? { entries: read.document.entries, fault: phase === 'error' ? 'Holds not read' : undefined } : { entries: {}, fault: kind.unreadable[read.why] };
  }, [phase, value]);
  const some = Object.keys(entries).length > 0;
  const holdOf = useCallback<HoldOf>(release => !isOver(savedFor(entries, release), release) ? 'held' : some && release.identified === undefined && release.identity === undefined ? 'unsure' : undefined, [entries, some]);
  const heldAt = useCallback<Holds['heldAt']>(release => holdOf(release) === 'held' ? textOf(members(savedFor(entries, release))?.at) : undefined, [entries, holdOf]);
  const heldSomewhere = useCallback<Holds['heldSomewhere']>(release => Object.values(entries).some(own => members(own)?.[nameOf(release)] !== undefined), [entries]);
  const hold = useCallback<Holds['hold']>(async (releases, on) => {
    const refusal = on ? releases.map(holdRefusal).find(why => why !== undefined) : undefined;
    if (refusal) return refusal;
    if (!store) return 'Not saved: needs a newer Omniview';
    const now = Date.now();
    return changeIn(store, kind, before => {
      const next = bounded(changed(before.entries, releases, ({ chart, version, revision, firstDeployed }) => on ? { chart, at: version, revision, ...(firstDeployed ? { since: firstDeployed } : {}), seen: dayOf(now) } : undefined), now);
      return on && each(next).length > MOST ? 'Too many holds' : { ...before, entries: next };
    });
  }, [store]);
  const retry = useCallback(() => { void store?.refresh(); }, [store]);
  // One try for each thing that is to be saved: where nothing can be, an ended hold says nothing anyway.
  const tried = useRef('');
  useEffect(() => {
    if (!store || phase !== 'ready') return;
    const now = Date.now(), { ended, seen } = toldBy(entries, clusters, now), key = JSON.stringify([ended, seen]);
    if ((!ended.length && !seen.length) || tried.current === key) return;
    tried.current = key;
    void changeIn(store, kind, before => ({ ...before, entries: touched(without(before.entries, ended), seen, now) }));
  }, [store, phase, entries, clusters]);
  return useMemo(() => ({ holdOf, heldAt, heldSomewhere, hold, waiting: store !== undefined && phase === 'loading', fault, retry }), [holdOf, heldAt, heldSomewhere, hold, store, phase, fault, retry]);
}
