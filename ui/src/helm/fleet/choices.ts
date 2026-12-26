import { useCallback, useEffect, useMemo, useRef } from 'react';

import { members, textOf } from '../fields';
import { changeIn, readRecordDocument, bytesOf, useStored, type Kind } from '../host';

import { tookId, type ChosenFor, type Source } from './newer';
import type { FleetRow } from './rows';

// Which source a person said a release is from. Helm does not store it. It is kept in the plugin's own saved data on this machine: the key of the connection, the namespace and the name of the release, its chart, when it began, its revision and where Omniview had taken it from by then, the name of the source and a hash of its address, because another source can take the name. No address and no login is in it.
//
//   { "version": 1, "entries": { "<connection>": { "<namespace>/<release>": { "chart": "web", "source": "repo:lab", "mark": "9f86d081884c7d65", "at": 5, "first": "2026-12-20T08:00:00.000Z" } } } }

const KEY = 'helm-sources.v1', VERSION = 1, MOST_BYTES = 512 * 1_024;
type Entries = Readonly<Record<string, unknown>>;
type Document = { readonly entries: Entries; readonly carried: Readonly<Record<string, unknown>> };
const kind: Kind<Document> = {
  admit(value) {
    const read = readRecordDocument(value, 'entries', VERSION);
    return read.kind === 'unreadable' ? read : { kind: 'ready', document: read.kind === 'empty' ? { entries: {}, carried: {} } : { entries: read.held, carried: read.carried } };
  },
  written: ({ entries, carried }) => ({ ...carried, version: VERSION, entries }),
  refusal: (before, after) => bytesOf(after.entries) > MOST_BYTES && bytesOf(after.entries) > bytesOf(before.entries) ? 'Too many saved sources' : undefined,
  unreadable: { newer: 'Saved by a newer version', malformed: 'Saved sources not readable' }, tooLarge: 'Too many saved sources',
};

type Chosen = Pick<Source, 'id' | 'mark'>;
type Release = Pick<FleetRow, 'cluster' | 'namespace' | 'name' | 'chart' | 'firstDeployed' | 'origin'> & { readonly revision?: number | undefined };
const nameOf = ({ namespace, name }: Release) => `${namespace}/${name}`;
/** The entries with this source for each of the releases, or with none. */
function withSource(entries: Entries, releases: readonly Release[], source: Chosen | undefined): Entries {
  const next: Record<string, Record<string, unknown>> = {}, saved = source && { source: source.id, mark: source.mark };
  for (const release of releases) {
    const { cluster, chart, firstDeployed, origin, revision } = release, own = next[cluster] ??= { ...members(entries[cluster]) };
    if (saved && chart) own[nameOf(release)] = { chart, ...saved, ...(revision ? { at: revision } : {}), ...(firstDeployed ? { first: firstDeployed } : {}), ...(origin ? { took: tookId(origin) } : {}) }; else delete own[nameOf(release)];
  }
  return Object.fromEntries(Object.entries({ ...entries, ...next }).filter(([cluster, own]) => !next[cluster] || Object.keys(own as object).length > 0));
}

const entryOf = (entries: Entries, release: Release) => members(members(entries[release.cluster])?.[nameOf(release)]);
type Entry = Readonly<Record<string, unknown>>;
/** Omniview took the release from another source than the one that was known then. A page can show an older revision than the one that a person chose for, and that ends nothing. */
const isPassed = (own: Entry, { chart, origin, revision }: Release) => own.chart === chart && origin !== undefined && own.took !== tookId(origin) && (typeof own.at !== 'number' || (revision ?? 0) > own.at);
/** That choice is over for good: it does not come back when a later revision has no known source. Of one that was saved without its revision nobody knows that. */
const isOver = (entries: Entries, release: Release) => { const own = entryOf(entries, release); return own !== undefined && typeof own.at === 'number' && isPassed(own, release); };

export type Choices = {
  readonly chosenFor: ChosenFor;
  /** Keeps the source of these releases, or forgets it. Answers why not. */
  readonly choose: (releases: readonly Release[], source: Chosen | undefined) => Promise<string | undefined>;
};
/** `rows`: the releases on the page, of which a choice that is over is deleted. */
export function useChoices(plugin: string, rows: readonly Release[]): Choices {
  const { store, snapshot: { value } } = useStored(plugin, KEY);
  const entries = useMemo(() => { const read = kind.admit(value); return read.kind === 'ready' ? read.document.entries : {}; }, [value]);
  // Another chart under the name of the release has another source.
  const chosenFor = useCallback<ChosenFor>(release => { const own = entryOf(entries, release), first = textOf(own?.first), took = release.origin && tookId(release.origin);
    // One that was removed and made anew has another beginning, and nobody chose for it.
    if (own && own.chart === release.chart && !isPassed(own, release) && (!first || !release.firstDeployed || first === release.firstDeployed)) return `${textOf(own.source) ?? ''} ${textOf(own.mark) ?? ''}`;
    return took;
  }, [entries]);
  // One that cannot be saved is not tried again for each new list of rows.
  const tried = useRef<Entries>(undefined);
  useEffect(() => {
    if (store && tried.current !== entries && rows.some(row => isOver(entries, row))) { tried.current = entries; void changeIn(store, kind, before => ({ ...before, entries: withSource(before.entries, rows.filter(row => isOver(before.entries, row)), undefined) })); }
  }, [store, entries, rows]);
  const choose = useCallback<Choices['choose']>(async (releases, source) => store ? changeIn(store, kind, before => ({ ...before, entries: withSource(before.entries, releases, source) })) : 'Not saved: needs a newer Omniview', [store]);
  return useMemo(() => ({ chosenFor, choose }), [chosenFor, choose]);
}
