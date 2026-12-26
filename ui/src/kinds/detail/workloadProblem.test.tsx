// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openPodExcerpt } from '../../pod/logs/target';
import { daemonSetDefinition } from '../daemonsets/definition';
import type { KindDetail, KindSections } from '../definition';
import { deploymentDefinition } from '../deployments/definition';
import { jobDefinition } from '../jobs/definition';
import { statefulSetDefinition } from '../statefulsets/definition';
import { useKindSource } from '../useKindRows';

import { hostRecord } from '../testing';

const read = vi.hoisted(() => ({ pods: [] as unknown[], heard: [] as unknown[], lines: {} as Record<string, readonly string[]> }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof import('@omniviewdev/runtime/ui/v2')>()),
  useSignalEvents: ({ enabled }: { enabled: boolean }) => ({ events: enabled ? read.heard : [] }),
}));
vi.mock('../useKindRows', async (importActual) => ({
  ...(await importActual<typeof import('../useKindRows')>()),
  useKindSource: vi.fn(() => ({ collection: { data: read.pods } })),
}));
vi.mock('../../pod/logs/target', async (importActual) => ({
  ...(await importActual<typeof import('../../pod/logs/target')>()),
  openPodExcerpt: vi.fn(({ name }: { name: string }) => {
    let lines = read.lines[name]?.map((text, seq) => ({ seq, text, source: '', origin: 'program' })) ?? [];
    return {
      read: () => {
        const taken = lines;
        lines = [];
        return { lines: taken, held: 0 };
      },
      subscribe: () => () => undefined,
      close: async () => undefined,
    };
  }),
}));

const resolve = (ref: { kind: string; name: string }) => ({ href: `${ref.kind}/${ref.name}` }) as never;

type Workload = { readonly definition: { readonly detail?: KindDetail | undefined }; readonly type: string; readonly spec: object; readonly status: object };
const sections = ({ definition, type, spec, status }: Workload) => {
  const record = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: 'w1' }, spec, status }, undefined, type);
  const result = { current: { sections: [] } as KindSections };
  // The page mounts what the sections give it, which is where they read.
  function Page() {
    result.current = definition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown: record, record, target: undefined, resolve });
    return <>{result.current.layer}</>;
  }

  render(<Page />);
  return result;
};
const problem = (result: { readonly current: KindSections }) => result.current.sections.find((section) => section.id === 'problem') as { rows: ReadonlyArray<Record<string, unknown>>; columns: ReadonlyArray<{ id: string; header: string; cell: (row: unknown) => unknown }> } | undefined;

const unavailable = [
  { type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' },
  { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: 'ReplicaSet "web-7d9" has timed out progressing.' },
];
const deployment = (status: object = { replicas: 2, unavailableReplicas: 2, updatedReplicas: 2, conditions: unavailable }): Workload =>
  ({ definition: deploymentDefinition, type: 'k8s:apps/deployments', spec: { replicas: 2 }, status });

const crashing = { name: 'app', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 2m40s restarting failed container' } }, lastState: { terminated: { exitCode: 1, reason: 'Error' } } };
const running = { name: 'app', ready: true, restartCount: 0, state: { running: { startedAt: '2026-01-01T00:00:00Z' } } };
const pod = (name: string, status: object = { phase: 'Running', containerStatuses: [crashing] }, owner: object = { kind: 'ReplicaSet', name: 'web-7d9', uid: 'rs' }) =>
  hostRecord({ metadata: { name, namespace: 'shop', uid: name, labels: { 'pod-template-hash': '7d9' }, ownerReferences: [{ ...owner, controller: true }] }, spec: { containers: [{ name: 'app' }] }, status }, undefined, 'k8s:/pods');

beforeEach(() => {
  read.pods = [];
  read.heard = [];
  read.lines = {};
  vi.mocked(openPodExcerpt).mockClear();
  vi.mocked(useKindSource).mockClear();
});

describe('a broken workload says why', () => {
  it('names its failing Pods, each a link, with the reason and the last line the container wrote, and not the conditions that only follow from them', () => {
    read.pods = [pod('web-7d9-aaa'), pod('web-7d9-bbb', { phase: 'Pending', containerStatuses: [{ name: 'app', ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "shop/web:missing"' } } }] })];
    read.lines = { 'web-7d9-aaa': ['starting', 'panic: no database url', 'goroutine 1 [running]:', '\t/app/main.go:12 +0x1', 'exit status 2'] };

    const section = problem(sections(deployment()))!;

    expect(section.rows.map(({ word, subject, detail }) => ({ word, subject, detail }))).toEqual([
      { word: 'CrashLoopBackOff', subject: 'web-7d9-aaa', detail: 'panic: no database url' },
      { word: 'ImagePullBackOff', subject: 'web-7d9-bbb', detail: 'Back-off pulling image "shop/web:missing"' },
    ]);
    expect(section.columns[1]).toMatchObject({ header: 'Pod' });
    expect(section.columns[1]!.cell(section.rows[0])).toEqual({ kind: 'ref', text: 'web-7d9-aaa', to: { href: 'Pod/web-7d9-aaa' } });
    // The container waits to start again: its last run's log is the one before.
    expect(vi.mocked(openPodExcerpt).mock.calls.map(([asked]) => [asked.name, asked.container, asked.previous, asked.follow])).toEqual([['web-7d9-aaa', 'app', true, false]]);
    expect(vi.mocked(useKindSource).mock.calls.at(-1)![1]).toMatchObject({ connectionID: expect.any(String), scope: { kind: 'oneOf', namespaces: ['shop'] } });
  });

  it('shows three Pods and counts the others by their reasons', () => {
    read.pods = ['a', 'b', 'c', 'd', 'e'].map((suffix) => pod(`web-7d9-${suffix}`));

    const rows = problem(sections(deployment()))!.rows;

    expect(rows.map(({ subject }) => subject)).toEqual(['web-7d9-a', 'web-7d9-b', 'web-7d9-c', 'Pods']);
    expect(rows[3]).toMatchObject({ word: '2 more', detail: '2 CrashLoopBackOff' });
    expect(openPodExcerpt).toHaveBeenCalledTimes(3);
  });

  it('says of an unschedulable Pod what the scheduler said', () => {
    read.pods = [pod('web-7d9-aaa', { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/3 nodes are available: 3 Insufficient cpu.' }] })];

    expect(problem(sections(deployment()))!.rows).toMatchObject([{ word: 'Not scheduled', subject: 'web-7d9-aaa', detail: '0/3 nodes are available: 3 Insufficient cpu.' }]);
  });

  it('takes no Pod of another workload for its own', () => {
    read.pods = [
      pod('web-api-5f4-aaa', undefined, { kind: 'ReplicaSet', name: 'web-api-5f4' }),
      pod('web-0', undefined, { kind: 'StatefulSet', name: 'web', uid: 'w1' }),
    ];

    expect(problem(sections(deployment()))!.rows.map(({ word }) => word)).toEqual(['MinimumReplicasUnavailable', 'ProgressDeadlineExceeded']);
  });

  it('keeps what a quota refused, which no Pod can say', () => {
    const refused = { type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: 'pods "web-7d9-x" is forbidden: exceeded quota: shop, requested: pods=1' };

    const rows = problem(sections(deployment({ unavailableReplicas: 2, conditions: [unavailable[0], refused] })))!.rows;

    expect(rows).toMatchObject([{ word: 'FailedCreate', subject: 'ReplicaFailure', detail: 'exceeded quota: shop, requested: pods=1', note: refused.message }]);
  });

  it('looks for the Pods of a rollout that is stuck beside old Pods that are ready', () => {
    read.pods = [pod('web-7d9-new')];

    const rows = problem(sections(deployment({ replicas: 3, readyReplicas: 2, updatedReplicas: 1, unavailableReplicas: 1, conditions: [] })))!.rows;

    expect(rows).toMatchObject([{ subject: 'web-7d9-new' }]);
  });

  it('reads no Pod of a workload that is all there', () => {
    read.pods = [pod('web-7d9-aaa')];

    expect(problem(sections(deployment({ replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 })))).toBeUndefined();
    expect(useKindSource).not.toHaveBeenCalled();
  });

  it.each([
    ['StatefulSet', statefulSetDefinition, 'k8s:apps/statefulsets', { replicas: 2 }, { replicas: 2, readyReplicas: 0 }],
    ['DaemonSet', daemonSetDefinition, 'k8s:apps/daemonsets', {}, { desiredNumberScheduled: 2, numberReady: 0, numberUnavailable: 2 }],
    ['Job', jobDefinition, 'k8s:batch/jobs', { completions: 1 }, { failed: 1 }],
  ] as const)('names the failing Pods of a %s, which it owns itself', (kind, definition, type, spec, status) => {
    read.pods = [pod('web-own', undefined, { kind, name: 'web', uid: 'w1' }), pod('web-old', undefined, { kind, name: 'web', uid: 'an earlier one' })];

    expect(problem(sections({ definition, type, spec, status }))!.rows).toMatchObject([{ word: 'CrashLoopBackOff', subject: 'web-own' }]);
  });

  it('says why a StatefulSet has no Pod to show: what the cluster said of creating it', () => {
    read.heard = [{ id: 'e', at: 2, severity: 'warning', reason: 'FailedCreate', message: 'create Pod web-0 in StatefulSet web failed error: pods "web-0" is forbidden: exceeded quota' }];

    const section = problem(sections({ definition: statefulSetDefinition, type: 'k8s:apps/statefulsets', spec: { replicas: 1 }, status: { replicas: 0 } }))!;

    expect(section.rows).toMatchObject([{ word: 'FailedCreate', subject: 'StatefulSet', detail: 'exceeded quota', at: 2 }]);
    expect(section.columns[1]).toMatchObject({ header: 'Object' });
  });

  it('keeps the verdict of a Job whose Pods are gone', () => {
    const rows = problem(sections({ definition: jobDefinition, type: 'k8s:batch/jobs', spec: {}, status: { failed: 1, conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }] } }))!.rows;

    expect(rows).toMatchObject([{ word: 'BackoffLimitExceeded', subject: 'Failed' }]);
  });

  it('calls a Pod that only now came to be not ready a problem once it has lasted', () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:30Z') });
    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ ...running, ready: false }] })];
    const result = sections(deployment({ unavailableReplicas: 1, conditions: [] }));
    expect(problem(result)).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(31_000);
    });

    expect(problem(result)!.rows).toMatchObject([{ word: 'Not ready', subject: 'web-7d9-aaa' }]);
    vi.useRealTimers();
  });
});
