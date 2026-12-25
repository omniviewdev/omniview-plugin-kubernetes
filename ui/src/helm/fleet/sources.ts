import { callAction, jsonToValue, runAction, useBinding, valueToJSON, type HostRecord, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { members, textOf } from '../fields';
import { refusalOf } from '../operate';

import { offersIn, pairKey, type Offer, type Pair, type Source } from './newer';

// What the repositories of Helm on this machine have of the charts that run. Their indexes are read as they are: nothing is fetched until a person asks for it.
// The host has no read without a connection, so a cluster that is connected carries these. The answer comes from files of this machine, and the cluster is asked nothing.

/** As many charts as one request names. */
const MOST = 500;
type Answer = { readonly state: 'ready' | 'none' | 'failed'; readonly fetched?: string | undefined; readonly offers: ReadonlyMap<string, Offer | undefined> };
type Answers = { /** The indexes as they were when these were given. */ readonly turn: number; readonly of: ReadonlyMap<string, Answer> };
const nobody: Answers = { turn: 0, of: new Map() }, empty: ReadonlyMap<string, Offer | undefined> = new Map();

const bindingOf = (plugin: string, connection: string) => ({ source: 'resources', plugin, connection, type: 'helm:repositories', representation: 'helm-native-v1', scope: [{ dimension: 'domain', match: 'any' }], updates: 'none' }) as const satisfies ResourcesBinding;
const nameOf = ({ record: { reference: { address } } }: HostRecord) => address.id;
const isRegistry = ({ record: { body } }: HostRecord) => members(body)?.type === 'oci';

/** The first repository that was not asked about every chart: one at a time, because an index can be large. */
function nextOf(repositories: readonly HostRecord[], known: Answers['of'], pairs: readonly Pair[]) {
  for (const repository of repositories) {
    const answer = known.get(nameOf(repository));
    if (isRegistry(repository) || (answer && answer.state !== 'ready')) continue;
    const charts = pairs.filter(pair => !answer?.offers.has(pairKey(pair))).slice(0, MOST);
    if (charts.length) return { repository, charts };
  }
  return undefined;
}
async function compare(plugin: string, { route, record: { reference } }: HostRecord, charts: readonly Pair[], signal: AbortSignal) {
  const answer = await callAction({ pluginID: plugin, request: { route, reference, action: 'compare-charts', input: jsonToValue({ charts: charts.map(({ name, version, app }) => ({ name, version, ...(app ? { appVersion: app } : {}) })) }) }, signal });
  return offersIn(reference.address.id, valueToJSON(answer), charts);
}

export type Comparison = {
  readonly state: 'reading' | 'failed' | 'ready'; readonly sources: readonly Source[];
  /** Has Helm fetch every index again. Absent while there is none to fetch. */
  readonly fetchAll?: (() => void) | undefined; readonly fetching: boolean;
  /** The sources whose index was not fetched the last time that a person asked, with the reason. */
  readonly faults: ReadonlyMap<string, string>;
};
/** `through`: the connection that carries the reads. */
export function useComparison(plugin: string, through: string | undefined, pairs: readonly Pair[]): Comparison {
  const { data, state } = useBinding(useMemo(() => through === undefined ? undefined : bindingOf(plugin, through), [plugin, through]));
  const { phase } = state, repositories = useMemo(() => phase === 'ready' ? [...data ?? []].sort((a, b) => nameOf(a) < nameOf(b) ? -1 : 1) : undefined, [phase, data]);
  const [turn, setTurn] = useState(0), [answers, setAnswers] = useState(nobody);
  const known = answers.turn === turn ? answers.of : nobody.of;

  const next = useMemo(() => nextOf(repositories ?? [], known, pairs), [repositories, known, pairs]);
  useEffect(() => {
    if (!next) return;
    const controller = new AbortController(), { signal } = controller, { repository, charts } = next, name = nameOf(repository);
    const hold = (make: (last: Answer | undefined) => Answer) => {
      if (!signal.aborted) setAnswers(last => { const of = last.turn === turn ? last.of : nobody.of; return { turn, of: new Map([...of, [name, make(of.get(name))]]) }; });
    };
    compare(plugin, repository, charts, signal).then(
      found => { hold(last => found ? { state: 'ready', fetched: found.fetched, offers: new Map([...last?.offers ?? [], ...charts.map(pair => [pairKey(pair), found.offers.get(pairKey(pair))] as const)]) } : { state: 'failed', offers: empty }); },
      (error: unknown) => { hold(() => ({ state: refusalOf(error).code === 'NOT_FOUND' ? 'none' : 'failed', offers: empty })); });
    return () => { controller.abort(); };
  }, [plugin, next, turn]);

  const sources = useMemo(() => (repositories ?? []).map((repository): Source => {
    const name = nameOf(repository), address = textOf(members(repository.record.body)?.url) ?? '', answer = known.get(name);
    return { name, address, ...(isRegistry(repository) ? { state: 'registry', offers: empty } : answer ?? { state: pairs.length ? 'reading' : 'ready', offers: empty }) };
  }), [repositories, known, pairs]);

  const [fetching, setFetching] = useState(false), [faults, setFaults] = useState<ReadonlyMap<string, string>>(() => new Map());
  const indexed = useMemo(() => (repositories ?? []).filter(repository => !isRegistry(repository)), [repositories]);
  const fetchAll = useCallback(async () => {
    setFetching(true);
    const failed = new Map<string, string>();
    for (const repository of indexed) {
      const { route, record: { reference } } = repository;
      const outcome = await runAction({ pluginID: plugin, request: { route, reference, action: 'refresh-repository', input: jsonToValue({}) } });
      if (outcome.status !== 'ok') failed.set(nameOf(repository), outcome.status === 'error' ? outcome.message : 'Cancelled');
    }
    setFaults(failed);
    setFetching(false);
    setTurn(last => last + 1);
  }, [plugin, indexed]);
  return { state: repositories ? 'ready' : phase === 'idle' || phase === 'loading' ? 'reading' : 'failed', sources, fetchAll: indexed.length ? () => { void fetchAll(); } : undefined, fetching, faults };
}
