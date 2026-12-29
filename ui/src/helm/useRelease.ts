import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { connectionIdentity } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import type { IsNamespaced, ObjectGlyph, ObjectLogo } from './contribution';
import { homeIn, useChosenConnection } from './host';
import { momentsOf } from './live';
import { factsOf, storedTextOf } from './record';
import { liveOf, manifestOf, releaseOf, RELEASES_PAGE } from './releases';
import { newestOf, useAsked, useLive, useNow, useRows, type PageConnection } from './source';
import { valueOf, type ObjectRef, type Params, type StoredObject } from './views/facts';
import { isWorkload } from './views/objects';

// What every page about one release reads: its record, and its objects as the cluster has them.

/** The parameters of a page: text only, and none that is empty. */
export const written = (params: Params): Record<string, string> => Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]));
export const copy = (text: string) => navigator.clipboard.writeText(text);

/** The conditions that the list of a connection was left with. They are no part of a release's address: one release is one tab, wherever it was opened from. */
const left = new Map<string, Record<string, string>>();
export const keepList = (connection: string, conditions: Record<string, string>) => { left.set(connection, conditions); };
/** The list as a person left it. */
export const listTarget = (connection: string | undefined) => ({ page: RELEASES_PAGE, params: left.get(connection ?? '') });

/** The connection that every page of the plugin reads for this route, by the name that all of them say. */
export function usePageConnection({ plugin, route }: CustomPageContextV1): PageConnection {
  const { chosen, named, pending, unchosen } = useChosenConnection(plugin, route.connection);
  const id = chosen?.id, label = named ?? '', home = homeIn(chosen);
  return useMemo(() => ({ id, label, identity: id === undefined ? undefined : connectionIdentity({ plugin, key: id, name: label }), home, pending, unchosen }), [plugin, id, label, home, pending, unchosen]);
}

/** `counting`: the clock moves each second. `looks`: the page shows the objects in the cluster, so they are followed. */
export function useRelease(context: CustomPageContextV1, { objectGlyph, objectLogo, isNamespaced }: { readonly objectGlyph: ObjectGlyph; readonly objectLogo: ObjectLogo; readonly isNamespaced: IsNamespaced }, counting = false, looks = true) {
  const { plugin, route: { params: { namespace = '', name = '' } } } = context;
  const connected = usePageConnection(context);
  const { id } = connected;
  const wide = useMemo(() => releaseOf(plugin, id, namespace, name), [plugin, id, namespace, name]);
  const { records, binding, snapshot, now: read, reading, refresh, refreshing, connection: connectedTo, needs, reach } = useRows(plugin, connected, wide);
  const [row] = snapshot.rows;
  // The objects are read as the record is, and only for a release that is there.
  const there = row !== undefined;
  const { answer: live, followed, refresh: readAgain, refreshing: readingAgain } = useLive(useMemo(() => looks && there && binding ? liveOf(binding) : undefined, [looks, there, binding]), reach);
  const record = row && records?.[0];
  const body = record?.record.body;
  // Every delivery of the record is another object. The questions about it stay the same ones.
  const [subject, setSubject] = useState(record);
  if (record && subject?.key !== record.key) setSubject(record);
  const authority = subject?.record.reference.address.authority;
  const connection = useMemo(() => ({
    ...connectedTo, objectGlyph, isNamespaced, logo: authority ? (ref: ObjectRef) => isWorkload(ref) ? objectLogo(ref, { authority, namespace: ref.namespace ?? namespace, name: ref.name }) : undefined : undefined,
  }), [connectedTo, objectGlyph, isNamespaced, objectLogo, authority, namespace]);
  const answer = valueOf(live);
  const now = useNow(useMemo(() => newestOf([read, ...momentsOf(answer)]), [read, answer]), counting);
  const facts = useMemo(() => row && factsOf(row, body, { connection, now, reading, live, followed }), [row, body, connection, now, reading, live, followed]);
  // A change is asked of the cluster the page reads, and of none while it reads none.
  return { id, connection, facts, subject: subject && subject.route.connection === id ? subject : undefined, snapshot, needs, reach, now, reading, followed, refresh, readAgain, refreshing: refreshing || readingAgain };
}

/** The stored text of one object of one revision. Nothing is asked until a person opens it. `older`: a hook can have another name there. */
export function useStored(plugin: string, record: Parameters<typeof manifestOf>[1] | undefined, release: { readonly namespace: string; readonly name: string }, revision: number | undefined, given: StoredObject | undefined, older = false) {
  const { namespace, name } = release;
  const object = useMemo(() => older && given?.was ? { ...given, ref: { ...given.ref, name: given.was } } : given, [older, given]);
  const binding = useMemo(() => record && revision && object ? manifestOf(plugin, record, revision, object) : undefined, [plugin, record, revision, object]);
  const read = useCallback((body: unknown) => revision && object ? storedTextOf(body, { namespace, name }, revision, object) : undefined, [namespace, name, revision, object]);
  const answer = useAsked(binding, `list secrets in ${namespace}`, read);
  return binding && answer;
}
/** The same object of a manifest for as long as its name is the same, however often the facts are made again. */
export function useKept(object: StoredObject | undefined): StoredObject | undefined {
  const [kept, setKept] = useState(object);
  if (kept?.id === object?.id) return kept;
  setKept(object);
  return object;
}
