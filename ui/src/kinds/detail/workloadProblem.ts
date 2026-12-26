import { useSignalEvents, type HostRecord, type SignalEventRow } from '@omniviewdev/runtime/ui/v2';
import { createElement, Fragment, useEffect, useMemo, useState } from 'react';

import { podDetail } from '../../pod/data/object';
import { useCrashWords } from '../../pod/logs/lastLines';
import { problemsNow, type PodProblems } from '../../pod/overview/problems';
import { useDue } from '../../pod/overview/usePodProblems';
import type { KindSections, KindSectionsInput, Resolve } from '../definition';
import { count, member, objects, text } from '../object';
import { podDefinition } from '../pods/definition';
import { useKindSource } from '../useKindRows';

import { conditionRows, type ConditionInput } from './conditions';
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

type Failing = { readonly record: HostRecord; readonly name: string; readonly found: PodProblems; readonly problem: Problem };

/** What the cluster refused, without the name of the object it would not make: the reason is at the end of the sentence, where a row cuts it off. The whole sentence is the row's note. */
const refusal = (message: string | undefined): string | undefined => message?.slice(message.indexOf('is forbidden: ') < 0 ? 0 : message.indexOf('is forbidden: ') + 'is forbidden: '.length);

/** The count of the Pods that are not named, by their reasons. */
function rest(failing: readonly Failing[]): Problem {
  const words = new Map<string, number>();
  for (const { problem } of failing) {
    words.set(problem.word, (words.get(problem.word) ?? 0) + 1);
  }

  return { key: 'more', word: `${failing.length.toLocaleString('en-US')} more`, role: 'info', subject: 'Pods', detail: [...words].map(([word, many]) => `${many.toLocaleString('en-US')} ${word}`).join(', ') };
}

const podRow = (name: string, problem: Problem, namespace: string, resolve: Resolve | undefined): Problem => {
  const to = resolve?.({ kind: podDefinition.kind, name, namespace });
  return { ...problem, key: `pod:${name}`, subject: name, ...(to === undefined ? {} : { to }) };
};

// The reads are components the page mounts in its layer, so that a workload that is all there asks the host for nothing: not a hook of the page is another for it.

type Read<T> = { readonly of: string; readonly read: (of: string, value: T) => void };

function PodsRead({ pluginID, connection, namespace, of, read }: Read<readonly HostRecord[]> & { readonly pluginID: string; readonly connection: string; readonly namespace: string }) {
  const scope = useMemo(() => ({ kind: 'oneOf' as const, namespaces: [namespace] }), [namespace]);
  const { data } = useKindSource(podDefinition, { pluginID, connectionID: connection, scope }).collection;
  useEffect(() => {
    if (data !== undefined) {
      read(of, data);
    }
  }, [data, of, read]);
  return null;
}

function EventsRead({ pluginID, record, of, read }: Read<readonly SignalEventRow[]> & { readonly pluginID: string; readonly record: HostRecord }) {
  const { events } = useSignalEvents({ subject: { pluginId: pluginID, route: record.route, reference: record.record.reference }, signal: 'events', enabled: true });
  useEffect(() => {
    read(of, events);
  }, [events, of, read]);
  return null;
}

/** What a read last said, and of which object: what was said of another is nothing. */
function useRead<T>(of: string): readonly [T | undefined, (of: string, value: T) => void] {
  const [held, setHeld] = useState<{ readonly of: string; readonly value: T }>();
  const [read] = useState(() => (from: string, value: T) => {
    setHeld((before) => (before?.of === from && before.value === value ? before : { of: from, value }));
  });
  return [held?.of === of ? held.value : undefined, read];
}

/** The `useSections` of a kind that makes Pods: the table of what is wrong, first on the page. */
export function workloadProblem({ kind, wanted, broken, faults }: WorkloadShape): (input: KindSectionsInput) => KindSections {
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
    const [records, readPods] = useRead<readonly HostRecord[]>(of);
    const own = useMemo(() => (unwell ? records?.filter((pod) => owns(kind, name, uid, pod)) : undefined), [unwell, records, name, uid]);

    // Some problems are problems only once they have lasted: one timer to the next such moment.
    const [waited, setWaited] = useState(0);
    const { failing, due } = useMemo(() => {
      const found = (own ?? []).map((record) => ({ record, name: text(member(member(record.record.body, 'metadata'), 'name')) ?? '', found: problemsNow(podDetail(record), waited) }));
      const moments = found.flatMap((each) => each.found.due ?? []);
      return {
        failing: found
          .flatMap((each): Failing[] => {
            // A container that stopped says most: its row stands for the Pod.
            const problem = each.found.problems.find(({ key }) => key === each.found.crashed) ?? each.found.problems[0];
            return problem === undefined ? [] : [{ ...each, problem }];
          })
          .sort((a, b) => Number(b.problem.role === 'error') - Number(a.problem.role === 'error') || a.name.localeCompare(b.name)),
        due: moments.length === 0 ? undefined : Math.min(...moments),
      };
    }, [own, waited]);
    useDue(due, setWaited);

    const shownPods = useMemo(() => failing.slice(0, SHOWN), [failing]);
    const words = useCrashWords(pluginID, shownPods);

    // A Pod that was not made has no words of its own.
    const missing = own !== undefined && failing.length === 0 && own.length < wanted(spec, status);
    const [events, readEvents] = useRead<readonly SignalEventRow[]>(of);

    const sections = useMemo(() => {
      const refused = missing && events !== undefined ? latestOf(events.filter(({ severity, reason }) => severity === 'warning' && reason === 'FailedCreate')) : undefined;
      const conditions = faults(conditionInputs(member(status, 'conditions')));
      const explained = failing.length > 0 || refused !== undefined || conditions?.some(({ type, status: is }) => type === 'ReplicaFailure' && is === 'True') === true;
      const rest_ = failing.length > SHOWN ? [rest(failing.slice(SHOWN))] : [];
      const problems: Problem[] = [
        ...shownPods.map(({ name: pod, problem }, at) => podRow(pod, words[at]?.find(({ key }) => key === problem.key) ?? problem, namespace, resolve)),
        ...rest_,
        ...(refused === undefined ? [] : [{ key: 'refused', word: refused.reason, role: 'error' as const, subject: kind, detail: refusal(refused.message), note: refused.message, at: refused.at }]),
        ...conditionProblems(conditionRows(explained ? conditions?.filter((condition) => !follows(condition)) : conditions)).map((problem) => (problem.word === 'FailedCreate' ? { ...problem, detail: refusal(problem.detail) } : problem)),
      ];
      // A Pod's name is told apart by its end.
      const headings = failing.length > 0 ? { of: problems.length === shownPods.length + rest_.length ? 'Pod' : 'Pod or condition', figure: 'Last exit', ofWidth: 300 }
        : refused === undefined ? CONDITION_HEADINGS : { of: 'Object', figure: 'Since' };
      const section = problemSection(problems, headings);
      return section === undefined ? [] : [section];
    }, [missing, events, status, failing, shownPods, namespace, words, resolve]);
    const layer = !unwell ? undefined : createElement(
      Fragment,
      null,
      createElement(PodsRead, { pluginID, connection: shown.route.connection, namespace, of, read: readPods }),
      missing ? createElement(EventsRead, { pluginID, record: shown, of, read: readEvents }) : null,
    );
    return { sections, ...(layer === undefined ? {} : { layer }) };
  };
}

/** The Pods a Deployment or a StatefulSet wants: one when it says nothing. */
export const replicasWanted = (spec: unknown): number => count(member(spec, 'replicas')) ?? 1;
