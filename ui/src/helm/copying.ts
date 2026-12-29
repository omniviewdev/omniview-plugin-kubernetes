import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, valueToJSON, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useTypeIn } from './connected';
import { count, each, members, textOf } from './fields';
import { useSubject, type Place } from './fleet/beside';
import { connectionName } from './host';
import { refusalOf, requestFor, usePlan } from './operate';
import type { Startable } from './operations';
import type { Choice } from './views/choice';
import type { CopyTable, CopyWhy } from './views/copying';
import type { Params } from './views/facts';
import type { Refusal } from './views/operations';
import { writtenIn } from './views/place';
import { helmStatusOf } from './views/words';
import { sourceOf } from './wizard';

// A new release after one that runs, perhaps in another cluster. The first cluster lends its revision by a ticket, and the plugin sorts its values. The page has their names and why each is left out, and no value.

export const PLAN_COPY = 'helm.release.copy.plan';
/** The release that a new one is made after, in the address of an install. */
export const copyParams = ({ cluster, namespace, name }: Place) => ({ fromCluster: cluster, fromNamespace: namespace, fromName: name });
/** What a copy is called on its page. */
export const copyTitle = (name: string) => `Copy ${name}`;
export const copyIn = ({ fromCluster: cluster, fromNamespace: namespace, fromName: name }: Params): Place | undefined => cluster && namespace && name ? { cluster, namespace, name } : undefined;

/** What a person decided about a copy. It stays with the text that was typed. */
export type CopyDraft = { readonly from: Place; readonly leave: readonly string[]; readonly unnamed: boolean; /** The stored revision that it was decided for. */ readonly record: string | undefined };

/** An empty value takes the default of the chart away, so it is decided, and no value of the person. */
const wroteAt = (decided: unknown) => ({ typed: decided === 'typed' || decided === 'empty', empty: decided === 'empty' });
/** The table as it is with a text that nobody checked yet. */
function withText(table: CopyTable, text: string): CopyTable {
  const at = writtenIn(text);
  if (!at) return table;
  const wrote = (path: string) => wroteAt(at(path));
  return { ...table, left: table.left.map(row => ({ ...row, ...wrote(row.path) })), copied: table.copied.map(row => ({ ...row, ...wrote(row.path) })) };
}
const reasons: readonly CopyWhy[] = ['secret', 'address', 'place', 'unknown'];
export function copyTableOf(answer: Value, of: Place): Startable<CopyTable> | undefined {
  const fields = members(valueToJSON(answer)), from = members(fields?.from), name = textOf(from?.name), namespace = textOf(from?.namespace), revision = count(from?.revision), uid = textOf(from?.uid);
  // Nothing is planned with values of another release, or where one that is left out cannot be read.
  if (!fields || name !== of.name || namespace !== of.namespace || !revision || !uid || !Array.isArray(fields.left) || !Array.isArray(fields.copied)) return undefined;
  const left = each(fields.left, item => { const path = textOf(item.path), why = reasons.find(word => word === item.why); return path && why ? { path, why, entries: count(item.entries), ...wroteAt(item.decided) } : undefined; });
  const copied = each(fields.copied, item => { const path = textOf(item.path); return path ? { path, ...wroteAt(item.decided) } : undefined; });
  if (left.length !== fields.left.length || copied.length !== fields.copied.length) return undefined;
  return { execute: undefined, plan: { from: { name, namespace, revision, uid, chart: textOf(from?.chart), version: textOf(from?.chartVersion), status: helmStatusOf(textOf(from?.status) ?? '') }, left, copied, unnamed: count(fields.unnamed) } };
}

type Lent = { readonly of: string; readonly at: number; readonly ticket?: string | undefined; readonly refused?: Refusal | undefined };
/** The cluster of the first release, as this window lists it now. `away`: nothing can be read of it before a person connects it. */
export function useSource(connections: ConnectionsHostV1 | undefined, from: Place | undefined) {
  const view = useSyncExternalStore(connections?.subscribe ?? never, () => connections?.getSnapshot()), key = from?.cluster;
  if (!key) return undefined;
  const found = view?.connections.find(connection => connection.key === key), state = found?.state;
  return {
    known: found !== undefined, identity: found?.identity, label: found && view ? connectionName(found, view.connections) : 'Unknown cluster',
    away: found ? state !== 'connected' : view?.loaded === true && !view.failed, word: found ? state === 'connected' ? undefined : found.word : 'Unknown connection', busy: found?.busy !== undefined || state === 'connecting',
    connect: found && connections ? () => { void connections.connect(key); } : undefined,
  };
}
const never = () => () => undefined;

/** Nobody waits longer for a ticket. */
const LATE = 60_000;
/** How long a ticket is good for, with some time to spare. */
const GOOD = 9 * 60_000;
/** The right to read what the first release has deployed, for a new release in the connection `to`. */
function useTicket(plugin: string, from: Place | undefined, to: string | undefined) {
  const { subject, why } = useSubject(plugin, to === undefined ? undefined : from), [turn, setTurn] = useState(0), [held, hold] = useState<Lent>(), of = JSON.stringify([from, to, turn]);
  useEffect(() => {
    if (!from || to === undefined) return;
    const late = window.setTimeout(() => { hold(last => last?.of === of ? last : { of, at: Date.now(), refused: { code: 'UNAVAILABLE', message: 'No answer' } }); }, LATE);
    return () => { window.clearTimeout(late); };
  }, [of]); // oxlint-disable-line react/exhaustive-deps
  useEffect(() => {
    if (!subject || to === undefined) return;
    const controller = new AbortController(), { signal } = controller, tell = (lent: Pick<Lent, 'ticket' | 'refused'>) => { if (!signal.aborted) hold({ of, at: Date.now(), ...lent }); };
    callAction({ ...requestFor(plugin, subject, 'helm.release.lend', jsonToValue({ connection: to })), signal }).then(
      answer => { const ticket = textOf(members(valueToJSON(answer))?.ticket); tell(ticket ? { ticket } : { refused: { code: 'UNVERIFIED', message: 'Answer not verified' } }); },
      (error: unknown) => { tell({ refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, subject, to, of]);
  const lent = held?.of === of ? held : undefined;
  return { ticket: lent?.ticket, refused: lent?.refused ?? (why ? { code: 'UNAVAILABLE', message: why } : undefined), isOld: () => lent !== undefined && Date.now() - lent.at > GOOD, renew: useCallback(() => { setTurn(last => last + 1); }, []) };
}

/** What goes from one release into a new one. `input` goes with the question for its plan, and is there once nothing waits for the person. */
export function useCopying(plugin: string, from: Place | undefined, to: string | undefined, chosen: Choice | undefined, text: string, /** The text as it stands in the editor, which may not be checked yet. */ written: string, draft: CopyDraft | undefined, away: boolean) {
  // What was decided for another release holds for that one alone.
  const [begun] = useState(() => draft && from && draft.from.cluster === from.cluster && draft.from.namespace === from.namespace && draft.from.name === from.name ? draft : undefined);
  const [leave, setLeave] = useState<readonly string[]>(begun?.leave ?? []), [unnamed, leaveUnnamed] = useState(begun?.unnamed ?? false);
  const { ticket, refused: notLent, renew, isOld } = useTicket(plugin, from, chosen && !away ? to : undefined);
  // Sorting the values asks nothing of the cluster, so any namespace does for it.
  const { subject, refused: unreached } = useTypeIn(plugin, from && chosen ? to : undefined, 'default');
  const planning = usePlan(plugin, subject, PLAN_COPY, useMemo(() => ticket && chosen ? { copy: ticket, ...sourceOf(chosen), values: text } : undefined, [ticket, chosen, text]),
    useCallback((answer: Value) => from && copyTableOf(answer, from), [from?.cluster, from?.namespace, from?.name])); // oxlint-disable-line react/exhaustive-deps
  // It is read again after the letter is drawn, as a text can be long.
  const seen = useDeferredValue(written), { plan: checked, making } = planning, table = useMemo(() => checked && seen !== text ? withText(checked, seen) : checked, [checked, seen, text]), [decidedFor, setDecidedFor] = useState(begun?.record), record = table && `${table.from.uid} ${table.from.revision}`;
  // Another revision can have other values, so nothing that was decided for the former one holds.
  if (record !== undefined && record !== decidedFor) {
    if (decidedFor !== undefined) { setLeave([]); leaveUnnamed(false); }
    setDecidedFor(record);
  }
  const refused = notLent ?? unreached ?? planning.refused, reading = !refused && !away && (making || !table || !ticket);
  const isOpen = (path: string, typed: boolean) => !typed && !leave.includes(path);
  const openIn = (of: CopyTable | undefined) => of ? of.left.filter(({ path, typed }) => isOpen(path, typed)).length + (of.unnamed > 0 && !unnamed ? 1 : 0) : 0, open = openIn(table), waiting = openIn(checked);
  const input = useMemo(() => ticket && !away && !reading && !refused && waiting === 0 ? { copy: ticket, leave, leaveUnnamed: unnamed } : undefined, [ticket, away, reading, refused, waiting, leave, unnamed]);
  if (!from) return undefined;
  return {
    table, reading, refused, leave, unnamed, open, input, isOld,
    /** Why there is no review yet. */
    holds: refused || away ? 'Values not read' : reading ? 'Checking' : open > 0 ? `${open} ${open === 1 ? 'value' : 'values'} open` : undefined,
    again: renew,
    decide: (path: string, stays: boolean) => { setLeave(last => stays ? [...last.filter(item => item !== path), path] : last.filter(item => item !== path)); }, leaveUnnamed,
    leaveAll: () => { if (table) { setLeave(last => [...new Set([...last, ...table.left.filter(({ typed }) => !typed).map(({ path }) => path)])]); leaveUnnamed(true); } },
    draft: { from, leave, unnamed, record: decidedFor } satisfies CopyDraft,
  };
}
export type Copying = NonNullable<ReturnType<typeof useCopying>>;
