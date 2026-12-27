import { describe, expect, it } from 'vitest';

import { uncovered, type Failing } from './failing';
import { finding } from './testing';

// Which failing objects no finding speaks of.

const PODS = 'k8s:/pods', DEPLOYMENTS = 'k8s:apps/deployments', JOBS = 'k8s:batch/jobs';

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
});
