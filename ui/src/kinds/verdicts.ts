import type { StatusRole } from '@omniviewdev/kit';

import type { DaemonSetRow } from './daemonsets/row';
import type { KindRow, Ratio } from './definition';
import { leavingStatus, reportOf } from './leaving';
import type { JobRow } from './jobs/row';
import type { NodeRow } from './nodes/row';
import type { PersistentVolumeClaimRow } from './persistentvolumeclaims/row';
import type { PodRow } from './pods/row';
import type { KindStatus } from './status';

// What is wrong with an object, kind by kind: the word the cluster overview counts it by and its list filters it by, so that a count and the rows it opens are one rule. The rules are the mock's `assess`
// (k8s-cluster.js:191-253), written over the rows the kinds make of the objects a cluster serves, so that no state word is made again here: a Pod, a Job, a Node, a claim or a workload is failing when the word its
// own row says is an error or needs attention (`status.ts`, `workload.ts`, each `<kind>/row.ts`). The two words added are the mock's own, and are said where they are made: a Pod that runs and is not ready, and a
// claim that has waited too long.

/** How badly an object fails: an error, or it needs a look. The roles of the table that make an object appear on the page; the others (running, progress, stopped, healthy, info) do not. */
export type Severity = Extract<StatusRole, 'error' | 'attention'>;

/** What a rule says of a row that fails: the word, its role, and what more is known of the object when it is shown alone. */
export type Verdict = { readonly word: string; readonly role: Severity; readonly extra?: string };

/** A kind's rule: whether the row fails, at the instant `now` (a claim fails when it has waited long enough). Nothing for a row that does not. */
export type Rule<TRow extends KindRow> = (row: TRow, now: number) => Verdict | undefined;

const counted = (value: number, one: string): string => `${value.toLocaleString('en-US')} ${one}${value === 1 ? '' : 's'}`;

/** The word of a row whose role is one of the two that fail: of what the object reports, and else of a deletion that has taken long. */
function byRole(row: { readonly status: KindStatus | undefined; readonly reported?: KindStatus | undefined; readonly leaving?: number | undefined }, extra?: string, now = Date.now()): Verdict | undefined {
  const failing = [reportOf(row), row.leaving === undefined ? undefined : leavingStatus(row.leaving, now)].find((status) => status?.role === 'error' || status?.role === 'attention');
  return failing === undefined ? undefined : { word: failing.word, role: failing.role as Severity, ...(extra === undefined ? {} : { extra }) };
}

const readyOf = ({ ready, total }: Ratio): string => `${ready.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ready`;

/**
 * Pods: the status word's role (kubectl's STATUS: CrashLoopBackOff, Error, an image that cannot be pulled), and a Pod that is Running and has containers that are not ready, which the mock calls Not ready (k8s-cluster.js:197):
 * the Pod's `Ready` condition is False when a container is not ready, and the row holds the containers' count, not the condition. A Pod that restarted says how many times.
 */
export const podRule: Rule<PodRow> = (row) => {
  const extra = row.restarts !== undefined && row.restarts > 0 ? counted(row.restarts, 'restart') : undefined;
  const failed = byRole(row, extra);
  if (failed !== undefined) {
    return failed;
  }

  const { ready } = row;
  return row.status?.role === 'running' && ready !== undefined && ready.ready < ready.total ? { word: 'Not ready', role: 'attention', ...(extra === undefined ? {} : { extra }) } : undefined;
};

/** Jobs: a Job whose state is Failed (`jobState`: the Failed condition, when the Job did not complete). */
export const jobRule: Rule<JobRow> = (row, now) => byRole(row, undefined, now);

/** Nodes: a Node that is not Ready (NotReady is an error, Unknown, no Ready condition reported yet, needs a look). A cordoned Node that is Ready is a choice and does not fail. */
export const nodeRule: Rule<NodeRow> = (row, now) => byRole(row, undefined, now);

/** What a Deployment and a StatefulSet say of their counts: the word of `workloadState`, and the replicas that are ready of those it wants. */
type Counted = KindRow & { readonly status: KindStatus | undefined; readonly ready: Ratio | undefined };

/** Deployments and StatefulSets: Unavailable (an error) and Partially ready (needs a look) fail, with `N of M ready`. A rollout in progress, a pause and a scale to zero are not failures. */
export const workloadRule: Rule<Counted> = (row, now) => byRole(row, row.ready === undefined ? undefined : readyOf(row.ready), now);

/** DaemonSets: the same words, over the nodes it wants a Pod on. */
export const daemonSetRule: Rule<DaemonSetRow> = (row, now) => byRole(row, row.desired === undefined || row.ready === undefined ? undefined : readyOf({ ready: row.ready, total: row.desired }), now);

/** How long a claim may be Pending before it is failing: the mock's five minutes (k8s-cluster.js:213). Pending is a state in motion until then. */
export const STUCK_AFTER_MS = 5 * 60_000;

/**
 * PersistentVolumeClaims: Lost (an error), and Pending for more than five minutes, which needs a look: it waits for a volume that does not come. The mock keeps the claim's role as progress; a claim that has stopped
 * being on its way is no longer progress, so it is said as attention. A claim that does not say when it was made has not been seen to wait.
 */
export const claimRule: Rule<PersistentVolumeClaimRow> = (row, now) => {
  const failed = byRole(row);
  if (failed !== undefined) {
    return failed;
  }

  return row.status?.word === 'Pending' && row.createdAt !== undefined && now - row.createdAt > STUCK_AFTER_MS ? { word: 'Pending', role: 'attention', extra: 'waiting for a volume' } : undefined;
};

/**
 * The filter of a list by what the overview counts as wrong: the rule's word for the row. A count of the overview asks a list for exactly its words (`overview/model.ts`). `paths` are what the word is read from.
 */
export function problemFilter<TRow extends KindRow>(rule: Rule<TRow>, paths: readonly string[]) {
  return {
    id: 'problem',
    label: 'Problem',
    aliases: ['Failing'],
    visual: { icon: 'triangle-alert', tone: 'orange' },
    description: 'Match what the overview counts as wrong.',
    kind: 'string',
    suggest: 'observed',
    paths,
    read: (row: TRow) => rule(row, Date.now())?.word,
  } as const;
}
