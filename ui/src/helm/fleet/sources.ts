import { callAction, jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { OF_PLUGIN, requestFor, type Subject } from '../operate';
import { useRefreshing } from '../sources/ask';

import { mergedSources, sourcesIn, type Pair, type Source } from './newer';

// What the sources of this machine have of the charts that run. Their indexes are read as they are: nothing is fetched until a person asks for it.
// The answer comes from files of this machine, so no cluster is asked and none has to be connected.

/** As many charts as one request names, and how long to wait for an index that the plugin still reads. */
const MOST = 500, PAUSE = 600;
async function askAll(plugin: string, subject: Subject, pairs: readonly Pair[], signal: AbortSignal) {
  let all: readonly Source[] | undefined;
  for (let from = 0; from === 0 || from < pairs.length; from += MOST) {
    const charts = pairs.slice(from, from + MOST), input = jsonToValue({ charts: charts.map(({ name, version, app, kube }) => ({ name, version, ...(app ? { appVersion: app } : {}), ...(kube ? { kubeVersion: kube } : {}) })) });
    const found = sourcesIn(valueToJSON(await callAction({ ...requestFor(plugin, subject, 'helm.charts.newer', input), signal })), charts);
    if (!found) throw new Error('Answer not verified');
    all = all ? mergedSources(all, found) : found;
  }
  return all ?? [];
}

export type Comparison = {
  readonly state: 'reading' | 'failed' | 'ready'; readonly sources: readonly Source[];
  /** Has every index fetched again. Absent while there is none to fetch. */
  readonly fetchAll?: (() => void) | undefined; readonly fetching: boolean;
  /** Why the last fetch did not begin. */
  readonly fault?: string | undefined;
};
const nobody: readonly Source[] = [];
/** What every source has of these charts. Nothing is asked without them. The answer to the charts of before stays until there is one to these. Another `turn` asks again. */
export function useOffers(plugin: string, pairs: readonly Pair[] | undefined, turn?: unknown, subject: Subject = OF_PLUGIN) {
  const [again, setAgain] = useState(0), asked = useMemo(() => pairs && { pairs, subject, again, turn }, [pairs, subject, again, turn]);
  const [held, hold] = useState<{ readonly of: object; readonly sources?: readonly Source[] | undefined }>();
  useEffect(() => {
    if (!asked) return;
    const controller = new AbortController(), { signal } = controller;
    askAll(plugin, asked.subject, asked.pairs, signal).then(
      sources => { if (!signal.aborted) hold({ of: asked, sources }); },
      () => { if (!signal.aborted) hold(last => ({ of: asked, sources: last?.sources })); });
    return () => { controller.abort(); };
  }, [plugin, asked]);
  const answered = held !== undefined && held.of === asked, waits = answered && held.sources?.some(({ state }) => state === 'reading') === true;
  useEffect(() => {
    if (!waits) return;
    const next = setTimeout(() => { setAgain(last => last + 1); }, PAUSE);
    return () => { clearTimeout(next); };
  }, [waits, held]);
  return { sources: held?.sources, answered };
}
/** They are compared when the page opens, for each chart that is new, and when a fetch ends. */
export function useComparison(plugin: string, pairs: readonly Pair[]): Comparison {
  const { busy, refresh, fault } = useRefreshing(plugin);
  const { sources: held, answered } = useOffers(plugin, pairs, busy), sources = held ?? nobody, fetchAll = useCallback(() => { void refresh([]); }, [refresh]);
  return { state: held ? 'ready' : answered ? 'failed' : 'reading', sources, fetchAll: sources.length ? fetchAll : undefined, fetching: busy, fault };
}
