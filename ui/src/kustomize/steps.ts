import { useCallback, useEffect, useState } from 'react';

import { ask } from './ask';
import { entryKey, stepsIn, type Entry, type Step } from './facts';
import { verdictOf } from './says';

/** `moved`: another entry stands in its place now, so the files are not those of the list any more. */
export type Known = Step | { readonly state: 'unread'; readonly why: string } | { readonly state: 'moved' };
export type Explained = {
  readonly stepOf: (entry: Entry) => Known | undefined; readonly isRunning: (entry: Entry) => boolean;
  /** Every entry is explained, until it is stopped. */
  readonly all: boolean; readonly explainAll: () => void; readonly stop: () => void; readonly again: (entry: Entry) => void; /** Why there was no answer for all of them. */ readonly fault?: string | undefined;
};
const moved = { state: 'moved' } as const;
type Held = { readonly of: string; readonly turn: number; readonly steps: ReadonlyMap<string, Known>; readonly fault?: string | undefined };

/** What the entries of one kustomization do. An entry is a few renders, so only those that a person opened are asked for, one after the other. */
export function useSteps(plugin: string, folder: string, path: string, turn: number, entries: readonly Entry[], open: ReadonlySet<string>): Explained {
  const of = `${folder} ${path}`, [held, hold] = useState<Held>({ of, turn, steps: new Map() }), current = held.of === of && held.turn === turn ? held : undefined;
  const [everything, setEverything] = useState<string>(), all = everything === `${of} ${turn}`;
  const next = all ? undefined : entries.find(entry => open.has(entryKey(entry)) && !current?.steps.has(entryKey(entry))), nextKey = next && entryKey(next);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    const one = nextKey?.split(' ');
    if (!all && !one) return;
    void ask(plugin, 'kustomize.steps', { folder, path, ...(one ? { field: one[0], index: Number(one[1]) } : {}) }, stepsIn, signal).then(({ value, fault }) => {
      if (signal.aborted) return;
      const found = new Map<string, Known>(value?.items.map(step => [entryKey(step), step]));
      // What is not in the answer is not asked for in a circle.
      if (nextKey && !found.has(nextKey)) found.set(nextKey, { state: 'unread', why: fault ?? 'Not explained' });
      hold(last => ({ of, turn, steps: new Map([...(last.of === of && last.turn === turn ? last.steps : []), ...found]), fault: nextKey ? last.fault : value?.problems[0] ? verdictOf(value.problems[0].code).word : fault }));
      if (all) setEverything(undefined);
    });
    return () => { controller.abort(); };
  }, [plugin, folder, path, of, turn, all, nextKey]);
  return {
    stepOf: entry => { const step = current?.steps.get(entryKey(entry)); return step && 'change' in step && step.name !== entry.name ? moved : step; }, isRunning: entry => entryKey(entry) === nextKey || (all && !current?.steps.has(entryKey(entry))), all, fault: all ? undefined : current?.fault,
    explainAll: useCallback(() => { setEverything(`${of} ${turn}`); }, [of, turn]), stop: useCallback(() => { setEverything(undefined); }, []),
    again: useCallback((entry: Entry) => { hold(last => { const steps = new Map(last.steps); steps.delete(entryKey(entry)); return { ...last, steps }; }); }, []),
  };
}
