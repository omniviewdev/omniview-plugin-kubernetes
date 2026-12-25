import { callAction, jsonToValue, runAction, useBinding, useResolvedResourceTarget, valueToJSON, type HostRecord, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { textOf, members } from '../fields';
import { refusalOf, type Subject } from '../operate';

import { addressesIn, DOMAIN, progressIn, SOURCE_FORMAT, SOURCE_TYPE, sourceIn, type Progress, type Source } from './facts';

// How the page asks for the sources and changes them. A typed login goes through `ask` alone, the quiet call whose input the host neither records nor shows. What is recorded or asked about has a word that stands for it.

/** One source as the host gave it, one that was just made, or all of them. */
export type About = Subject | { readonly route: HostRecord['route']; readonly reference: HostRecord['record']['reference'] };
type Input = Readonly<Record<string, string | boolean | readonly string[]>>;
const requestOf = (subject: About, action: string, input: Input) =>
  ({ route: subject.route, action, input: jsonToValue(input), ...('typeTarget' in subject ? { typeTarget: subject.typeTarget } : { reference: 'reference' in subject ? subject.reference : subject.record.reference }) });
/** Why something did not work, with the field that is wrong. */
export type Fault = { readonly text: string; readonly field?: string | undefined };
export type Said<T> = { readonly value: T; readonly fault?: undefined } | { readonly fault: Fault; readonly value?: undefined } | { readonly fault?: undefined; readonly value?: undefined };

const plain = (text: string) => text.replace(/\.$/, '');
/** A quiet read. */
export async function ask<T>(plugin: string, subject: About, action: string, input: Input, read: (body: unknown) => T | undefined, signal?: AbortSignal): Promise<Said<T>> {
  try {
    const value = read(valueToJSON(await callAction({ pluginID: plugin, request: requestOf(subject, action, input), ...(signal ? { signal } : {}) })));
    return value === undefined ? { fault: { text: 'Answer not verified' } } : { value };
  } catch (error) {
    if (signal?.aborted) return {};
    const { message, field } = refusalOf(error);
    return { fault: { text: plain(message), field: field?.slice(1) } };
  }
}
/** A change. The host records it, and asks the person when it stores or deletes a login or removes a source. Nothing at all: the person said no, or stopped it. */
export async function change<T>(plugin: string, subject: About, action: string, input: Input, read: (body: unknown) => T | undefined, signal?: AbortSignal): Promise<Said<T>> {
  const outcome = await runAction({ pluginID: plugin, request: requestOf(subject, action, input), ...(signal ? { signal } : {}) });
  if (outcome.status === 'cancelled' || outcome.status === 'denied') return {};
  if (outcome.status === 'error') { const [field, text] = Object.entries(outcome.fields ?? {})[0] ?? []; return { fault: { text: plain(text ?? outcome.message), field: field?.slice(1) } }; }
  const value = read(valueToJSON(outcome.value));
  return value === undefined ? { fault: { text: 'Answer not verified' } } : { value };
}
export const idIn = (body: unknown) => textOf(members(body)?.id);
export const done = (body: unknown) => members(body) ? true : undefined;
/** Whether a login stayed after its source was removed. */
export const keptIn = (body: unknown) => { const fields = members(body); return fields ? { kept: fields.loginKept === true } : undefined; };
export const causeIn = (body: unknown) => { const cause = members(body)?.cause; return typeof cause === 'string' ? { cause } : undefined; };

export type Row = Source & { readonly record: HostRecord };
/** The rows with the addresses that only the person sees. */
export function useClear(plugin: string, all: Subject | undefined, rows: readonly Row[] | undefined) {
  const [clear, tell] = useState<ReadonlyMap<string, string>>(), of = rows?.filter(({ masked }) => masked).map(({ id, revision }) => `${id} ${revision}`).join('\n') ?? '';
  useEffect(() => {
    if (!all || !of) return;
    const controller = new AbortController();
    void ask(plugin, all, 'helm.source.addresses', {}, addressesIn, controller.signal).then(({ value }) => { if (value) tell(value); });
    return () => { controller.abort(); };
  }, [plugin, all, of]);
  return useMemo(() => clear ? rows?.map(row => row.masked ? { ...row, clear: clear.get(row.id) } : row) : rows, [rows, clear]);
}
/** Every source, as the files on this machine say, and what changes in them. No server is asked. */
export function useList(plugin: string, connection: string | undefined) {
  const { data, state, refresh } = useBinding(useMemo((): ResourcesBinding | undefined => connection ? { source: 'resources', plugin, connection, type: SOURCE_TYPE, representation: SOURCE_FORMAT, scope: [{ dimension: 'domain', match: 'any' }] } : undefined, [plugin, connection]));
  const rows = useMemo(() => data?.flatMap((record): readonly Row[] => { const source = sourceIn(record.record.body); return source && record.record.reference.address.id === source.id ? [{ ...source, record }] : []; }), [data]);
  const read = useCallback(() => refresh().catch(() => undefined), [refresh]);
  return { rows, state, read };
}
/** The type itself, for what is about no single source. */
export function useAll(plugin: string, connection: string | undefined): Subject | undefined {
  const { data } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: connection ?? '' }, type: SOURCE_TYPE, scope: useMemo(() => [{ dimension: 'domain', match: 'oneOf' as const, values: [DOMAIN] }], []), enabled: connection !== undefined });
  return useMemo(() => {
    if (!data) return undefined;
    const { route, provider, authority, type, scope } = data.target;
    return { route, typeTarget: { provider, authority, type, scope } };
  }, [data]);
}

// A refresh outlives the page that asked for it, so what can stop it does too.
let going: AbortController | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function hold(next: AbortController | undefined) { going = next; for (const listener of listeners) listener(); }
const PAUSE = 800;
/** Fetches sources again, and says for each how far it is, also when another page of this plugin asked for it. */
export function useRefreshing(plugin: string, all: Subject | undefined) {
  const own = useSyncExternalStore(subscribe, () => going);
  const [progress, tell] = useState<Progress>(), [fault, blame] = useState<string>();
  const [watching, watch] = useState(true); // Once at first: one can be under way.
  useEffect(() => {
    if (!all || !(watching || own)) return;
    const controller = new AbortController(), { signal } = controller;
    let timer = 0;
    const look = async () => {
      const { value } = await ask(plugin, all, 'helm.source.progress', {}, progressIn, signal);
      if (signal.aborted) return;
      if (value?.running) tell(value);
      else if (!own) { tell(undefined); watch(false); return; }
      timer = window.setTimeout(() => { void look(); }, PAUSE);
    };
    void look();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [plugin, all, own, watching]);
  const refresh = useCallback(async (sources: readonly string[]) => {
    if (!all || going) return;
    const controller = new AbortController();
    hold(controller);
    blame(undefined);
    const { fault: why } = await change(plugin, all, 'helm.source.refresh', sources.length ? { sources } : {}, done, controller.signal);
    hold(undefined);
    watch(true);
    if (why) blame(why.text);
  }, [plugin, all]);
  return { progress, busy: own !== undefined || progress !== undefined, fault, refresh, stop: own && (() => { own.abort(); }) };
}
