import { callAction, jsonToValue, runAction, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { count, textOf, members } from '../fields';
import { OF_PLUGIN, refusalOf, requestFor, type Subject } from '../operate';

import { plural } from '../views/words';

import { addressesIn, progressIn, sourcesIn, type Progress, type Source } from './facts';

// How the page asks for the sources and changes them. A typed login goes through `ask` alone, the quiet call whose input the host neither records nor shows. What is recorded or asked about has a word that stands for it.
// A source belongs to this machine, so everything is asked of the plugin itself, and no question of the host names a cluster.

type Input = Readonly<Record<string, string | number | boolean | readonly string[]>>;
/** Why something did not work, with the field that is wrong. */
export type Fault = { readonly text: string; readonly field?: string | undefined };
export type Said<T> = { readonly value: T; readonly fault?: undefined; readonly declined?: undefined } | { readonly fault: Fault; readonly value?: undefined; readonly declined?: undefined } | { readonly fault?: undefined; readonly value?: undefined; /** The person said no. */ readonly declined?: boolean };

const CHANNEL = 'omniview-kubernetes-helm-sources';
/** The list of sources is one for all windows. What changes it in one is told to the others, and to the other tabs of this one. */
function tellSources() {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage('changed');
  channel.close();
}
export function onSources(listener: () => void) {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = listener;
  return () => { channel.close(); };
}

const plain = (text: string) => text.replace(/\.$/, '');
/** A quiet read, of the plugin itself or of a type in a cluster. */
export async function ask<T>(plugin: string, action: string, input: Input, read: (body: unknown) => T | undefined, signal?: AbortSignal, subject: Subject = OF_PLUGIN): Promise<Said<T>> {
  try {
    const value = read(valueToJSON(await callAction({ ...requestFor(plugin, subject, action, jsonToValue(input)), ...(signal ? { signal } : {}) })));
    return value === undefined ? { fault: { text: 'Answer not verified' } } : { value };
  } catch (error) {
    if (signal?.aborted) return {};
    const { message, field } = refusalOf(error);
    return { fault: { text: plain(message), field: field?.slice(1) } };
  }
}
/** A change. The host records it, and asks the person when it stores or deletes a login or removes a source. Nothing at all: the person said no, or stopped it. */
export async function change<T>(plugin: string, action: string, input: Input, read: (body: unknown) => T | undefined, signal?: AbortSignal): Promise<Said<T>> {
  const outcome = await runAction({ ...requestFor(plugin, OF_PLUGIN, action, jsonToValue(input)), ...(signal ? { signal } : {}) });
  if (outcome.status === 'cancelled') return {};
  if (outcome.status !== 'denied') tellSources(); // One that failed can have changed something too.
  // Nobody was asked: the person said no to the same, or to three like it, a moment ago.
  if (outcome.status === 'denied') return outcome.retryAfterSeconds ? { fault: { text: `Paused for ${outcome.retryAfterSeconds} s` } } : { declined: true };
  if (outcome.status === 'error') { const [field, text] = Object.entries(outcome.fields ?? {})[0] ?? []; return { fault: { text: plain(text ?? outcome.message), field: field?.slice(1) } }; }
  const value = read(valueToJSON(outcome.value));
  return value === undefined ? { fault: { text: 'Answer not verified' } } : { value };
}
export const idIn = (body: unknown) => textOf(members(body)?.id);
export const done = (body: unknown) => members(body) ? true : undefined;
/** How many sources a refresh was about, and of how many it read nothing. */
const cameIn = (body: unknown) => { const fields = members(body); return fields ? { total: count(fields.total), failed: count(fields.failed) } : undefined; };
/** Whether a login stayed after its source was removed. */
export const keptIn = (body: unknown) => { const fields = members(body); return fields ? { kept: fields.loginKept === true } : undefined; };
export const causeIn = (body: unknown) => { const cause = members(body)?.cause; return typeof cause === 'string' ? { cause } : undefined; };

/** The rows with the addresses that only the person sees. */
export function useClear(plugin: string, rows: readonly Source[] | undefined) {
  const [clear, tell] = useState<ReadonlyMap<string, string>>(), of = rows?.filter(({ masked }) => masked).map(({ id, revision }) => `${id} ${revision}`).join('\n') ?? '';
  useEffect(() => {
    if (!of) return;
    const controller = new AbortController();
    void ask(plugin, 'helm.source.addresses', {}, addressesIn, controller.signal).then(({ value }) => { if (value) tell(value); });
    return () => { controller.abort(); };
  }, [plugin, of]);
  return useMemo(() => clear ? rows?.map(row => row.masked ? { ...row, clear: clear.get(row.id) } : row) : rows, [rows, clear]);
}
/** Every source, as the files on this machine say. No server is asked. They are read again when a person comes back to the window, after a change here (`read`), and for each `turn`, such as a step of a refresh. */
export function useList(plugin: string, turn: unknown) {
  const [held, hold] = useState<{ readonly rows?: readonly Source[] | undefined; readonly fault?: Fault | undefined }>({}), asked = useRef(0), told = useRef(0);
  const read = useCallback(async () => {
    const own = ++asked.current, { value, fault } = await ask(plugin, 'helm.source.list', {}, sourcesIn);
    // An answer can come after that of a later question.
    if (own < told.current) return;
    told.current = own;
    hold(last => value ? { rows: value } : { rows: last.rows, fault });
  }, [plugin]);
  useEffect(() => { void read(); }, [read, turn]);
  useEffect(() => { const again = () => { void read(); }; window.addEventListener('focus', again); return () => { window.removeEventListener('focus', again); }; }, [read]);
  return { ...held, read };
}

// A refresh outlives the page that asked for it, so what can stop it does too.
let going: AbortController | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function hold(next: AbortController | undefined) { going = next; for (const listener of listeners) listener(); }
const PAUSE = 800;
/** Fetches sources again, and says for each how far it is, also when another page of this plugin asked for it. */
export function useRefreshing(plugin: string) {
  const own = useSyncExternalStore(subscribe, () => going);
  const [progress, tell] = useState<Progress>(), [fault, blame] = useState<string>();
  const [watching, watch] = useState(true); // Once at first: one can be under way.
  useEffect(() => {
    if (!watching && !own) return;
    const controller = new AbortController(), { signal } = controller;
    let timer = 0;
    const look = async () => {
      const { value } = await ask(plugin, 'helm.source.progress', {}, progressIn, signal);
      if (signal.aborted) return;
      if (value?.running) tell(value);
      else if (!own) { tell(undefined); watch(false); return; }
      timer = window.setTimeout(() => { void look(); }, PAUSE);
    };
    void look();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [plugin, own, watching]);
  const refresh = useCallback(async (sources: readonly string[]) => {
    if (going) return;
    const controller = new AbortController();
    hold(controller);
    blame(undefined);
    const { fault: why, value: came } = await change(plugin, 'helm.source.refresh', sources.length ? { sources } : {}, cameIn, controller.signal);
    hold(undefined);
    watch(true);
    if (why) blame(why.text); else if (came?.failed) blame(`${came.failed} of ${plural(came.total, 'source')} not read`);
  }, [plugin]);
  return { progress, busy: own !== undefined || progress !== undefined, fault, refresh, stop: own && (() => { own.abort(); }) };
}
