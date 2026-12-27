import { useSignalEvents, type HostRecord, type SignalEventRow } from '@omniviewdev/runtime/ui/v2';
import { createElement, Fragment, useEffect, useMemo, useState } from 'react';

import { podDetail, type ContainerStatusDetail } from '../../pod/data/object';
import { useCrashWords } from '../../pod/logs/lastLines';
import { useMakingProblem } from '../../pod/overview/making';
import { probed, useProbeWords } from '../../pod/overview/probes';
import { problemsNow, type PodProblems } from '../../pod/overview/problems';
import { useDue } from '../../pod/overview/usePodProblems';
import type { KindSections, KindSectionsInput, Resolve } from '../definition';
import { count, member, objects, text } from '../object';
import type { KindStatus } from '../status';
import { podDefinition } from '../pods/definition';
import { authorityIssue, useKindSource } from '../useKindRows';

import { conditionRows, type ConditionInput, notOk, type ConditionRow } from './conditions';
import { conditionInputs } from './object';
import { CONDITION_HEADINGS, conditionProblems, latestOf, problemSection, type Problem } from './problemSection';

// Why a workload is not all there. Its own status says only how many are missing: the reason is in its Pods, each told as its own page tells it (`podProblems`), and where no Pod was made, in what the cluster said of
// making one. The Pods of the workload's namespace are read only while it is not all there, and the log only of the containers that stopped of the Pods that are shown.

/** How many failing Pods are named; the others are counted. */
const SHOWN = 3;

export type WorkloadShape = {
  readonly kind: 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'Job';
  /** How many Pods it wants now. */
  readonly wanted: (spec: unknown, status: unknown) => number;
  /** Whether some of them are not there or not right. */
  readonly broken: (spec: unknown, status: unknown) => boolean;
  /** The row its list shows of it: whether its state word is a fault is known before its Pods are read. */
  readonly row: (host: HostRecord) => { readonly status: KindStatus | undefined };
  /** The conditions of the object that may be faults. */
  readonly faults: (conditions: readonly ConditionInput[] | undefined) => readonly ConditionInput[] | undefined;
};

/** Conditions that only follow from what the Pods say: beside their reason they would say the same again. */
const follows = ({ type, reason }: ConditionInput): boolean => type === 'Available' || type === 'Progressing' || reason === 'BackoffLimitExceeded';

/** Whether the object is the one that made the Pod: a Deployment through the ReplicaSet it named after its template's hash. */
function owns(kind: WorkloadShape['kind'], name: string, uid: string | undefined, pod: HostRecord): boolean {
  const metadata = member(pod.record.body, 'metadata');
  const owners = objects(member(metadata, 'ownerReferences')) ?? [];
  if (kind !== 'Deployment') {
    return owners.some((owner) => owner.kind === kind && owner.name === name && owner.uid === uid);
  }

  const hash = text(member(member(metadata, 'labels'), 'pod-template-hash'));
  return hash !== undefined && owners.some((owner) => owner.kind === 'ReplicaSet' && owner.name === `${name}-${hash}`);
}

// What a crashed container left stays on the page while it runs again, so that the table does not come and go with a container that keeps crashing: for HOLD while the workload is still not all there, and for HOLD_WELL where
// its own status says that it is, and then only for a container that has crashed more than once. Nothing else is held: the rest is over when the status says so.
const HOLD = 60_000;
const HOLD_WELL = 15_000;

/** A Pod of the workload and what its own status says of it. */
type Made = {
  readonly record: HostRecord;
  readonly uid: string;
  readonly name: string;
  readonly found: PodProblems;
  /** It ran to an end that nothing follows: an evicted Pod, a failed attempt. */
  readonly over: boolean;
  /** Of the ReplicaSet the Deployment rolls out now. */
  readonly current: boolean;
  readonly made: number;
};

type Failing = Made & { readonly problem: Problem };

/** The ReplicaSet the Deployment rolls out, which its own words name (`ReplicaSet "web-7d9" has timed out progressing.`). */
const rolledOut = (status: unknown): string | undefined =>
  /"([^"]+)"/.exec(text(objects(member(status, 'conditions'))?.find((condition) => condition.type === 'Progressing')?.message) ?? '')?.[1];

function podOf(record: HostRecord, rollout: string | undefined, now: number): Made {
  const { status, metadata } = podDetail(record);
  return {
    record,
    uid: metadata.uid ?? record.key,
    name: metadata.name ?? '',
    found: problemsNow(podDetail(record), now),
    over: status.phase === 'Failed' || status.phase === 'Succeeded',
    current: rollout === undefined || metadata.ownerReferences.some((owner) => owner.name === rollout),
    made: Date.parse(metadata.creationTimestamp ?? '') || 0,
  };
}

/** What says most first: of the rollout that goes on, then what still runs or waits, errors before the rest, the newest before the older. */
const tells = (a: Failing, b: Failing): number =>
  Number(a.over) - Number(b.over) || Number(b.current) - Number(a.current) || Number(b.problem.role === 'error') - Number(a.problem.role === 'error') || b.made - a.made || a.name.localeCompare(b.name);

/** What a crashed container left of a Pod, and since when its status has not said it. */
type Seen = { readonly problem: Problem; readonly lost?: number | undefined };

const NOTHING_SEEN: ReadonlyMap<string, Seen> = new Map();

function containerOf(record: HostRecord, container: string): ContainerStatusDetail | undefined {
  const { containerStatuses = [], initContainerStatuses = [] } = podDetail(record).status;
  return [...initContainerStatuses, ...containerStatuses].find(({ name }) => name === container);
}

/** When a container last stopped. */
function stoppedAt(record: HostRecord, container: string): number | undefined {
  const status = containerOf(record, container);
  const at = Date.parse((status?.state?.terminated ?? status?.lastState?.terminated)?.finishedAt ?? '');
  return Number.isFinite(at) ? at : undefined;
}

/** Over for good, of a workload that is well: the Pod says so itself (one whose status is behind the workload's is not yet heard) and its container crashed no more than once. */
const healed = (pod: Made, container: string, said: Problem | undefined): boolean => pod.over || (said === undefined && (containerOf(pod.record, container)?.restartCount ?? 0) < 2);

/** What the crashed containers of each Pod left, of the Pods that are still there. The same map while nothing changed. */
function held(before: ReadonlyMap<string, Seen>, pods: readonly (Made & { readonly problem: Problem | undefined })[], now: number, well: boolean): ReadonlyMap<string, Seen> {
  const next = new Map<string, Seen>();
  let same = true;
  for (const pod of pods) {
    const was = before.get(pod.uid);
    const crashed = pod.problem !== undefined && pod.problem.key === pod.found.crashed ? pod.problem : undefined;
    if (!well && crashed !== undefined) {
      next.set(pod.uid, was !== undefined && was.lost === undefined && was.problem === crashed ? was : { problem: crashed });
    } else if (was !== undefined && !(well && healed(pod, was.problem.key, crashed)) && now - (was.lost ?? now) < (well ? HOLD_WELL : HOLD)) {
      next.set(pod.uid, was.lost === undefined ? { problem: was.problem, lost: now } : was);
    }

    same &&= next.get(pod.uid) === was;
  }

  return same && next.size === before.size ? before : next;
}

/** The count of the Pods that are not named, by their reasons. */
function rest(failing: readonly Failing[]): Problem {
  const words = new Map<string, number>();
  for (const { problem } of failing) {
    words.set(problem.word, (words.get(problem.word) ?? 0) + 1);
  }

  return { key: 'more', word: `${failing.length.toLocaleString('en-US')} more`, role: 'info', subject: 'Pods', detail: [...words].map(([word, many]) => `${many.toLocaleString('en-US')} ${word}`).join(', ') };
}

/** The last column of a row of a Pod is an age alone: how its container ended stands before the message. */
function podRow({ name, record }: Made, { meta, detail, ...problem }: Problem, namespace: string, resolve: Resolve | undefined): Problem {
  const to = resolve?.({ kind: podDefinition.kind, name, namespace });
  const said = [meta, detail].filter((part) => part !== undefined).join(' \u00b7 ');
  const at = stoppedAt(record, problem.key);
  return { ...problem, key: `pod:${name}`, subject: name, ...(to === undefined ? {} : { to }), ...(said === '' ? {} : { detail: said }), ...(at === undefined ? {} : { at }) };
}

/** What the cluster refused, without the name of the object it would not make: the reason is at the end of the sentence, where a row cuts it off. The whole sentence is the row's note. */
const refusal = (message: string | undefined): string | undefined => message?.slice(message.indexOf('is forbidden: ') < 0 ? 0 : message.indexOf('is forbidden: ') + 'is forbidden: '.length);

// The reads are components the page mounts in its layer, so that a workload that is all there asks the host for nothing: not a hook of the page is another for it.

type Read<T> = { readonly of: string; readonly read: (of: string, value: T) => void };

/** The Pods of the namespace, or that they may not be listed. */
type Pods = readonly HostRecord[] | 'denied';

function PodsRead({ pluginID, connection, namespace, of, read }: Read<Pods> & { readonly pluginID: string; readonly connection: string; readonly namespace: string }) {
  const scope = useMemo(() => ({ kind: 'oneOf' as const, namespaces: [namespace] }), [namespace]);
  const { target, collection } = useKindSource(podDefinition, { pluginID, connectionID: connection, scope });
  const { data, state } = collection;
  const denied = authorityIssue(target.error) === 'denied' || (state.phase === 'denied' && state.error?.code !== 'UNAUTHORIZED');
  // A list that is empty while it loads says nothing yet.
  const unread = data?.length === 0 && (state.phase === 'loading' || state.phase === 'idle');
  useEffect(() => {
    const said = denied ? 'denied' : unread ? undefined : data;
    if (said !== undefined) {
      read(of, said);
    }
  }, [denied, unread, data, of, read]);
  return null;
}

function EventsRead({ pluginID, record, of, read }: Read<readonly SignalEventRow[]> & { readonly pluginID: string; readonly record: HostRecord }) {
  const { events, phase } = useSignalEvents({ subject: { pluginId: pluginID, route: record.route, reference: record.record.reference }, signal: 'events', enabled: true });
  useEffect(() => {
    if (phase !== 'loading' && phase !== 'idle') {
      read(of, events);
    }
  }, [events, phase, of, read]);
  return null;
}

/** Why a Pod that is still being made is not there yet, from the cluster's warnings of it: the words its own page says. */
function MakingRead({ pluginID, pod, of, read }: Read<Problem | undefined> & { readonly pluginID: string; readonly pod: Made }) {
  const said = useMakingProblem(pluginID, pod.record, pod.found.making);
  useEffect(() => {
    read(of, said);
  }, [said, of, read]);
  return null;
}

/** What the kubelet said of a probe of a Pod, in the row of the container it is of. */
function ProbeRead({ pluginID, pod, of, read }: Read<Problem | undefined> & { readonly pluginID: string; readonly pod: Failing }) {
  const problems = useProbeWords(pluginID, pod.record, pod.found, pod.found.problems);
  const said = problems?.find(({ key }) => key === pod.problem.key);
  useEffect(() => {
    read(of, said === pod.problem ? undefined : said);
  }, [said, pod.problem, of, read]);
  return null;
}

/** What a read last said, and of which object: what was said of another is nothing. */
function useRead<T>(of: string): readonly [T | undefined, (of: string, value: T) => void] {
  const [held_, setHeld] = useState<{ readonly of: string; readonly value: T }>();
  const [read] = useState(() => (from: string, value: T) => {
    setHeld((before) => (before?.of === from && before.value === value ? before : { of: from, value }));
  });
  return [held_?.of === of ? held_.value : undefined, read];
}

/** What several reads last said, each under the name it was asked by. */
function useReads<T>(): readonly [ReadonlyMap<string, T>, (of: string, value: T) => void] {
  const [all, setAll] = useState<ReadonlyMap<string, T>>(new Map());
  const [read] = useState(() => (from: string, value: T) => {
    setAll((before) => (before.get(from) === value ? before : new Map(before).set(from, value)));
  });
  return [all, read];
}

/** A new object is not all there as it should be: within its first minute, and a Deployment for as long as its first progress deadline runs. */
function beingMade(metadata: unknown, status: unknown, now: number): boolean {
  if (now - Date.parse(text(member(metadata, 'creationTimestamp')) ?? '') < 60_000) {
    return true;
  }

  const revision = text(member(member(metadata, 'annotations'), 'deployment.kubernetes.io/revision'));
  return (revision === undefined || revision === '1') && objects(member(status, 'conditions'))?.some((condition) => condition.type === 'Progressing' && condition.status === 'True' && condition.reason !== 'NewReplicaSetAvailable') === true;
}

/** How many rows of Pods a workload whose state word is a fault will have, as far as its status says: none while some of its Pods are still of the template before. */
function rowsToCome(role: KindStatus['role'] | undefined, wanted: number, status: unknown): number {
  // Where the cluster refused to make any, there is no Pod to have a row: the refusal is the one row.
  const refused = objects(member(status, 'conditions'))?.some((condition) => condition.type === 'ReplicaFailure' && condition.status === 'True') === true;
  if (refused && (count(member(status, 'replicas')) ?? 0) === 0) {
    return Math.min(wanted, 1);
  }

  const updated = count(member(status, 'updatedReplicas')) ?? count(member(status, 'updatedNumberScheduled')) ?? wanted;
  if ((role !== 'error' && role !== 'attention') || updated < wanted) {
    return 0;
  }

  // A Job counts what failed; the others, what is not ready.
  const absent = count(member(status, 'failed')) ?? wanted - (count(member(status, 'readyReplicas')) ?? count(member(status, 'numberReady')) ?? 0);
  return Math.min(Math.max(absent, 1), SHOWN) + (absent > SHOWN ? 1 : 0);
}

/** The check that says of a Deployment or a Job what a condition's row says. */
const CHECKS: Readonly<Record<string, string>> = {
  ReplicaFailure: 'kubernetes/deployment.cannot-create-pods',
  Progressing: 'kubernetes/deployment.rollout-stuck',
  Failed: 'kubernetes/job.failed',
};

/** The checks that the rows of the page say: by the conditions it shows, and by the refusal the events told. */
const coveredChecks = (rows: readonly ConditionRow[], refused: boolean): readonly string[] => [
  ...new Set([...(refused ? ['kubernetes/deployment.cannot-create-pods'] : []), ...rows.filter(notOk).flatMap(({ type }) => (Object.hasOwn(CHECKS, type) ? [CHECKS[type]] : []))]),
];

/** The `useSections` of a kind that makes Pods: the table of what is wrong, first on the page. */
export function workloadProblem({ kind, wanted, broken, faults, row }: WorkloadShape): (input: KindSectionsInput) => KindSections {
  return function useWorkloadProblem({ pluginID, shown, resolve }) {
    const body = shown?.record.body;
    const metadata = member(body, 'metadata');
    const name = text(member(metadata, 'name')) ?? '';
    const uid = text(member(metadata, 'uid'));
    const namespace = text(member(metadata, 'namespace')) ?? '';
    const spec = member(body, 'spec');
    const status = member(body, 'status');
    const unwell = shown !== undefined && broken(spec, status);

    const of = shown === undefined ? '' : JSON.stringify([shown.route.connection, namespace, name, uid]);
    const [answer, readPods] = useRead<Pods>(of);
    const records = answer === 'denied' ? undefined : answer;
    // What was wrong a moment ago, of this object. While anything is held its Pods are read on, though its status says for a moment that all is well.
    const [seen, setSeen] = useState<{ readonly of: string; readonly pods: ReadonlyMap<string, Seen> }>({ of, pods: NOTHING_SEEN });
    const before = seen.of === of ? seen.pods : NOTHING_SEEN;
    const asking = unwell || before.size > 0;

    // Some problems are problems only once they have lasted, and a remembered one only for so long: one timer to the next such moment.
    const [waited, setWaited] = useState(0);
    const rollout = rolledOut(status);
    // The time is read again when the workload says otherwise of itself: what is held is held from then.
    const { pods, now, well } = useMemo(() => {
      const at = Math.max(waited, Date.now());
      return { pods: asking ? records?.filter((pod) => owns(kind, name, uid, pod)).map((record) => podOf(record, rollout, at)) : undefined, now: at, well: !unwell };
    }, [asking, records, name, uid, rollout, waited, unwell]);

    // A Pod that is being made says nothing of itself: the cluster's warnings of it do.
    const making = useMemo(() => (pods ?? []).filter((pod) => pod.found.making !== undefined).slice(0, SHOWN), [pods]);
    const [warned, readWarned] = useReads<Problem | undefined>();
    const said = useMemo(
      () =>
        (pods ?? []).map((pod) => {
          // Why the Pod itself was ended (evicted) goes before how its containers ended; else a container that stopped says most.
          const own = pod.found.problems.find(({ key }) => key === 'pod') ?? pod.found.problems.find(({ key }) => key === pod.found.crashed) ?? pod.found.problems[0];
          return { ...pod, problem: own ?? (pod.found.making === undefined ? undefined : warned.get(pod.uid)) };
        }),
      [pods, warned],
    );
    const remembered = pods === undefined ? before : held(before, said, now, well);
    if (seen.of !== of || remembered !== seen.pods) {
      setSeen({ of, pods: remembered });
    }

    const failing = useMemo(
      () =>
        said
          .filter((pod) => unwell || !pod.over)
          .flatMap((pod): Failing[] => {
            // Of a workload that is well, only what is held is told: what its Pods still say of the past is for their own pages.
            const kept = remembered.get(pod.uid)?.problem;
            const problem = unwell ? pod.problem ?? kept : kept;
            // What the status no longer says is told as it was, with the log of the container it was said of.
            const found = problem !== undefined && problem !== pod.problem ? { ...pod.found, problems: [problem], crashed: problem.key } : pod.found;
            return problem === undefined ? [] : [{ ...pod, found, problem }];
          })
          .sort(tells),
      [said, remembered, unwell],
    );
    const due = useMemo(() => {
      const moments = [...(pods ?? []).flatMap((pod) => pod.found.due ?? []), ...[...remembered.values()].flatMap(({ lost }) => (lost === undefined ? [] : [lost + (unwell ? HOLD : HOLD_WELL)]))];
      return moments.length === 0 ? undefined : Math.min(...moments);
    }, [pods, remembered, unwell]);
    useDue(due, setWaited);

    const shownPods = useMemo(() => failing.slice(0, SHOWN), [failing]);
    const words = useCrashWords(pluginID, shownPods);
    const probes = useMemo(() => shownPods.filter((pod) => probed(pod.record, pod.found) !== undefined), [shownPods]);
    const [kubelet, readKubelet] = useReads<Problem | undefined>();

    const places = unwell && !beingMade(metadata, status, now) ? rowsToCome(row(shown).status?.role, wanted(spec, status), status) : 0;

    // A Pod that was not made has no words of its own.
    const denied = unwell && answer === 'denied';
    const missing = denied || (unwell && pods !== undefined && failing.length === 0 && pods.length < wanted(spec, status));
    const [events, readEvents] = useRead<readonly SignalEventRow[]>(of);

    const sections = useMemo(() => {
      const refused = missing && events !== undefined ? latestOf(events.filter(({ severity, reason }) => severity === 'warning' && reason === 'FailedCreate')) : undefined;
      const conditions = faults(conditionInputs(member(status, 'conditions')));
      // Until the Pods (and, where there are none, the events) are read, the rows to come hold their places: nothing moves when they arrive.
      const reading = places > 0 && (answer === undefined || (missing && events === undefined));
      const explained = reading || failing.length > 0 || refused !== undefined || conditions?.some(({ type, status: is }) => type === 'ReplicaFailure' && is === 'True') === true;
      const rest_ = failing.length > SHOWN ? [rest(failing.slice(SHOWN))] : [];
      const problems: Problem[] = [
        ...(denied ? [{ key: 'denied', word: 'Forbidden', role: 'attention' as const, subject: podDefinition.nouns.other, detail: 'You may not list Pods in this namespace.' }] : []),
        ...shownPods.map((pod, at) => podRow(pod, kubelet.get(pod.uid) ?? words[at]?.find(({ key }) => key === pod.problem.key) ?? pod.problem, namespace, resolve)),
        ...rest_,
        ...(refused === undefined ? [] : [{ key: 'refused', word: refused.reason, role: 'error' as const, subject: kind, detail: refusal(refused.message), note: refused.message, at: refused.at }]),
        ...conditionProblems(conditionRows(explained ? conditions?.filter((condition) => !follows(condition)) : conditions)).map((problem) => (problem.word === 'FailedCreate' ? { ...problem, detail: refusal(problem.detail) } : problem)),
      ];
      for (let at = problems.length; reading && at < places; at += 1) {
        problems.push({ key: `reading:${String(at)}`, word: 'Reading', role: 'progress', subject: '' });
      }

      // A Pod's name is told apart by its end.
      const headings = failing.length > 0 || reading ? { of: reading || problems.length === shownPods.length + rest_.length ? 'Pod' : 'Pod or condition', figure: 'Last exit', ofWidth: 300 }
        : refused === undefined && !denied ? CONDITION_HEADINGS : { of: 'Object', figure: 'Since' };
      const section = problemSection(problems, headings, undefined, coveredChecks(conditionRows(explained ? conditions?.filter((condition) => !follows(condition)) : conditions), refused !== undefined));
      return section === undefined ? [] : [section];
    }, [denied, missing, places, answer, events, status, failing, shownPods, namespace, words, kubelet, resolve]);
    const layer = !asking || shown === undefined ? undefined : createElement(
      Fragment,
      null,
      createElement(PodsRead, { pluginID, connection: shown.route.connection, namespace, of, read: readPods }),
      missing ? createElement(EventsRead, { pluginID, record: shown, of, read: readEvents }) : null,
      making.map((pod) => createElement(MakingRead, { key: pod.uid, pluginID, pod, of: pod.uid, read: readWarned })),
      probes.map((pod) => createElement(ProbeRead, { key: `probe:${pod.uid}`, pluginID, pod, of: pod.uid, read: readKubelet })),
    );
    return { sections, ...(layer === undefined ? {} : { layer }) };
  };
}

/** The Pods a Deployment or a StatefulSet wants: one when it says nothing. */
export const replicasWanted = (spec: unknown): number => count(member(spec, 'replicas')) ?? 1;
