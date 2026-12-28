import { callAction, jsonToValue, useResolvedResourceTarget, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useServerVersion } from '../host';
import { OF_PLUGIN, refusalOf, requestFor, type Subject } from '../operate';
import { onSources } from '../sources/ask';

import type { Compared } from './compared';
import { catalogOf, CHART_TYPE, fileTextOf, plainCharts, type CatalogChart, type CatalogPage, type ChartRef } from './model';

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
export type Charts = { readonly subject?: Subject | undefined; /** The cluster that the questions are about, also where the plugin itself answers for it. */ readonly about?: string | undefined; /** The Kubernetes of the cluster, as the connection knows it. A chart is shown without it, and told anew when it comes. */ readonly kube?: string | undefined };
/** The questions whose answer says whether a chart fits the cluster, or what it makes there. */
const ofCluster: ReadonlySet<string> = new Set(['helm.charts.versions', 'helm.charts.read', 'helm.charts.render']);
export const withKube = <T extends object>(action: string, input: T, kube: string | undefined): T => kube && ofCluster.has(action) ? { ...input, kubeVersion: kube } : input;
/** Whether an answer stays in sight while the same is asked again: it is about the same cluster, or it was asked of none and for no Kubernetes. */
export const goesOnWith = (before: Omit<Charts, 'subject'>, now: Omit<Charts, 'subject'>) => before.about === now.about || (before.about === undefined && before.kube === undefined);
/** How long a cluster has to say what its charts are, in milliseconds. */
const SOON = 300;
/** Whether the page has no cluster any more. What was read of the charts holds, and what was said of the cluster does not. */
export const leaves = (before: Omit<Charts, 'subject'>, now: Omit<Charts, 'subject'>) => before.about !== undefined && now.about === undefined;
/** Whom the questions about charts go to. With a cluster the answers say which charts it has and takes. Without one, or where it does not answer, the plugin itself says the rest. On a page that is in no cluster (`where`) it does so meanwhile too. */
export function useCharts(plugin: string, { id: connection, pending, where }: Pick<Compared, 'id' | 'pending'> & Partial<Pick<Compared, 'where'>>): Charts {
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: connection ?? '' }, type: CHART_TYPE, scope: everywhere, enabled: connection !== undefined }), kube = useServerVersion(plugin, connection);
  // The charts are on this computer, so a slow cluster keeps nobody from them. One that answers soon is asked alone.
  const waits = !pending && connection !== undefined && !data && !error && where !== undefined && !where.here, [slow, setSlow] = useState<string>();
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => { setSlow(connection); }, SOON);
    return () => { clearTimeout(timer); };
  }, [waits, connection]);
  if (slow !== undefined && !waits) setSlow(undefined);
  const instead = waits && slow === connection;
  const subject = useMemo((): Subject | undefined => {
    if (pending) return undefined;
    if (connection === undefined || error || instead) return OF_PLUGIN;
    if (!data) return undefined;
    const { route, provider, authority, type, scope } = data.target;
    return { route, typeTarget: { provider, authority, type, scope } };
  }, [data, error, connection, pending, instead]);
  return useMemo(() => ({ subject, about: connection, kube }), [subject, connection, kube]);
}

type Input = Readonly<Record<string, string | number | boolean | readonly string[]>>;
export const ask = async (plugin: string, subject: Subject, action: string, input: Input, signal: AbortSignal) => valueToJSON(await callAction({ ...requestFor(plugin, subject, action, jsonToValue(input)), signal }));
const unverified: Refused = { code: 'UNVERIFIED', message: 'Answer not verified' }, stopped: Refused = { code: 'STOPPED', message: 'Stopped' };

/** The host hands the sentence of a refused read on, and not the field that it is about. The plugin has one sentence for each. */
const fieldOf = (message: string) => /^Login (?:needed|not sent)/.test(message) ? '/login' : message === 'Source changed' || /not configured|not in the list|index of this \w+ (?:is|was) not/i.test(message) ? '/source' : /no such chart|another chart/.test(message) ? '/name' : /version/.test(message) ? '/version' : undefined;
export const refusedOf = (error: unknown): Refused => { const refused = refusalOf(error); return refused.field ? refused : { ...refused, field: fieldOf(refused.message) }; };

type Question = Omit<Charts, 'subject'> & { readonly key: string; readonly turn: number };
/** What of an answer stays in sight while `now` is asked. `plain` takes out what it says of its cluster. */
function standing<T>({ asked, answer }: { readonly asked: Question; readonly answer: Answer<T> }, now: Question, plain: ((value: T) => T) | undefined): Answer<T> | undefined {
  if (answer.state !== 'ready' || asked.key !== now.key || asked.turn !== now.turn) return undefined;
  return goesOnWith(asked, now) ? answer : plain && leaves(asked, now) ? { ...answer, value: plain(answer.value) } : undefined;
}
const asItIs = <T>(value: T) => value;
/** The answer to one question. Another question, or `again`, asks once more. The same question to a cluster that came up, or that said its version, leaves the last answer in sight. Where the page has no cluster any more it stays without what it says of that one (`plain`). Without an input nothing is asked. `read` and `plain` stay the same functions. */
export function useAnswer<T>(plugin: string, { subject, about, kube }: Charts, action: string, input: Input | undefined, read: (body: unknown) => T | undefined, plain: ((value: T) => T) | undefined = ofCluster.has(action) ? undefined : asItIs): { readonly answer: Answer<T> | undefined; readonly again: () => void; readonly stop: () => void } {
  const key = input && JSON.stringify(input), [turn, setTurn] = useState(0);
  const told = ofCluster.has(action) ? kube : undefined;
  const asked = useMemo(() => subject && key ? { subject, about, key, turn, kube: told } : undefined, [subject, about, key, turn, told]);
  const [held, setHeld] = useState<{ readonly asked: NonNullable<typeof asked>; readonly answer: Answer<T> }>(), going = useRef<AbortController>(undefined);
  useEffect(() => {
    if (!asked) return;
    const controller = new AbortController(), { signal } = controller, turn = nextTurn();
    going.current = controller;
    // What was read of the chart is still so when the cluster gives no answer.
    const hold = (answer: Answer<T>) => { if (!signal.aborted) setHeld(last => ({ asked, answer: answer.state === 'failed' && last && standing(last, asked, plain) || answer })); };
    ask(plugin, asked.subject, action, withKube(action, JSON.parse(asked.key) as Input, asked.kube), signal).then(
      body => { const value = read(body); hold(value === undefined ? { state: 'failed', refused: unverified } : { state: 'ready', value, turn }); },
      (error: unknown) => { hold({ state: 'failed', refused: refusedOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read, plain]);
  const again = useCallback(() => { setTurn(last => last + 1); }, []), stop = useCallback(() => { if (!asked) return; going.current?.abort(); setHeld({ asked, answer: { state: 'failed', refused: stopped } }); }, [asked]);
  const kept = useMemo(() => !key || !held ? undefined : held.asked === asked ? held.answer : standing(held, { about, key, turn }, plain), [held, asked, about, key, turn, plain]);
  return { answer: !key ? undefined : kept ?? reading, again, stop };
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
/** The seconds before each further look at releases that are not all read. */
export const PAUSES: readonly number[] = [1, 2, 4, 8, 15, 30, 60];
type Rows = Omit<Charts, 'subject'> & { readonly subject: Subject; readonly key: string; readonly turn: number; readonly charts: readonly CatalogChart[]; readonly page: CatalogPage; /** What the same search had before, for as long as this one has fewer charts. */ readonly before?: Pick<Rows, 'charts' | 'page'> | undefined };
export type Catalog = {
  /** The charts of the last answer. They stay while another search is on its way, and `searching` says so. Those of another cluster do not: they say what is installed there. */
  readonly charts: readonly CatalogChart[]; readonly page: CatalogPage | undefined; readonly searching: boolean; readonly refused: Refused | undefined; readonly again: () => void;
};
/** The rows without what they say of a cluster. What a person asked for by that has none then. */
const plainRows = ({ charts, page }: Pick<Rows, 'charts' | 'page'>): Pick<Rows, 'charts' | 'page'> => ({ charts: plainCharts(charts), page: { ...page, installs: 'unknown' } });
/** Whether two searches differ only in the Kubernetes that they are for. */
const isSameSearch = (one: string, other: string) => { const plain = (key: string) => JSON.stringify({ ...JSON.parse(key) as Query, kubeVersion: undefined }); return one === other || plain(one) === plain(other); };
/** The charts that a search finds, page by page until there are as many as are wanted. */
export function useCatalog(plugin: string, { subject, about }: Charts, query: Query, wanted: number): Catalog {
  const key = JSON.stringify(query), [turn, setTurn] = useState(0), [held, setHeld] = useState<Rows>(), [fault, setFault] = useState<{ readonly of: object; readonly refused: Refused }>();
  const asked = useMemo(() => subject && { subject, about, kube: query.kubeVersion, key, turn }, [subject, about, query.kubeVersion, key, turn]);
  const current = held !== undefined && held.subject === subject && held.about === about && held.key === key && held.turn === turn;
  const next = !current ? 0 : held.charts.length < wanted ? held.page.next : undefined, failed = fault !== undefined && fault.of === asked;
  useEffect(() => {
    if (!asked || next === undefined || failed) return;
    const controller = new AbortController(), { signal } = controller;
    ask(plugin, asked.subject, 'helm.charts.search', { ...JSON.parse(asked.key) as Query, offset: next, limit: PAGE }, signal).then(body => {
      if (signal.aborted) return;
      const page = catalogOf(body);
      if (!page) { setFault({ of: asked, refused: unverified }); return; }
      setHeld(last => {
        const fill = (charts: readonly CatalogChart[], before: Rows['before']): Rows => ({ ...asked, page, charts, before: before && page.next !== undefined && charts.length < before.charts.length ? before : undefined });
        if (next === 0) return fill(page.charts, !last || !isSameSearch(last.key, asked.key) ? undefined : goesOnWith(last, asked) ? last.before ?? last : leaves(last, asked) ? plainRows(last.before ?? last) : undefined);
        // The index changed between two pages, so a chart could be missing or come twice. The next pass begins again.
        return last?.page.snapshot === page.snapshot ? fill([...last.charts, ...page.charts], last.before) : undefined;
      });
    }, (error: unknown) => { if (!signal.aborted) setFault({ of: asked, refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, asked, next, failed]);
  const again = useCallback(() => { setTurn(last => last + 1); }, []);
  useEffect(() => onSources(again), [again]);
  // The plugin answers with the indexes that it has read. The others come with a later question.
  const more = current && !failed && held.page.sources.some(({ state }) => state === 'reading');
  // The releases come in after the page opened. Until all are read it asks again, ever more seldom. No source and no cluster is asked for it.
  const awaits = current && !failed && !more && subject !== OF_PLUGIN && held.page.installs !== 'known', tries = useRef(0);
  useEffect(() => { tries.current = 0; }, [subject]);
  useEffect(() => {
    const pause = PAUSES[tries.current];
    if (!awaits || pause === undefined) return;
    const next = setTimeout(() => { tries.current += 1; again(); }, pause * 1000);
    return () => { clearTimeout(next); };
  }, [awaits, held, again]);
  useEffect(() => {
    if (!more) return;
    const next = setTimeout(again, 600);
    return () => { clearTimeout(next); };
  }, [more, held, again]);
  // As many as were in sight, or as many as the page wants now.
  const filling = held?.before !== undefined && held.charts.length < Math.min(held.before.charts.length, wanted);
  if (held?.before && !filling) setHeld({ ...held, before: undefined }); // They never come back.
  const byCluster = query.installed || query.updates, shown = useMemo(() => {
    const rows = filling ? held?.before : held;
    return !held || !rows ? undefined : goesOnWith(held, { about }) ? rows : leaves(held, { about }) && !byCluster ? plainRows(rows) : undefined;
  }, [held, filling, about, byCluster]);
  return { charts: shown?.charts ?? [], page: shown?.page, searching: subject !== undefined && !failed && !current, refused: failed ? fault.refused : undefined, again };
}
