import { describe, expect, it } from 'vitest';

import { uncovered, type Failing } from './failing';
import { finding, mutedOn } from './testing';

// Which failing objects no finding speaks of.

const PODS = 'k8s:/pods', DEPLOYMENTS = 'k8s:apps/deployments', STATEFULSETS = 'k8s:apps/statefulsets', JOBS = 'k8s:batch/jobs';

const failing = (type: string, name: string, over: Partial<Failing> = {}): Failing => ({ type, noun: 'object', name, namespace: 'shop', word: 'Failed', role: 'error', ...over });
const podOf = (name: string, kind: string, owner: string): Failing => failing(PODS, name, { controller: { kind, name: owner } });
const on = (type: string, id: string, over: { readonly name?: string; readonly members?: number; readonly namespace?: string } = {}) => finding(id, {
  name: over.name ?? id,
  members: over.members ?? 1,
  target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type, scope: [{ dimension: 'namespace', value: over.namespace ?? 'shop' }], id } } },
});
const names = (list: ReturnType<typeof uncovered>) => list.map((one) => [one.name, one.members]);

describe('uncovered', () => {
  it('leaves out what a finding is on, and keeps the same name in another namespace and another type', () => {
    const list = [failing(JOBS, 'reindex'), failing(JOBS, 'reindex', { namespace: 'batch' }), failing(DEPLOYMENTS, 'reindex')];

    expect(uncovered(list, [on(JOBS, 'reindex')]).map((one) => [one.type, one.namespace])).toEqual([[JOBS, 'batch'], [DEPLOYMENTS, 'shop']]);
  });

  it('says nothing of a Deployment or its Pods where a finding is on one of its Pods, or a row of several is of it', () => {
    const list = [failing(DEPLOYMENTS, 'api'), podOf('api-7d9-a', 'ReplicaSet', 'api-7d9'), podOf('api-7d9-b', 'ReplicaSet', 'api-7d9')];

    expect(uncovered(list, [on(PODS, 'api-7d9-a', { name: 'api', members: 2 })])).toEqual([]);
    expect(uncovered(list, [on(PODS, 'api-7d9-b')])).toEqual([]);
  });

  it('says a workload that fails once, not its Pods beside it, and the Pods of another owner as one row', () => {
    const list = [failing(DEPLOYMENTS, 'api'), podOf('api-7d9-a', 'ReplicaSet', 'api-7d9'), podOf('agent-x', 'DaemonSet', 'agent'), podOf('agent-y', 'DaemonSet', 'agent'), failing(PODS, 'bare')];

    expect(names(uncovered(list, []))).toEqual([['api', 1], ['agent', 2], ['bare', 1]]);
  });

  it('matches an owner by its kind and name, the kind being that of the Pod that the row names', () => {
    const found = [on(PODS, 'web-7d9-a', { name: 'web', members: 3 })];
    const crashing = podOf('web-7d9-a', 'ReplicaSet', 'web-7d9');

    expect(uncovered([failing(DEPLOYMENTS, 'web'), failing(STATEFULSETS, 'web'), crashing], found).map((one) => one.type)).toEqual([STATEFULSETS]);
    expect(names(uncovered([crashing, podOf('web-7d9-b', 'ReplicaSet', 'web-7d9'), podOf('web-0', 'StatefulSet', 'web')], found))).toEqual([['web-0', 1]]);
  });

  it('leaves out what has a muted finding, and the workload of a muted Pod, and nothing else', () => {
    const list = [failing(JOBS, 'reindex'), failing(JOBS, 'other'), failing(DEPLOYMENTS, 'api'), podOf('api-7d9-a', 'ReplicaSet', 'api-7d9'), failing(DEPLOYMENTS, 'web')];

    expect(uncovered(list, [], [mutedOn('reindex', JOBS), mutedOn('api-7d9-a')]).map((one) => one.name)).toEqual(['other', 'web']);
    expect(uncovered([failing(JOBS, 'reindex')], [], [mutedOn('reindex', JOBS, [{ dimension: 'namespace', value: 'batch' }])])).toHaveLength(1);
  });

  // A Pod reads "Completed" for seconds at each restart: it does not fail then, and its workload does.
  it('ties a Pod to its workload also where the Pod does not fail, unless it is up', () => {
    const list = [failing(STATEFULSETS, 'redis')];
    const pod = (ready: number) => [{ name: 'redis-0', namespace: 'shop', controller: { kind: 'StatefulSet', name: 'redis' }, ready: { ready, total: 1 } }];

    expect(uncovered(list, [], [mutedOn('redis-0')], pod(0))).toEqual([]);
    expect(uncovered(list, [on(PODS, 'redis-0')], [], pod(0))).toEqual([]);
    expect(uncovered(list, [on(PODS, 'redis-1', { name: 'redis', members: 2 })], [], [...pod(0), { ...pod(0)[0]!, name: 'redis-1' }])).toEqual([]);
    // Of a Pod that is up, a finding says nothing of why its workload fails.
    expect(uncovered(list, [on(PODS, 'redis-0')], [], pod(1))).toHaveLength(1);
  });
});
