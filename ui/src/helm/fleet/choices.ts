import { useCallback, useMemo } from 'react';

import { members, textOf } from '../fields';
import { changeIn, readRecordDocument, bytesOf, useStored, type Kind } from '../host';

import { addressMark, sourceId, type ChosenFor, type Source } from './newer';
import type { FleetRow } from './rows';

// Which source a person said a release is from. Helm does not store it. It is kept in the plugin's own saved data on this machine: the key of the connection, the namespace and the name of the release, its chart, the name of the source and a hash of its address, because another source can take the name. No address and no login is in it.
//
//   { "version": 1, "entries": { "<connection>": { "<namespace>/<release>": { "chart": "web", "source": "repo:lab", "address": "9f86d081884c7d65" } } } }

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

type Chosen = Pick<Source, 'name' | 'address'>;
type Release = Pick<FleetRow, 'cluster' | 'namespace' | 'name' | 'chart'>;
const nameOf = ({ namespace, name }: Release) => `${namespace}/${name}`;
/** The entries with this source for each of the releases, or with none. */
function withSource(entries: Entries, releases: readonly Release[], source: Chosen | undefined): Entries {
  const next: Record<string, Record<string, unknown>> = {}, saved = source && { source: sourceId(source.name), address: addressMark(source.address) };
  for (const release of releases) {
    const { cluster, chart } = release, own = next[cluster] ??= { ...members(entries[cluster]) };
    if (saved && chart) own[nameOf(release)] = { chart, ...saved }; else delete own[nameOf(release)];
  }
  return Object.fromEntries(Object.entries({ ...entries, ...next }).filter(([cluster, own]) => !next[cluster] || Object.keys(own as object).length > 0));
}

export type Choices = {
  readonly chosenFor: ChosenFor;
  /** Keeps the source of these releases, or forgets it. Answers why not. */
  readonly choose: (releases: readonly Release[], source: Chosen | undefined) => Promise<string | undefined>;
};
export function useChoices(plugin: string): Choices {
  const { store, snapshot: { value } } = useStored(plugin, KEY);
  const entries = useMemo(() => { const read = kind.admit(value); return read.kind === 'ready' ? read.document.entries : {}; }, [value]);
  // Another chart under the name of the release has another source.
  const chosenFor = useCallback<ChosenFor>(release => { const own = members(members(entries[release.cluster])?.[nameOf(release)]); return own && own.chart === release.chart ? `${textOf(own.source) ?? ''} ${textOf(own.address) ?? ''}` : undefined; }, [entries]);
  const choose = useCallback<Choices['choose']>(async (releases, source) => store ? changeIn(store, kind, before => ({ ...before, entries: withSource(before.entries, releases, source) })) : 'Not saved: needs a newer Omniview', [store]);
  return useMemo(() => ({ chosenFor, choose }), [chosenFor, choose]);
}
