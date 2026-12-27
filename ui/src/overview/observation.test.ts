import { describe, expect, it, vi } from 'vitest';

import { daemonSetRow, type DaemonSetRow } from '../kinds/daemonsets/row';
import type { KindRow } from '../kinds/definition';
import { deploymentRow, type DeploymentRow } from '../kinds/deployments/row';
import { jobRow, type JobRow } from '../kinds/jobs/row';
import { nodeRow, type NodeRow } from '../kinds/nodes/row';
import { type PersistentVolumeClaimRow } from '../kinds/persistentvolumeclaims/row';
import { podDefinition } from '../kinds/pods/definition';
import { podRow, type PodRow } from '../kinds/pods/row';
import { statefulSetRow } from '../kinds/statefulsets/row';
import { statusOf } from '../kinds/status';
import { hostRecord } from '../kinds/testing';
import type { KindView } from '../kinds/useKindRows';
import { claimRule, daemonSetRule, jobRule, nodeRule, podRule, workloadRule } from '../kinds/verdicts';
import { ALL_NAMESPACES } from '../sidebar/scope';

import { observe } from './observation';

// What the cluster overview counts as failing, kind by kind, and what it says of one kind's read. The state words and their roles are the kinds' own (`kinds/status.ts`, `kinds/workload.ts`, each `row.ts`): a rule
// reads a row's status and nothing else it could word again, so the overview and the lists never disagree about what a Pod or a Deployment is. The rules are the mock's `assess` (k8s-cluster.js:194-223).

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const MINUTE = 60_000;

const base: KindRow = { key: 'k', name: 'cart-api', namespace: 'shop', nameTail: 0, createdAt: NOW - 60 * MINUTE };
const pod = (over: Partial<PodRow> = {}): PodRow => ({ ...base, ready: { ready: 1, total: 1 }, status: statusOf('Running'), restarts: 0, node: 'node-1', ip: '10.0.0.1', ...over });
const job = (over: Partial<JobRow> = {}): JobRow => ({ ...base, completions: { ready: 0, total: 1 }, startedAt: undefined, finishedAt: undefined, status: statusOf('Running'), ...over });
const node = (over: Partial<NodeRow> = {}): NodeRow => ({ ...base, namespace: '', status: statusOf('Ready'), version: 'v1.31.4', address: '10.0.0.9', ...over });
const claim = (over: Partial<PersistentVolumeClaimRow> = {}): PersistentVolumeClaimRow => ({ ...base, status: statusOf('Pending'), volume: undefined, capacity: undefined, storageClass: undefined, ...over });
const deployment = (over: Partial<DeploymentRow> = {}): DeploymentRow => ({ ...base, ready: { ready: 3, total: 3 }, updated: 3, status: statusOf('Available'), ...over });
const daemonSet = (over: Partial<DaemonSetRow> = {}): DaemonSetRow => ({ ...base, desired: 3, ready: 3, updated: 3, status: statusOf('Available'), ...over });

describe('the Pods rule: the status word\'s role, and a Pod that runs and is not ready', () => {
  it.each([
    ['CrashLoopBackOff', 'error'],
    ['Error', 'error'],
    ['ImagePullBackOff', 'error'],
    ['OOMKilled', 'error'],
    ['Init:Error', 'error'],
    ['ExitCode:137', 'error'],
    ['Unknown', 'attention'],
  ] as const)('fails a Pod that says %s, in the role the table gives the word (%s)', (word, role) => {
    expect(podRule(pod({ status: statusOf(word) }))).toEqual({ word, role });
  });

  it.each(['Pending', 'ContainerCreating', 'Terminating', 'Completed', 'Succeeded', 'Init:0/1'])('does not fail a Pod that says %s, whether or not its containers are ready (they are not, yet)', (word) => {
    expect(podRule(pod({ status: statusOf(word), ready: { ready: 0, total: 1 } }))).toBeUndefined();
  });

  it('calls a Pod that is Running and has containers that are not ready Not ready, in the attention role (the word is the overview\'s: the table has none for it)', () => {
    expect(podRule(pod({ ready: { ready: 1, total: 2 } }))).toEqual({ word: 'Not ready', role: 'attention' });
    expect(podRule(pod({ ready: { ready: 0, total: 1 } }))).toEqual({ word: 'Not ready', role: 'attention' });
  });

  it('does not fail a Pod that is Running with every container ready, or that lists no containers, or that says no state', () => {
    expect(podRule(pod({ ready: { ready: 2, total: 2 } }))).toBeUndefined();
    expect(podRule(pod({ ready: undefined }))).toBeUndefined();
    expect(podRule(pod({ ready: { ready: 0, total: 0 } }))).toBeUndefined();
    expect(podRule(pod({ status: undefined, ready: { ready: 0, total: 1 } }))).toBeUndefined();
  });

});

describe('the Jobs rule: a Job that failed', () => {
  it('fails a Job whose state is Failed, an error', () => {
    expect(jobRule(job({ status: statusOf('Failed') }))).toEqual({ word: 'Failed', role: 'error' });
  });

  it.each(['Running', 'Complete', 'Suspended', 'Terminating', 'FailureTarget', 'SuccessCriteriaMet'])('does not fail a Job that says %s', (word) => {
    expect(jobRule(job({ status: statusOf(word) }))).toBeUndefined();
  });

  it('says nothing of a Job that says no state', () => {
    expect(jobRule(job({ status: undefined }))).toBeUndefined();
  });
});

describe('the Nodes rule: a Node that is not Ready', () => {
  it('fails a Node that is NotReady (an error) or whose Ready condition nobody reported, Unknown (attention)', () => {
    expect(nodeRule(node({ status: statusOf('NotReady') }))).toEqual({ word: 'NotReady', role: 'error' });
    expect(nodeRule(node({ status: statusOf('Unknown') }))).toEqual({ word: 'Unknown', role: 'attention' });
  });

  it('does not fail a Node that is Ready, or cordoned: Scheduling disabled is a choice, not a failure', () => {
    expect(nodeRule(node({ status: statusOf('Ready') }))).toBeUndefined();
    expect(nodeRule(node({ status: statusOf('Scheduling disabled') }))).toBeUndefined();
    expect(nodeRule(node({ status: undefined }))).toBeUndefined();
  });
});

describe('the rule of a Deployment or a StatefulSet: the word of the counts (`workloadState`), and how many are ready', () => {
  it('fails one that is Unavailable (an error) or Partially ready (attention)', () => {
    expect(workloadRule(deployment({ ready: { ready: 0, total: 3 }, status: statusOf('Unavailable') }))).toEqual({ word: 'Unavailable', role: 'error' });
    expect(workloadRule(deployment({ ready: { ready: 1, total: 3 }, status: statusOf('Partially ready') }))).toEqual({ word: 'Partially ready', role: 'attention' });
  });

  it.each(['Available', 'Progressing', 'Scaled to zero', 'Paused'])('does not fail one that says %s: a rollout in progress, a choice to pause or to scale down, and a healthy one are not failures', (word) => {
    expect(workloadRule(deployment({ status: statusOf(word) }))).toBeUndefined();
  });

  it('says nothing of one that says no state: it did not state its counts, and none is made up', () => {
    expect(workloadRule(deployment({ ready: undefined, status: undefined }))).toBeUndefined();
  });

  it('says what it can of a failing one that states no ready count: the word alone', () => {
    expect(workloadRule(deployment({ ready: undefined, status: statusOf('Unavailable') }))).toEqual({ word: 'Unavailable', role: 'error' });
  });
});

describe('the DaemonSets rule: the same word', () => {
  it('fails one that is Unavailable or Partially ready', () => {
    expect(daemonSetRule(daemonSet({ desired: 4, ready: 0, status: statusOf('Unavailable') }))).toEqual({ word: 'Unavailable', role: 'error' });
    expect(daemonSetRule(daemonSet({ desired: 4, ready: 3, status: statusOf('Partially ready') }))).toEqual({ word: 'Partially ready', role: 'attention' });
  });

  it('does not fail one that is Available, or that says nothing', () => {
    expect(daemonSetRule(daemonSet())).toBeUndefined();
    expect(daemonSetRule(daemonSet({ desired: undefined, ready: undefined, status: undefined }))).toBeUndefined();
  });
});

describe('the PersistentVolumeClaims rule: a claim that is Lost', () => {
  it('fails a claim that is Lost, an error', () => {
    expect(claimRule(claim({ status: statusOf('Lost') }))).toEqual({ word: 'Lost', role: 'error' });
  });

  it('does not fail a claim for having waited: one that waits for its first Pod is Pending for as long as it takes, and a claim that gets no volume is the checks\' to say', () => {
    for (const word of ['Pending', 'Bound', 'Terminating']) {
      expect(claimRule(claim({ status: statusOf(word), createdAt: NOW - 60 * MINUTE }))).toBeUndefined();
    }
  });
});

// The rules over the rows the kinds make of the objects a cluster serves: a rule that read a field its row does not hold would pass above and fail here.
describe('the rules over real rows: the objects a cluster serves, through the kinds\' own row models', () => {
  const record = (object: unknown, type: string) => hostRecord(object, `row:${Math.random()}`, type);
  const meta = (name: string, over: Record<string, unknown> = {}) => ({ name, namespace: 'shop', creationTimestamp: new Date(NOW - 10 * MINUTE).toISOString(), ...over });

  it('fails a Pod whose container waits in CrashLoopBackOff', () => {
    const row = podRow(record({
      metadata: meta('api-1'),
      spec: { containers: [{ name: 'app' }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
    }, '/pods'));

    expect(podRule(row)).toEqual({ word: 'CrashLoopBackOff', role: 'error' });
  });

  it('fails a Pod that runs and has a container that is not ready, and not one whose containers all are', () => {
    const running = (ready: boolean) => podRow(record({
      metadata: meta('api-2'),
      spec: { containers: [{ name: 'app' }] },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }], containerStatuses: [{ name: 'app', ready, restartCount: 0, state: { running: {} } }] },
    }, '/pods'));

    expect(podRule(running(false))).toEqual({ word: 'Not ready', role: 'attention' });
    expect(podRule(running(true))).toBeUndefined();
  });

  it('fails a Deployment with fewer replicas ready than it wants, and one with none ready, and not one that is Available', () => {
    const rowOf = (replicas: number, ready: number) => deploymentRow(record({ metadata: meta('api'), spec: { replicas }, status: { readyReplicas: ready, availableReplicas: ready, updatedReplicas: replicas } }, 'apps/deployments'));

    expect(workloadRule(rowOf(3, 1))).toEqual({ word: 'Partially ready', role: 'attention' });
    expect(workloadRule(rowOf(3, 0))).toEqual({ word: 'Unavailable', role: 'error' });
    expect(workloadRule(rowOf(3, 3))).toBeUndefined();
  });

  it('fails a StatefulSet and a DaemonSet the same way', () => {
    const set = statefulSetRow(record({ metadata: meta('db'), spec: { replicas: 3 }, status: { readyReplicas: 2, availableReplicas: 2, updatedReplicas: 3 } }, 'apps/statefulsets'));
    const daemons = daemonSetRow(record({ metadata: meta('agent'), status: { desiredNumberScheduled: 4, numberReady: 1, numberAvailable: 1, updatedNumberScheduled: 4 } }, 'apps/daemonsets'));

    expect(workloadRule(set)).toEqual({ word: 'Partially ready', role: 'attention' });
    expect(daemonSetRule(daemons)).toEqual({ word: 'Partially ready', role: 'attention' });
  });

  it('fails a Job that has a Failed condition', () => {
    const failed = jobRow(record({ metadata: meta('batch-1'), spec: { completions: 1 }, status: { failed: 1, conditions: [{ type: 'Failed', status: 'True' }] } }, 'batch/jobs'));

    expect(jobRule(failed)).toEqual({ word: 'Failed', role: 'error' });
  });

  it('fails a Node that is not Ready', () => {
    const down = nodeRow(record({ metadata: { name: 'node-2' }, status: { conditions: [{ type: 'Ready', status: 'False' }] } }, '/nodes'));

    expect(nodeRule(down)).toEqual({ word: 'NotReady', role: 'error' });
  });

});

type PodsView = KindView<PodRow>;

/** A view as `useKindRows` hands it over: the rows, the whole set, and what each test changes. */
function view(rows: readonly PodRow[], over: Partial<PodsView> = {}): PodsView {
  return {
    state: rows.length > 0 ? { kind: 'loaded' } : { kind: 'empty' },
    failure: undefined,
    rows,
    loaded: rows.length,
    complete: true,
    count: { kind: 'exact', value: String(rows.length) },
    live: true,
    refreshing: false,
    namespaced: true,
    read: ALL_NAMESPACES,
    connect: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...over,
  };
}

const observePods = (pods: PodsView) => observe(podDefinition, pods, podRule);

describe('observe: what one kind\'s read says', () => {
  it('names the kind it is about, and says it is served', () => {
    const observation = observePods(view([pod()]));

    expect(observation.kind).toBe(podDefinition);
    expect(observation.served).toBe(true);
  });

  it('says every object that fails, in the order of the rows, with its word and its role', () => {
    const rows = [
      pod({ name: 'api-1', namespace: 'shop', status: statusOf('CrashLoopBackOff'), restarts: 4 }),
      pod({ name: 'api-2', namespace: 'shop' }),
      pod({ name: 'web-1', namespace: 'edge', ready: { ready: 0, total: 1 } }),
    ];
    const { failing } = observePods(view(rows));

    expect(failing).toMatchObject([
      { word: 'CrashLoopBackOff', role: 'error', row: { name: 'api-1', namespace: 'shop' } },
      { word: 'Not ready', role: 'attention', row: { name: 'web-1', namespace: 'edge' } },
    ]);
  });

  it('counts the objects that are here and whether they are all of them', () => {
    const rows = [pod(), pod({ name: 'b' })];

    expect(observePods(view(rows))).toMatchObject({ loaded: 2, complete: true, problem: undefined });
  });

  it('says that the objects that are here are not all of them while only the first rows are held', () => {
    const rows = [pod()];

    expect(observePods(view(rows, { complete: false }))).toMatchObject({ loaded: 1, complete: false });
    expect(observePods(view(rows, { complete: true }))).toMatchObject({ loaded: 1, complete: true });
  });

  it('is a kind that is not served when the cluster does not serve the type: there is nothing to say of it', () => {
    expect(observePods(view([], { state: { kind: 'unsupported' }, complete: false }))).toMatchObject({ served: false, problem: undefined, failing: [] });
  });

  it('is on its way while the read has not answered: no rows, not complete, and no problem', () => {
    for (const state of [{ kind: 'connecting' }, { kind: 'disconnected' }, { kind: 'loading' }] as const) {
      expect(observePods(view([], { state, complete: false }))).toMatchObject({ served: true, loaded: 0, complete: false, problem: undefined });
    }
  });

  it('is whole and empty when the complete set holds no object', () => {
    expect(observePods(view([]))).toMatchObject({ served: true, loaded: 0, complete: true, problem: undefined, failing: [] });
  });

  it('has no failing object for a kind that has no rule: it counts its objects and says nothing of what fails', () => {
    const observation = observe(podDefinition, view([pod({ status: statusOf('CrashLoopBackOff') })]), undefined);

    expect(observation.failing).toEqual([]);
    expect(observation.loaded).toBe(1);
  });

});

describe('observe: a read that did not give the objects', () => {
  it('says the user may not list the kind, in the overview\'s own words, with nothing to ask again: the refusal cannot change', () => {
    const { problem } = observePods(view([], { state: { kind: 'denied', message: 'Forbidden.' }, complete: false }));

    expect(problem).toEqual({ denied: true, cause: 'You don\'t have permission to list Pods.', retry: undefined });
  });

  it('says it is the same refusal when it came after the rows were shown: the rows are kept, and so is the refusal', () => {
    const { problem, failing } = observePods(view([pod({ status: statusOf('Error') })], { failure: { kind: 'denied' } }));

    expect(problem).toMatchObject({ denied: true, cause: 'You don\'t have permission to list Pods.' });
    expect(failing).toHaveLength(1);
  });

  it('says why a read failed in the words the lists say, and asks again through the view\'s own retry', () => {
    const retry = vi.fn(async () => undefined);
    const { problem } = observePods(view([], { state: { kind: 'unreachable' }, complete: false, retry }));

    expect(problem).toMatchObject({ denied: false, cause: 'The cluster did not answer.' });
    void problem?.retry?.();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('says what the runtime said of a read that failed for another reason, and the plugin\'s own sentence when it said nothing', () => {
    expect(observePods(view([], { state: { kind: 'failed', message: 'etcdserver: request timed out' }, complete: false })).problem).toMatchObject({ cause: 'etcdserver: request timed out' });
    expect(observePods(view([], { state: { kind: 'failed' }, complete: false })).problem).toMatchObject({ cause: 'Pods could not be read.' });
    expect(observePods(view([], { state: { kind: 'needs-sign-in' }, complete: false })).problem).toMatchObject({ cause: 'The connection needs you to sign in.' });
  });

  it('keeps the rows beside a failure that came after them, and says the failure', () => {
    const { problem, loaded, failing } = observePods(view([pod({ status: statusOf('Error') })], { failure: { kind: 'unreachable', message: 'Lost the cluster.' }, complete: false }));

    expect(problem).toMatchObject({ denied: false, cause: 'Lost the cluster.' });
    expect(loaded).toBe(1);
    expect(failing).toHaveLength(1);
  });

  it('offers no way to ask again where asking cannot help: a connection that is gone', () => {
    expect(observePods(view([], { state: { kind: 'not-found' }, complete: false })).problem).toMatchObject({ retry: undefined });
  });
});
