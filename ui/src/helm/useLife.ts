import { coverageUnitsOf, isCancelledError, scopeKeyOf, type GraphHistoryResult, type GraphPopulationCoverage, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { storageIn } from './change';
import { amountOf, count, each, instant, members, textOf, texts, type Fields } from './fields';
import { useRecording, type PageGraph } from './host';
import type { Subject } from './operate';
import { outsideOf } from './releases';
import { useAskedAgain } from './source';
import { homeOf, known, type Known, type ObjectId, type ReleaseFacts } from './views/facts';
import { MOST, workloadsOf, type Life, type Outside, type Recorded, type Stretch } from './views/living';

const plurals: Readonly<Partial<Record<string, string>>> = { Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets' };
/** One read for each workload is one page of its history. What is older than it is not known here. */
const PAGE = 200;

export function outsideIn(body: unknown, revision: number, read?: string): Known<Outside> | undefined {
  const fields = members(body);
  if (!fields || fields.revision !== revision) return undefined;
  return known({
    read, more: count(fields.moreWrites), missing: count(fields.missing), unread: count(fields.unread), needs: texts(fields.needs),
    stored: new Map(each(fields.stored, item => { const revision = count(item.revision), at = instant(item.at); return revision && at ? { revision, at: Date.parse(at) } : undefined; }).map(({ revision, at }) => [revision, at])),
    writes: each(fields.writes, item => {
      const id = textOf(item.id), kind = textOf(item.kind), name = textOf(item.name), by = textOf(item.by);
      const [version = '', group = ''] = (textOf(item.apiVersion) ?? '').split('/').reverse();
      return id && kind && name && by ? { id, ref: { group, version, kind, name, namespace: textOf(item.namespace) }, by, at: instant(item.at), fields: texts(item.fields), more: count(item.moreFields), cluster: item.cluster === true } : undefined;
    }),
  });
}

const statusTones: Readonly<Partial<Record<string, 'info' | 'warning' | 'error'>>> = { progress: 'info', attention: 'warning', error: 'error' };
function statusIn(facts: Fields | undefined): Stretch['status'] {
  const word = textOf(facts?.status), tone = statusTones[textOf(facts?.statusRole) ?? ''];
  return word && tone ? { word, tone } : undefined;
}

/** The Pods of a rollout move many times, so a history is read again only after this long. */
const AGAIN = 3000;

const millis = (instant: string) => instant === '' ? undefined : Number(instant) / 1000;

/** What is known of a time that nobody recorded is nothing, whatever stood before and after it. */
const without = (stretches: readonly Stretch[], gap: Stretch) => stretches.flatMap(stretch => stretch.to <= gap.from || stretch.from >= gap.to ? [stretch]
  : [...(stretch.from < gap.from ? [{ ...stretch, to: gap.from }] : []), ...(stretch.to > gap.to ? [{ ...stretch, from: gap.to }] : [])]);

/** What a page of history says of the Pods of one workload. `population` is what the host says that it recorded, where it says so.
 * `begin`: when the release began. What had the same names before was of another one. */
export function recordedIn({ versions, next }: Pick<GraphHistoryResult, 'versions' | 'next'>, population: GraphPopulationCoverage | undefined, now: number, begin = 0): Recorded {
  const stretches: Stretch[] = [];
  for (const { from, to, attributes } of versions.toReversed()) {
    const facts = members(attributes), desired = amountOf(facts?.desiredReplicas), all = amountOf(facts?.readyReplicas), begins = millis(from);
    const ready = all !== undefined && desired !== undefined ? Math.min(all, desired) : all; // More than were asked for is a rollout at work.
    // That some are missing is what the numbers say.
    const said = statusIn(facts), status = said?.word === 'Partially ready' && ready !== undefined && desired !== undefined && ready < desired ? undefined : said;
    if (begins === undefined) continue;
    const ends = millis(to) ?? Infinity, last = stretches.at(-1);
    if (last && last.to >= begins && last.ready === ready && last.desired === desired && last.status?.word === status?.word) stretches[stretches.length - 1] = { ...last, to: ends };
    else stretches.push({ from: begins, to: ends, ready, desired, status });
  }
  const first = population && millis(population.firstObserved);
  // Where a page is not all, nothing is known of the time before it.
  const since = Math.max(next === '' ? first ?? stretches[0]?.from ?? now : stretches[0]?.from ?? now, begin);
  // What was recorded before the release was there has its first moment too.
  const began = begin > 0 && next === '' && first !== undefined && first <= begin ? begin : undefined;
  const gaps = population?.gaps.flatMap((gap): readonly Stretch[] => { const from = millis(gap.from); return from === undefined ? [] : [{ from, to: millis(gap.to) ?? Infinity }]; }) ?? [];
  const former: Stretch = { from: -Infinity, to: begin };
  return { state: 'ready', stretches: [former, ...gaps].reduce(without, stretches), since, proven: first !== undefined, gaps: without(gaps, former), began };
}

/** What happened to a release over time: who wrote to its objects, asked once and again when a person asks, and how many Pods its workloads had, where the host keeps a history. Nothing here follows the cluster. */
export function useLife(plugin: string, graph: PageGraph | undefined, subject: Subject | undefined, facts: ReleaseFacts | undefined, shown: boolean): Life | undefined {
  const revision = (facts?.deployed ?? facts?.head)?.number, storage = facts && storageIn(facts), record = subject && 'record' in subject ? subject : undefined;
  const { answer: outside, again: ask } = useAskedAgain(useMemo(() => shown && record && revision && storage ? outsideOf(plugin, record, revision, storage) : undefined, [plugin, shown, record, revision, storage]),
    'read access to the objects of the release', useCallback((body: unknown, read?: string) => revision ? outsideIn(body, revision, read) : undefined, [revision]));

  const recording = useRecording(shown ? graph : undefined), kept = recording.kind === 'ready' && recording.info.available, asking = graph !== undefined && recording.kind === 'reading';
  const address = record?.record.reference.address, home = facts && homeOf(facts.release);
  const asked = useMemo(() => facts && address && home !== undefined ? workloadsOf(facts).slice(0, MOST).map(({ id, ref }): readonly [ObjectId, ResourceReference] => [id,
    { address: { provider: address.provider, authority: address.authority, type: `k8s:apps/${plurals[ref.kind]!}`, scope: [{ dimension: 'namespace', value: ref.namespace ?? home }], id: ref.name } }]) : [], [facts, address, home]);
  // The numbers of the live state are followed already. Where one of them moves, the history has something new.
  const firstDeployed = facts?.record.firstDeployed, began = firstDeployed ? Date.parse(firstDeployed) : 0;
  const key = JSON.stringify([asked, facts?.head.number, facts && workloadsOf(facts).map(({ live }) => live.state === 'known' ? live.value.replicas : live.state)]);
  const [recorded, setRecorded] = useState<ReadonlyMap<ObjectId, Recorded>>(new Map()), [attempt, retry] = useState(0), read = useRef({ at: -AGAIN, attempt: 0 });
  useEffect(() => {
    if (!graph || !kept || !shown) return;
    const controller = new AbortController(), { signal } = controller, target = { pluginID: graph.pluginID, route: graph.route };
    const wait = read.current.attempt === attempt ? read.current.at + AGAIN - performance.now() : 0;
    const begin = () => {
      read.current = { at: performance.now(), attempt };
      const now = Date.now();
      const [references] = [(JSON.parse(key) as [[ObjectId, ResourceReference][]])[0]];
      const coverage = graph.host.coverage({ target, units: coverageUnitsOf(references.map(([, reference]) => reference.address)).units }, { signal }).then(({ populations }) => populations, () => []);
      for (const [id, reference] of references) {
        const { type, scope } = reference.address;
        void Promise.all([graph.host.history({ target: { ...target, reference }, limit: PAGE }, { signal }), coverage]).then(
          ([page, populations]) => recordedIn(page, populations.find(({ population }) => population.type === type && population.scope === scopeKeyOf(scope)), now, began),
          (error: unknown): Recorded | undefined => isCancelledError(error) ? undefined : { state: 'failed' },
        ).then(found => { if (found && !signal.aborted) setRecorded(last => new Map(last).set(id, found)); });
      }
    };
    const timer = setTimeout(begin, Math.max(0, wait));
    return () => { clearTimeout(timer); controller.abort(); };
  }, [graph, kept, shown, key, attempt, began]);
  const again = useCallback(() => { ask(); retry(count => count + 1); }, [ask]);
  return useMemo(() => shown ? { outside, recorded: kept ? recorded : asking ? 'reading' as const : undefined, again } : undefined, [shown, outside, kept, asking, recorded, again]);
}
