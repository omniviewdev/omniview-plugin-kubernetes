import { callAction, jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { refusalOf, requestFor } from '../operate';

import type { Charts } from './ask';
import { hubPageOf, isHub, isRegistry, type CatalogChart } from './model';

// Artifact Hub is asked only for what a person pressed: Enter, a category, Browse, or a chart. An address can name such a question too, as when a tab is opened again. It is no yes: `sent` lives five minutes or as long as somebody looks, and what it does not have is not asked.

/** What Artifact Hub is asked. It is all that leaves this computer. */
export type HubQuestion = { readonly query?: string; readonly category?: number; readonly official?: boolean };
export type HubSort = 'match' | 'stars' | 'updated';
type Rows = { readonly charts: readonly CatalogChart[]; readonly total: number; readonly next?: number | undefined; /** Where each of its pages began. */ readonly pages: readonly number[]; /** When the first of them came. */ readonly at: number; /** The sources of this computer that it was joined with. */ readonly beside: string | undefined };
type Fault = 'paused' | 'unreachable' | 'unreadable' | 'removed' | 'stopped';

/** What was sent, and when. */
const sent = new Map<string, number>(), kept = new Map<string, Rows>();
const KEPT = 12;
/** So long the plugin holds an answer too. */
const FOR = 5 * 60_000;
const isOld = (at: number) => Date.now() - at >= FOR;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const changed = () => { for (const listener of listeners) listener(); };
function keep(key: string, rows: Rows) {
  kept.delete(key);
  kept.set(key, rows);
  for (const old of kept.keys()) { if (kept.size <= KEPT) break; kept.delete(old); }
  changed();
}

/** What is old ends when a person comes to it, and not under their eyes. Then it was never sent. */
function endOld(base: string) {
  if (!isOld(sent.get(base) ?? Infinity)) return;
  sent.delete(base);
  for (const key of kept.keys()) if (key.endsWith(` ${base}`)) kept.delete(key);
}
/** A page comes to something. It ends before the page reads it, so that nothing asks for it in between. */
function useEnd(base: string | undefined) {
  const [came, come] = useState<string>();
  if (base === undefined || base === came) return;
  come(base);
  endOld(base);
}

/** The order can change between two pages, and then a chart comes twice. */
const listOf = (charts: readonly CatalogChart[]) => ({ charts: [...new Map(charts.map(chart => [chart.key, chart])).values()] });

const chartKey = (source: string, name: string) => `chart ${source}/${name}`;
/** A person opened a chart, or pressed Load on its page. */
export function allowChart(source: string, name: string) { sent.set(chartKey(source, name), Date.now()); changed(); }
export const isAllowed = (source: string, name: string) => !isHub(source) || sent.has(chartKey(source, name));
/** Whether a chart may be asked for. One of another source always may. */
export function useAllowed(source: string, name: string) {
  useEnd(isHub(source) ? chartKey(source, name) : undefined);
  return useSyncExternalStore(subscribe, () => isAllowed(source, name));
}

/** Which of several charts a person sent for. One of a registry is among them, because an address can name any: `useMayAsk` lets those of the sources pass. */
export function useAllAllowed(charts: readonly { readonly source: string; readonly name: string }[]): readonly boolean[] {
  const keys = useMemo(() => charts.map(({ source, name }) => isHub(source) || isRegistry(source) ? chartKey(source, name) : ''), [charts]), [came, come] = useState<readonly string[]>();
  if (keys !== came) { come(keys); for (const key of keys) if (key && !came?.includes(key)) endOld(key); }
  const allowed = useSyncExternalStore(subscribe, () => keys.map(key => !key || sent.has(key) ? '1' : '0').join(''));
  return useMemo(() => [...allowed].map(one => one === '1'), [allowed]);
}

export type Hub = {
  /** `unsent`: nobody sent the question. */
  readonly state: 'none' | 'unsent' | 'asking' | 'ready' | Fault; readonly rows: Rows | undefined; /** When a pause ends. */ readonly until?: number | undefined; readonly asking: boolean;
  /** Sends a question, and allows it from then on. */
  readonly send: (question: HubQuestion) => void; readonly more: () => void; readonly stop: () => void; /** Asks for the same once more, where it was sent. */ readonly renew: () => void;
};
type Told = { readonly of: object; readonly fault: Fault; readonly until?: number };
/** Which page a person wants. `over`: the rows that a fresh answer takes the place of. */
type Wanted = { readonly key: string; readonly offset: number; readonly over?: Rows | undefined; readonly fresh?: boolean };

/** The charts of Artifact Hub for one question. One that is asked while another is on its way takes its place. `beside`: the sources of this computer, undefined until they are known. */
export function useHub(plugin: string, { subject }: Charts, question: HubQuestion | undefined, sort: HubSort, beside: string | undefined): Hub {
  const base = question && JSON.stringify(question), key = base && `${sort} ${base}`;
  useEnd(base);
  const [turn, setTurn] = useState(0), [last, want] = useState<Wanted>(), [told, tell] = useState<Told>(), wanted = last !== undefined && last.key === key ? last : undefined, offset = wanted?.offset ?? 0;
  const rows = useSyncExternalStore(subscribe, () => key === undefined ? undefined : kept.get(key)), allowed = useSyncExternalStore(subscribe, () => base !== undefined && sent.has(base));
  const fresh = wanted?.fresh === true && (rows === undefined || rows === wanted.over), asks = allowed && subject !== undefined && (rows === undefined || fresh || (offset > 0 && rows.next === offset));
  const asked = useMemo(() => asks && key && base ? { key, base, offset, fresh, turn } : undefined, [asks, key, base, offset, fresh, turn]);
  const failed = told !== undefined && told.of === asked ? told : undefined, stopped = failed !== undefined, sources = useRef(beside);
  useEffect(() => { sources.current = beside; }, [beside]);
  const ask = useCallback(async (of: string, more: Readonly<Record<string, number | boolean>>, signal: AbortSignal) => subject && hubPageOf(valueToJSON(await callAction({ ...requestFor(plugin, subject, 'helm.charts.hub', jsonToValue({ ...JSON.parse(of) as HubQuestion, sort, ...more })), signal }))), [plugin, subject, sort]);
  useEffect(() => {
    if (!asked || stopped) return;
    const controller = new AbortController(), { signal } = controller, joined = sources.current, blame = (fault: Fault, until?: number) => { if (!signal.aborted) tell({ of: asked, fault, ...(until === undefined ? {} : { until }) }); };
    ask(asked.base, { offset: asked.offset, ...(asked.fresh ? { fresh: true } : {}) }, signal).then(page => {
      if (signal.aborted) return;
      if (!page || page.state === 'stale') { blame('unreadable'); return; }
      if (page.state !== 'ready') { blame(page.state, page.state === 'paused' ? Date.now() + page.seconds * 1000 : undefined); return; }
      const before = asked.offset ? kept.get(asked.key) : undefined, now = Date.now();
      if (!before) sent.set(asked.base, now);
      keep(asked.key, { ...listOf([...before?.charts ?? [], ...page.charts]), total: page.total, next: page.next, pages: [...before?.pages ?? [], asked.offset], at: before?.at ?? now, beside: before ? before.beside : joined });
    }, (error: unknown) => { blame(refusalOf(error).code === 'NOT_FOUND' ? 'removed' : 'unreachable'); });
    return () => { controller.abort(); };
  }, [asked, stopped, ask]);
  // Another chart of these can be in the sources that this page knows. The plugin joins them anew with the answers that it holds, and asks nobody. The result is of this page alone: another one can know other sources.
  const [own, join] = useState<{ readonly of: Rows; readonly beside: string; readonly charts: Rows['charts'] }>(), joined = rows !== undefined && own?.of === rows && own.beside === beside ? own : undefined;
  const apart = rows !== undefined && beside !== undefined && rows.beside !== beside && !joined && asked === undefined ? rows : undefined;
  useEffect(() => {
    if (!apart || beside === undefined || base === undefined) return;
    const controller = new AbortController(), { signal } = controller, hold = (charts: Rows['charts']) => { if (!signal.aborted) join({ of: apart, beside, charts }); };
    Promise.all(apart.pages.map(from => ask(base, { offset: from, held: true }, signal))).then(pages => {
      const found = pages.flatMap(page => page?.state === 'ready' ? [page] : []);
      hold(found.length === pages.length ? listOf(found.flatMap(({ charts }) => charts)).charts : apart.charts);
    }, () => { hold(apart.charts); });
    return () => { controller.abort(); };
  }, [apart, base, beside, ask]);
  const shown = useMemo(() => rows && joined ? { ...rows, charts: joined.charts } : rows, [rows, joined]);
  const send = useCallback((next: HubQuestion) => { const text = JSON.stringify(next); endOld(text); sent.set(text, Date.now()); changed(); setTurn(count => count + 1); }, []);
  const more = useCallback(() => { if (key && rows?.next) { want({ key, offset: rows.next }); setTurn(count => count + 1); } }, [key, rows]);
  const stop = useCallback(() => { if (asked) tell({ of: asked, fault: 'stopped' }); }, [asked]);
  const renew = useCallback(() => { if (!allowed || !key) return; want({ key, offset: 0, over: rows, fresh: true }); setTurn(count => count + 1); }, [allowed, key, rows]);
  return { rows: shown, send, more, stop, renew, asking: asked !== undefined && !failed, until: failed?.until, state: base === undefined ? 'none' : failed ? failed.fault : rows ? 'ready' : allowed ? 'asking' : 'unsent' };
}
