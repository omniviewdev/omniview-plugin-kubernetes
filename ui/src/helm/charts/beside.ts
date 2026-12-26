import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ask, nextTurn, refusedOf, type Charts, type Refused } from './ask';
import { contentsOf, newestIn, outlineOf, stateWords, versionsOf, type ChartVersions, type Contents, type Outline, type SourceState } from './model';
import { readKey, type Picked } from './picks';

/** What is known of one chart so far. Each part needs the one before it. */
export type Beside = { readonly versions?: ChartVersions; /** When they were asked for. */ readonly turn?: number; readonly version?: string | undefined; readonly contents?: Contents; readonly outline?: Outline; readonly refused?: Refused };
const unverified: Refused = { code: 'UNVERIFIED', message: 'Answer not verified' }, noVersion: Refused = { code: 'NOT_FOUND', message: 'Version not found', field: '/version' };
/** What this page itself refuses. All else comes from the host. */
class Told extends Error { constructor(readonly refused: Refused) { super(refused.message); } }
/** Why a source told no versions, in the words of the page of one chart. */
const silent = (state: Exclude<SourceState, 'ready'>): Refused => state === 'notFound' ? { code: 'NOT_FOUND', message: 'Chart not found', field: '/name' } : { code: 'UNLISTED', message: stateWords[state] };

/** Reads several charts. Those of one source come one after the other, so that no server sends two packages at once. `allowed`: whether each may be asked for. */
export function useBeside(plugin: string, { subject }: Charts, picks: readonly Picked[], allowed: readonly (boolean | undefined)[]) {
  const [held, hold] = useState<Readonly<Record<string, Beside>>>({}), going = useRef(new Map<string, AbortController>()), lines = useRef(new Map<string, Promise<void>>());
  const start = useCallback((pick: Picked) => {
    if (!subject) return;
    const key = readKey(pick), controller = new AbortController(), { signal } = controller, { source, name, mark } = pick, of = { source, name, ...(mark ? { mark } : {}) };
    going.current.set(key, controller);
    hold(({ [key]: _, ...others }) => others);
    const tell = (more: Beside) => { if (!signal.aborted) hold(last => ({ ...last, [key]: { ...last[key], ...more } })); };
    const read = async <T,>(action: string, input: Readonly<Record<string, string>>, take: (body: unknown) => T | undefined) => {
      const value = take(await ask(plugin, subject, action, { ...of, ...input }, signal));
      if (value === undefined) throw new Told(unverified);
      return value;
    };
    const load = async () => {
      if (signal.aborted) return;
      try {
        const turn = nextTurn(), versions = await read('helm.charts.versions', {}, versionsOf), version = pick.version ?? newestIn(versions.items);
        tell({ versions, turn, version });
        if (!version) throw new Told(versions.state === 'ready' ? noVersion : silent(versions.state));
        const contents = await read('helm.charts.read', { version }, contentsOf);
        tell({ contents });
        // The package on screen, and no other one under the same version.
        if (!contents.library) tell({ outline: await read('helm.charts.render', { version, digest: contents.manifestDigest ?? contents.digest }, outlineOf) });
      } catch (error) { tell({ refused: error instanceof Told ? error.refused : refusedOf(error) }); }
    };
    lines.current.set(source, (lines.current.get(source) ?? Promise.resolve()).then(load));
  }, [plugin, subject]);
  const wanted = useMemo(() => picks.filter((_, at) => allowed[at]), [picks, allowed]), before = useRef(start);
  useEffect(() => {
    const running = going.current, keys = new Set(wanted.map(readKey));
    for (const [key, controller] of running) if (!keys.has(key) || before.current !== start) { controller.abort(); running.delete(key); }
    before.current = start;
    for (const pick of wanted) if (!running.has(readKey(pick))) start(pick);
  }, [wanted, start]);
  useEffect(() => { const running = going.current; return () => { for (const controller of running.values()) controller.abort(); running.clear(); }; }, []);
  const again = useCallback((pick: Picked) => { going.current.get(readKey(pick))?.abort(); start(pick); }, [start]);
  return { held, again };
}
