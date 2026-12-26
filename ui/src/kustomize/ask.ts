import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { askPlugin, members, type Subject } from '../helm';

import type { Folder } from './facts';

type Input = Readonly<Record<string, string | number>>;
/** What came of a question. `fault`: the plugin did not answer it. */
export type Answer<T> = { readonly value?: T | undefined; readonly fault?: string | undefined };
const PAUSE = 1500;
const paused = (signal: AbortSignal) => new Promise<void>(go => { const timer = setTimeout(go, PAUSE); signal.addEventListener('abort', () => { clearTimeout(timer); go(); }, { once: true }); });
const isBusy = (body: unknown) => { const problems = members(body)?.problems; return Array.isArray(problems) && problems.some(problem => members(problem)?.code === 'busy'); };

/** Asks the plugin itself, or what it knows of a cluster. When others are before it, it asks again until somebody stops it: that is no answer. */
export async function ask<T>(plugin: string, action: string, input: Input, read: (body: unknown) => T | undefined, signal: AbortSignal, subject?: Subject): Promise<Answer<T>> {
  for (;;) {
    let busy = false, value: T | undefined;
    const { fault } = await askPlugin(plugin, action, input, body => { busy = isBusy(body); value = busy ? undefined : read(body); return true; }, signal, subject);
    if (signal.aborted) return {};
    if (!busy) return { value, fault: fault?.text ?? (value === undefined ? 'Answer not verified' : undefined) };
    await paused(signal);
  }
}
let questions = 0;
/** The answer to one question. The one before stays while a person has it asked again (`turn`), and goes with another question. While it is `paused` nothing is asked. */
export function useAnswer<T>(plugin: string, action: string, input: Input | undefined, read: (body: unknown) => T | undefined, turn: unknown, { paused = false, about, subject }: { /** What tells it from the same question to another one. */ readonly about?: string | undefined; readonly paused?: boolean; /** Of whom it is asked, where that is a cluster. The same object while it is the same one. */ readonly subject?: Subject | undefined } = {}): Answer<T> & { readonly reading: boolean; /** The newest answer to it that there was, also when a later try fails. */ readonly last?: T | undefined; /** Which question gave `last`: a later one has a higher number. */ readonly from: number } {
  const key = input && JSON.stringify([about, input]), asked = useMemo(() => key ? { key, turn } : undefined, [key, turn]), [held, hold] = useState<{ readonly of: { readonly key: string }; readonly answer: Answer<T>; readonly last?: T | undefined; readonly from: number }>();
  useEffect(() => {
    if (!asked || paused) return;
    const controller = new AbortController(), { signal } = controller, own = ++questions;
    void ask(plugin, action, (JSON.parse(asked.key) as [unknown, Input])[1], read, signal, subject).then(answer => { if (!signal.aborted) hold(before => ({ of: asked, answer, ...(answer.value === undefined && before?.of.key === asked.key ? { last: before.last, from: before.from } : { last: answer.value, from: own }) })); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read, paused, subject]);
  return { ...(held && held.of.key === key ? held.answer : undefined), last: held && held.of.key === key ? held.last : undefined, from: held?.from ?? 0, reading: !paused && asked !== undefined && held?.of !== asked };
}
/** A number that grows when a person comes back to the window: the settings are in another one. */
export function useReturns(): number {
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const again = () => { setTurn(last => last + 1); };
    window.addEventListener('focus', again);
    return () => { window.removeEventListener('focus', again); };
  }, []);
  return turn;
}

let known: readonly Folder[] | undefined, knownFrom = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** The page and the pane tell each other the folders that they read. An answer to an earlier question than the one that is known comes too late. */
export function tellFolders(folders: readonly Folder[], from: number) {
  if (folders === known || from < knownFrom) return;
  known = folders;
  knownFrom = from;
  for (const listener of listeners) listener();
}
export const useKnown = () => useSyncExternalStore(subscribe, () => known);
