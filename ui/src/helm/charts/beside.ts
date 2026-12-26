import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ask, goesOnWith, leaves, nextTurn, refusedOf, withKube, type Charts, type Refused } from './ask';
import { contentsOf, isJudged, outlineOf, plainContents, plainVersions, stateWords, versionIn, versionsOf, type ChartVersions, type Contents, type Outline, type SourceState } from './model';
import { readKey, type Picked } from './picks';

/** What is known of one chart so far. Each part needs the one before it. */
export type Beside = { readonly versions?: ChartVersions; /** When they were asked for. */ readonly turn?: number; readonly version?: string | undefined; readonly contents?: Contents; readonly outline?: Outline; readonly refused?: Refused };
const unverified: Refused = { code: 'UNVERIFIED', message: 'Answer not verified' }, noVersion: Refused = { code: 'NOT_FOUND', message: 'Version not found', field: '/version' };
/** What this page itself refuses. All else comes from the host. */
class Told extends Error { constructor(readonly refused: Refused) { super(refused.message); } }
/** Why a source told no versions, in the words of the page of one chart. */
const silent = (state: Exclude<SourceState, 'ready'>): Refused => state === 'notFound' ? { code: 'NOT_FOUND', message: 'Chart not found', field: '/name' } : { code: 'UNLISTED', message: stateWords[state] };

type Held = Beside & { readonly of: Omit<Charts, 'subject'> };
/** What of it holds for a page about `now`. Without a cluster it says nothing of one any more. */
const holding = (held: Held, now: Omit<Charts, 'subject'>): Held | undefined => goesOnWith(held.of, now) ? held : !leaves(held.of, now) ? undefined
  : { ...held, ...(held.versions ? { versions: plainVersions(held.versions) } : {}), ...(held.contents ? { contents: plainContents(held.contents) } : {}), of: {} };
/** Whether nothing is missing in what was read of a chart. */
const isWhole = ({ contents, outline }: Beside) => contents !== undefined && (contents.library || outline !== undefined);
const digestOf = (contents: Contents | undefined) => contents?.manifestDigest ?? contents?.digest;
/** Reads several charts. Those of one source come one after the other, so that no server sends two packages at once. `allowed`: whether each may be asked for. */
export function useBeside(plugin: string, { subject, about, kube }: Charts, picks: readonly Picked[], allowed: readonly (boolean | undefined)[]) {
  // Each says which cluster it was read for, because the page can be at another one before anybody is asked for that.
  const [all, hold] = useState<Readonly<Record<string, Held>>>({}), going = useRef(new Map<string, AbortController>()), lines = useRef(new Map<string, Promise<void>>());
  // The version that a cluster took. Without the cluster the page stays with it.
  const taken = useRef(new Map<string, string>());
  const start = useCallback((pick: Picked, stays = false) => {
    if (!subject) return;
    const key = readKey(pick), controller = new AbortController(), { signal } = controller, { source, name, mark } = pick, of = { source, name, ...(mark ? { mark } : {}) };
    going.current.set(key, controller);
    // What is in sight stays when only the cluster came up or said its version.
    hold(last => { const { [key]: before, ...others } = last, still = stays && before?.contents && !before.refused ? holding(before, { about }) : undefined; return !still ? others : still === before ? last : { ...others, [key]: still }; });
    const tell = (more: Beside) => { if (!signal.aborted) hold(last => ({ ...last, [key]: { ...last[key], ...more, of: { about, kube } } })); };
    const read = async <T,>(action: string, input: Readonly<Record<string, string>>, take: (body: unknown) => T | undefined) => {
      const value = take(await ask(plugin, subject, action, withKube(action, { ...of, ...input }, kube), signal));
      if (value === undefined) throw new Told(unverified);
      return value;
    };
    const load = async () => {
      if (signal.aborted) return;
      let fresh = false;
      try {
        const turn = nextTurn(), versions = await read('helm.charts.versions', {}, versionsOf), version = pick.version ?? versionIn(versions.items, taken.current.get(key));
        if (version && isJudged(versions.items)) taken.current.set(key, version);
        // Contents of before that are of another version than this one go.
        hold(last => signal.aborted ? last : { ...last, [key]: { ...(last[key]?.version === version ? last[key] : {}), versions, turn, version, of: { about, kube } } });
        if (!version) throw new Told(versions.state === 'ready' ? noVersion : silent(versions.state));
        const contents = await read('helm.charts.read', { version }, contentsOf);
        fresh = true;
        // What another package makes, under the same version, goes with that package.
        hold(last => { if (signal.aborted) return last; const { outline, ...before } = last[key] ?? {}; return { ...last, [key]: { ...before, ...(outline && digestOf(last[key]?.contents) === digestOf(contents) ? { outline } : {}), contents, of: { about, kube } } }; });
        // The package on screen, and no other one under the same version.
        if (!contents.library) tell({ outline: await read('helm.charts.render', { version, digest: digestOf(contents)! }, outlineOf) });
      } catch (error) {
        // What was read of the chart before is still so when the cluster gives no answer. Where a part of it is missing, nobody brings that any more.
        if (!signal.aborted) hold(last => !fresh && last[key] && isWhole(last[key]) ? last : { ...last, [key]: { ...last[key], refused: error instanceof Told ? error.refused : refusedOf(error), of: { about, kube } } });
      }
    };
    lines.current.set(source, (lines.current.get(source) ?? Promise.resolve()).then(load));
  }, [plugin, subject, about, kube]);
  const wanted = useMemo(() => picks.filter((_, at) => allowed[at]), [picks, allowed]), before = useRef(start);
  useEffect(() => {
    const running = going.current, keys = new Set(wanted.map(readKey));
    for (const [key, controller] of running) if (!keys.has(key) || before.current !== start) { controller.abort(); running.delete(key); }
    const stays = before.current !== start;
    before.current = start;
    for (const pick of wanted) if (!running.has(readKey(pick))) start(pick, stays);
  }, [wanted, start]);
  useEffect(() => { const running = going.current; return () => { for (const controller of running.values()) controller.abort(); running.clear(); }; }, []);
  const again = useCallback((pick: Picked) => { going.current.get(readKey(pick))?.abort(); start(pick); }, [start]);
  const held = useMemo((): Readonly<Record<string, Beside>> => Object.fromEntries(Object.entries(all).flatMap(([key, one]) => { const still = holding(one, { about }); return still ? [[key, still]] : []; })), [all, about]);
  return { held, again };
}
