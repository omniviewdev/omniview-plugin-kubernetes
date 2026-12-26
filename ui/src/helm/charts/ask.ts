import { callAction, jsonToValue, useResolvedResourceTarget, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { OF_PLUGIN, refusalOf, requestFor, type Subject } from '../operate';
import { onSources } from '../sources/ask';

import type { Compared } from './compared';
import { catalogOf, CHART_TYPE, fileTextOf, type CatalogChart, type CatalogPage, type ChartRef } from './model';

// How the pages of charts ask the plugin. A chart of a registry has no record, so every question names it in its input.

export type Refused = { readonly code: string; readonly message: string; readonly field?: string | undefined };
/** What came of a question. */
export type Answer<T> = { readonly state: 'reading' } | { readonly state: 'failed'; readonly refused: Refused } | { readonly state: 'ready'; readonly value: T; readonly turn: number };
let turns = 0;
/** Grows with every question. Of two answers the one that was asked for later is the newer one, whichever comes first. */
export const nextTurn = () => ++turns;
const reading = { state: 'reading' } as const;
export const readyIn = <T>(answer: Answer<T> | undefined) => answer?.state === 'ready' ? answer.value : undefined;

const everywhere = [{ dimension: 'domain', match: 'any' as const }, { dimension: 'repository', match: 'any' as const }];
/** Undefined: nobody knows yet who is asked. */
export type Charts = { readonly subject?: Subject | undefined };
/** Whom the questions about charts go to. With a cluster the answers say which charts it has and takes. Without one, or where it does not answer, the plugin itself says the rest. */
export function useCharts(plugin: string, { id: connection, pending }: Pick<Compared, 'id' | 'pending'>): Charts {
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: connection ?? '' }, type: CHART_TYPE, scope: everywhere, enabled: connection !== undefined });
  return useMemo(() => {
    if (pending) return {};
    if (connection === undefined || error) return { subject: OF_PLUGIN };
    if (!data) return {};
    const { route, provider, authority, type, scope } = data.target;
    return { subject: { route, typeTarget: { provider, authority, type, scope } } };
  }, [data, error, connection, pending]);
}

type Input = Readonly<Record<string, string | number | boolean | readonly string[]>>;
export const ask = async (plugin: string, subject: Subject, action: string, input: Input, signal: AbortSignal) => valueToJSON(await callAction({ ...requestFor(plugin, subject, action, jsonToValue(input)), signal }));
const unverified: Refused = { code: 'UNVERIFIED', message: 'Answer not verified' }, stopped: Refused = { code: 'STOPPED', message: 'Stopped' };

/** The host hands the sentence of a refused read on, and not the field that it is about. The plugin has one sentence for each. */
const fieldOf = (message: string) => message === 'Source changed' || /not configured|not in the list|index of this \w+ (?:is|was) not/i.test(message) ? '/source' : /no such chart|another chart/.test(message) ? '/name' : /version/.test(message) ? '/version' : undefined;
export const refusedOf = (error: unknown): Refused => { const refused = refusalOf(error); return refused.field ? refused : { ...refused, field: fieldOf(refused.message) }; };

/** The answer to one question. Another question, or `again`, asks once more. Without an input nothing is asked. `read` stays the same function. */
export function useAnswer<T>(plugin: string, { subject }: Charts, action: string, input: Input | undefined, read: (body: unknown) => T | undefined): { readonly answer: Answer<T> | undefined; readonly again: () => void; readonly stop: () => void } {
  const key = input && JSON.stringify(input), [turn, setTurn] = useState(0);
  const asked = useMemo(() => subject && key ? { subject, key, turn } : undefined, [subject, key, turn]);
  const [held, setHeld] = useState<{ readonly asked: object; readonly answer: Answer<T> }>(), going = useRef<AbortController>(undefined);
  useEffect(() => {
    if (!asked) return;
    const controller = new AbortController(), { signal } = controller, turn = nextTurn();
    going.current = controller;
    const hold = (answer: Answer<T>) => { if (!signal.aborted) setHeld({ asked, answer }); };
    ask(plugin, asked.subject, action, JSON.parse(asked.key) as Input, signal).then(
      body => { const value = read(body); hold(value === undefined ? { state: 'failed', refused: unverified } : { state: 'ready', value, turn }); },
      (error: unknown) => { hold({ state: 'failed', refused: refusedOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read]);
  const again = useCallback(() => { setTurn(last => last + 1); }, []), stop = useCallback(() => { if (!asked) return; going.current?.abort(); setHeld({ asked, answer: { state: 'failed', refused: stopped } }); }, [asked]);
  return { answer: !key ? undefined : held && held.asked === asked ? held.answer : reading, again, stop };
}

/** How a tab reads what belongs to the version on screen. */
export type Asking = { readonly plugin: string; readonly charts: Charts; readonly chart: ChartRef; readonly version: string; /** The package that is on screen. Another one under the same version is refused. */ readonly digest?: string | undefined; readonly readAgain: () => void };
/** The text of one file of the package. Nothing is asked without one. */
export function useFile({ plugin, charts, chart: { source, mark, name }, version, digest, readAgain }: Asking, path: string | undefined) {
  const read = useCallback((body: unknown) => path === undefined ? undefined : fileTextOf(body, path), [path]);
  const { answer, again } = useAnswer(plugin, charts, 'helm.charts.file', useMemo(() => path && version ? { source, name, version, path, ...(mark ? { mark } : {}), ...(digest ? { digest } : {}) } : undefined, [source, mark, name, version, path, digest]), read);
  return { answer, again: answer?.state === 'failed' && answer.refused.code === 'CONFLICT' ? readAgain : again };
}

export type Query = { readonly query: string; readonly sources: readonly string[]; readonly sort: string; readonly deprecated: string; readonly installed: boolean; readonly updates: boolean; /** The Kubernetes of the cluster, where it is known: what it excludes is no update. */ readonly kubeVersion?: string };
const PAGE = 100;
type Rows = { readonly subject: Subject; readonly key: string; readonly turn: number; readonly charts: readonly CatalogChart[]; readonly page: CatalogPage };
export type Catalog = {
  /** The charts of the last answer. They stay while another search is on its way, and `searching` says so. */
  readonly charts: readonly CatalogChart[]; readonly page: CatalogPage | undefined; readonly searching: boolean; readonly refused: Refused | undefined; readonly again: () => void;
};
/** The charts that a search finds, page by page until there are as many as are wanted. */
export function useCatalog(plugin: string, { subject }: Charts, query: Query, wanted: number): Catalog {
  const key = JSON.stringify(query), [turn, setTurn] = useState(0), [held, setHeld] = useState<Rows>(), [fault, setFault] = useState<{ readonly of: object; readonly refused: Refused }>();
  const asked = useMemo(() => subject && { subject, key, turn }, [subject, key, turn]);
  const current = held !== undefined && held.subject === subject && held.key === key && held.turn === turn;
  const next = !current ? 0 : held.charts.length < wanted ? held.page.next : undefined, failed = fault !== undefined && fault.of === asked;
  useEffect(() => {
    if (!asked || next === undefined || failed) return;
    const controller = new AbortController(), { signal } = controller;
    ask(plugin, asked.subject, 'helm.charts.search', { ...JSON.parse(asked.key) as Query, offset: next, limit: PAGE }, signal).then(body => {
      if (signal.aborted) return;
      const page = catalogOf(body);
      if (!page) { setFault({ of: asked, refused: unverified }); return; }
      setHeld(last => {
        if (next === 0) return { ...asked, page, charts: page.charts };
        // The index changed between two pages, so a chart could be missing or come twice. The next pass begins again.
        return last?.page.snapshot === page.snapshot ? { ...last, page, charts: [...last.charts, ...page.charts] } : undefined;
      });
    }, (error: unknown) => { if (!signal.aborted) setFault({ of: asked, refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, asked, next, failed]);
  const again = useCallback(() => { setTurn(last => last + 1); }, []);
  useEffect(() => onSources(again), [again]);
  // The plugin answers with the indexes that it has read. The others come with a later question.
  const more = current && !failed && held.page.sources.some(({ state }) => state === 'reading');
  useEffect(() => {
    if (!more) return;
    const next = setTimeout(again, 600);
    return () => { clearTimeout(next); };
  }, [more, held, again]);
  return { charts: held?.charts ?? [], page: held?.page, searching: subject !== undefined && !failed && !current, refused: failed ? fault.refused : undefined, again };
}
