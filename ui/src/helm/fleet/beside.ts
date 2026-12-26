import { callAction, jsonToValue, useResolvedResourceTarget, valueToJSON, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

import { count, instant, members, textOf } from '../fields';
import { refusalOf, requestFor, type Subject } from '../operate';
import { comparisonOf } from '../record';
import { RELEASE_TYPE } from '../releases';
import { valueOf, type ChangeSet, type Params, type ReleaseName } from '../views/facts';

import type { FleetRow } from './rows';

/** One release in one cluster, as the address of the page names it. */
export type Place = ReleaseName & { readonly cluster: string };
export const placeIn = (params: Params, side: 'one' | 'other'): Place | undefined => {
  const [cluster, namespace, name] = side === 'one' ? [params.cluster, params.namespace, params.name] : [params.toCluster, params.toNamespace, params.toName];
  return cluster && namespace && name ? { cluster, namespace, name } : undefined;
};
export const placeParams = (one: Place | undefined, other: Place | undefined) => ({ cluster: one?.cluster, namespace: one?.namespace, name: one?.name, toCluster: other?.cluster, toNamespace: other?.namespace, toName: other?.name });
/** What a tab says of two releases: `checkout: stg-eu / prod-us`. */
export function pairName(one: Place, other: Place | undefined, label: (cluster: string) => string): string {
  if (!other) return one.name;
  if (one.name !== other.name) return `${one.name} / ${other.name}`;
  return one.cluster === other.cluster ? `${one.name}: ${one.namespace} / ${other.namespace}` : `${one.name}: ${label(one.cluster)} / ${label(other.cluster)}`;
}
export const isAt = (row: FleetRow, place: Place | undefined) => !!place && row.cluster === place.cluster && row.namespace === place.namespace && row.name === place.name;

/** What was stored with the revision that was compared. The list knows only the newest one. */
export type Stored = { readonly revision: number; readonly status?: string | undefined; readonly at?: string | undefined; readonly chart?: string | undefined; readonly version?: string | undefined; readonly app?: string | undefined };
export type Compared = { readonly one: Stored; readonly other: Stored; readonly change: ChangeSet; /** The places where each release says its own name, which are no difference. */ readonly own: { readonly count: number; readonly change: ChangeSet } };
/** The last result stays while another one is on its way, and when that one fails. */
export type Beside = { readonly state: 'waiting' | 'reading' | 'ready' } & { readonly last?: Compared & { readonly at: string } | undefined; readonly why?: undefined } | { readonly state: 'failed'; readonly why: string; readonly last?: Compared & { readonly at: string } | undefined };

const storedIn = (body: unknown): Stored | undefined => { const fields = members(body), revision = count(fields?.revision); return !revision ? undefined : { revision, status: textOf(fields?.status), at: instant(fields?.updated), chart: textOf(fields?.chart), version: textOf(fields?.chartVersion), app: textOf(fields?.appVersion) }; };
/** The answer of the plugin about these two releases. Undefined: it is not about them. */
export function besideOf(body: unknown, one: ReleaseName, other: ReleaseName): Compared | undefined {
  const fields = members(body), lent = members(fields?.with), before = storedIn(fields?.from), after = storedIn(fields?.to), change = before && after && valueOf(comparisonOf(body, other, before.revision, after.revision) ?? { state: 'absent' });
  // The own names are listed as the differences are.
  const names = members(fields?.ownNames), nothing = { state: 'known', value: { fields: [], moreFields: 0 } };
  const own = before && after && names && valueOf(comparisonOf({ ...fields, values: nothing, manifest: { state: 'known', value: { objects: names.objects, moreObjects: 0 } } }, other, before.revision, after.revision) ?? { state: 'absent' });
  return change && own && lent?.namespace === one.namespace && lent.name === one.name ? { one: before, other: after, change, own: { count: count(names?.count), change: own } } : undefined;
}

export function useSubject(plugin: string, place: Place | undefined): { readonly subject?: Subject | undefined; readonly why?: string | undefined } {
  const { cluster = '', namespace = '', name = '' } = place ?? {};
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: cluster }, type: RELEASE_TYPE, scope: useMemo(() => [{ dimension: 'namespace', match: 'oneOf' as const, values: [namespace] }], [namespace]), enabled: !!place });
  return useMemo(() => {
    if (!data) return { why: error ? refusalOf(error).message : undefined };
    const { route, provider, authority, type } = data.target;
    return { subject: { route, record: { reference: { address: { provider, authority, type, scope: [{ dimension: 'namespace', value: namespace }], id: name } } } } as unknown as HostRecord };
  }, [data, error, namespace, name]);
}

/** Nobody waits longer for a comparison. */
const LATE = 60_000;
/** Compares what runs of two releases, once for each `state` of them. The first cluster lends its revision to the second one, so the page has only a ticket of it. Without `state` nothing is asked. `mayKeep`: nobody who lost a login, or whose cluster is another one now, sees what was read before. */
export function useBeside(plugin: string, one: Place, other: Place, state: string | undefined, mayKeep: string | undefined): Beside {
  const asked = state !== undefined, lender = useSubject(plugin, asked ? one : undefined), borrower = useSubject(plugin, asked ? other : undefined);
  const [last, keep] = useState<Compared & { readonly at: string; readonly by: string | undefined }>(), [ended, end] = useState<{ readonly of: string; readonly why?: string | undefined }>();
  if (last && last.by !== mayKeep) keep(undefined);
  // A cluster that comes back is asked anew.
  if (!asked && ended) end(undefined);
  useEffect(() => {
    if (state === undefined) return;
    const late = window.setTimeout(() => { end(before => before?.of === state ? before : { of: state, why: 'No answer' }); }, LATE);
    return () => { window.clearTimeout(late); };
  }, [state]);
  const over = asked && ended?.of === state;
  useEffect(() => {
    if (!lender.subject || !borrower.subject || state === undefined) return;
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, AbortSignal.timeout(LATE)]), a = lender.subject, b = borrower.subject;
    const ask = async () => {
      const lent = members(valueToJSON(await callAction({ ...requestFor(plugin, a, 'helm.release.lend', jsonToValue({ connection: other.cluster, namespace: other.namespace, name: other.name })), signal })));
      const ticket = textOf(lent?.ticket);
      if (!ticket) return undefined;
      return besideOf(valueToJSON(await callAction({ ...requestFor(plugin, b, 'helm.release.compare-with', jsonToValue({ ticket })), signal })), one, other);
    };
    ask().then(found => { if (signal.aborted) return; if (found) keep({ ...found, at: new Date().toISOString(), by: mayKeep }); end({ of: state, why: found ? undefined : 'Answer not verified' }); },
      (error: unknown) => { if (!signal.aborted) end({ of: state, why: refusalOf(error).message }); });
    return () => { controller.abort(); };
  // The places are those of the page for as long as it is this one, and `state` is what is known to run there.
  }, [plugin, lender.subject, borrower.subject, state, mayKeep]); // eslint-disable-line react-hooks/exhaustive-deps
  const why = !asked ? undefined : over ? ended.why : lender.why ?? borrower.why, shown = last?.by === mayKeep ? last : undefined;
  return why !== undefined ? { state: 'failed', why, last: shown } : { state: !asked ? 'waiting' : over ? 'ready' : 'reading', last: shown };
}
