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

const read = vi.hoisted(() => ({ none: [] as unknown[], pods: [] as unknown[], heard: [] as unknown[], lines: {} as Record<string, readonly string[]>, denied: { pods: false, logs: false }, unread: false, broken: [] as boolean[] }));
// The page's own listing of a workload's Pods (usage, rollout) is not what is under test here.
vi.mock('./useWorkloadObjects', () => ({ useWorkloadObjects: () => ({ phase: 'reading', pods: [], sets: [] }) }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof import('@omniviewdev/runtime/ui/v2')>()),
  useSignalEvents: ({ enabled }: { enabled: boolean }) => ({ events: enabled ? read.heard : [], phase: enabled ? 'ready' : 'idle' }),
}));
vi.mock('../useKindRows', async (importActual) => ({
  ...(await importActual<typeof import('../useKindRows')>()),
  useKindSource: vi.fn(() => ({ target: { error: null }, collection: { data: read.denied.pods || read.unread ? read.none : read.pods, state: { phase: read.denied.pods ? 'denied' : read.unread ? 'loading' : 'ready' } } })),
}));
vi.mock('../../pod/logs/target', async (importActual) => ({
  ...(await importActual<typeof import('../../pod/logs/target')>()),
  openPodExcerpt: vi.fn(({ name, previous }: { name: string; previous: boolean }) => {
    const unreadable = read.broken.includes(previous);
    let lines = unreadable ? [] : read.lines[name]?.map((text, seq) => ({ seq, text, source: '', origin: 'program' })) ?? [];
    return {
      read: () => {
        const taken = lines;
        lines = [];
        return { lines: taken, held: 0 };
      },
      subscribe: () => () => undefined,
      getSnapshot: () => (read.denied.logs || unreadable ? { state: 'failed', cause: { failureClass: read.denied.logs ? 'FORBIDDEN' : 'INTERNAL' }, sources: [] } : { state: 'ended', sources: [] }),
      close: async () => undefined,
    };
  }),
}));

const resolve = (ref: { kind: string; name: string }) => ({ href: `${ref.kind}/${ref.name}` }) as never;

type Workload = { readonly definition: { readonly detail?: KindDetail | undefined }; readonly type: string; readonly spec: object; readonly status: object; readonly metadata?: object };
const sections = ({ definition, type, spec, status, metadata }: Workload) => {
  const record = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: 'w1', ...metadata }, spec, status }, undefined, type);
  const result = { current: { sections: [] } as KindSections, show: (_: Workload) => undefined as void };
  // The page mounts what the sections give it, which is where they read.
  function Page({ shown }: { readonly shown: typeof record }) {
    result.current = definition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown, record: shown, target: undefined, resolve });
    return <>{result.current.layer}</>;
  }

  const page = render(<Page shown={record} />);
  // The object as it is after a change of its status.
  result.show = (next) => {
    page.rerender(<Page shown={hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: 'w1', ...next.metadata }, spec: next.spec, status: next.status }, record.key, next.type)} />);
  };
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
const pod = (name: string, status: object = { phase: 'Running', containerStatuses: [crashing] }, owner: { kind: string; name: string; uid?: string } = { kind: 'ReplicaSet', name: 'web-7d9', uid: 'rs' }) => {
  const metadata = { name, namespace: 'shop', uid: name, creationTimestamp: '2026-01-01T00:00:00Z', labels: { 'pod-template-hash': owner.name.split('-').at(-1) }, ownerReferences: [{ ...owner, controller: true }] };
  return hostRecord({ metadata, spec: { containers: [{ name: 'app' }] }, status }, undefined, 'k8s:/pods');
};

beforeEach(() => {
  read.pods = [];
  read.heard = [];
  read.lines = {};
  read.denied = { pods: false, logs: false };
  read.unread = false;
  read.broken = [];
  vi.mocked(openPodExcerpt).mockClear();
  vi.mocked(useKindSource).mockClear();
});

describe('a broken workload says why', () => {
  it('names its failing Pods, each a link, with the reason and the last line the container wrote, and not the conditions that only follow from them', () => {
    read.pods = [pod('web-7d9-aaa'), pod('web-7d9-bbb', { phase: 'Pending', containerStatuses: [{ name: 'app', ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "shop/web:missing"' } } }] })];
    read.lines = { 'web-7d9-aaa': ['starting', 'panic: no database url', 'goroutine 1 [running]:', '\t/app/main.go:12 +0x1', 'exit status 2'] };

    const section = problem(sections(deployment()))!;

    expect(section.rows.map(({ word, subject, detail }) => ({ word, subject, detail }))).toEqual([
      { word: 'CrashLoopBackOff', subject: 'web-7d9-aaa', detail: 'Exit 1 \u00b7 5 restarts \u00b7 panic: no database url' },
      { word: 'ImagePullBackOff', subject: 'web-7d9-bbb', detail: 'Back-off pulling image "shop/web:missing"' },
    ]);
    expect(section.columns[1]).toMatchObject({ header: 'Pod' });
    expect(section.columns[1]!.cell(section.rows[0])).toEqual({ kind: 'ref', text: 'web-7d9-aaa', to: { href: 'Pod/web-7d9-aaa' } });
    // The container waits to start again: the log under its name is still that of its last run.
    expect(vi.mocked(openPodExcerpt).mock.calls.map(([asked]) => [asked.name, asked.container, asked.previous, asked.follow])).toEqual([['web-7d9-aaa', 'app', false, false]]);
    expect(vi.mocked(useKindSource).mock.calls.at(-1)![1]).toMatchObject({ connectionID: expect.any(String), scope: { kind: 'oneOf', namespaces: ['shop'] } });
  });

  // A log before the current one is not served by every cluster, and is gone once the node has collected it.
  it.each([
    ['the run before, where the log under the name cannot be read', [false], [false, true], 'panic: no database url'],
    ['that the line could not be read, where neither log can', [false, true], [false, true], 'The last log line could not be read.'],
  ])('says of a container that waits %s', (_, broken, asked, line) => {
    read.pods = [pod('web-7d9-aaa')];
    read.lines = { 'web-7d9-aaa': ['panic: no database url'] };
    read.broken = broken;

    expect(problem(sections(deployment()))!.rows[0]!.detail).toBe(`Exit 1 \u00b7 5 restarts \u00b7 ${line}`);
    expect(vi.mocked(openPodExcerpt).mock.calls.map(([call]) => call.previous)).toEqual(asked);
  });

  it('reads the run before once the container runs again, and nothing else: its new run says nothing of the crash', () => {
    // Running again seconds after a crash.
    vi.useFakeTimers({ now: new Date('2026-01-01T00:05:00Z') });
    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ ...crashing, state: { running: { startedAt: '2026-01-01T00:04:55Z' } }, lastState: { terminated: { exitCode: 1, finishedAt: '2026-01-01T00:04:50Z' } } }] })];
    read.broken = [true];

    expect(problem(sections(deployment()))!.rows[0]!.detail).toBe('Exit 1 \u00b7 5 restarts \u00b7 The last log line could not be read.');
    expect(vi.mocked(openPodExcerpt).mock.calls.map(([call]) => call.previous)).toEqual([true]);
    vi.useRealTimers();
  });

  it('holds the places of its Pod rows from the status while the Pods are read, so that nothing moves when they are', () => {
    read.pods = [pod('web-7d9-aaa'), pod('web-7d9-bbb')];
    read.unread = true;
    const page = sections(deployment());

    expect(problem(page)!.rows.map(({ word, subject }) => [word, subject])).toEqual([['Reading', ''], ['Reading', '']]);
    expect(problem(page)!.columns[1]).toMatchObject({ header: 'Pod' });

    read.unread = false;
    act(() => {
      page.show(deployment());
    });

    expect(problem(page)!.rows.map(({ subject }) => subject)).toEqual(['web-7d9-aaa', 'web-7d9-bbb']);
  });

  // A Deployment being made is unavailable as it should be: a table that shows and goes is worse than rows that come a moment late.
  const progressing = { replicas: 2, unavailableReplicas: 2, updatedReplicas: 2, conditions: [unavailable[0], { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' }] };
  const revision = (number: number) => ({ metadata: { annotations: { 'deployment.kubernetes.io/revision': String(number) } } });

  it('holds no place while the first progress deadline runs: the rows come when a failing Pod is known', () => {
    read.pods = [pod('web-7d9-aaa')];
    read.unread = true;
    const made = { ...deployment(progressing), ...revision(1) };
    const page = sections(made);

    expect(problem(page)).toBeUndefined();

    read.unread = false;
    act(() => {
      page.show(made);
    });

    expect(problem(page)!.rows.map(({ subject }) => subject)).toEqual(['web-7d9-aaa']);
  });

  it('holds them for one that crashes since a later rollout, though it still says that it progresses', () => {
    read.unread = true;

    const page = sections({ ...deployment(progressing), ...revision(2) });

    expect(problem(page)?.rows.map(({ word }) => word)).toEqual(['Reading', 'Reading']);
  });

  it.each([
    ['none for an object made less than a minute ago', '2026-01-01T00:04:30Z', undefined],
    ['them for one made before that', '2026-01-01T00:03:00Z', ['Reading', 'Reading']],
  ])('holds %s', (_, creationTimestamp, rows) => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:05:00Z') });
    read.unread = true;

    const page = sections({ ...deployment({ replicas: 2, unavailableReplicas: 2, updatedReplicas: 2, conditions: [] }), metadata: { creationTimestamp } });

    expect(problem(page)?.rows.map(({ word }) => word)).toEqual(rows);
    vi.useRealTimers();
  });

  // A container that runs a few seconds has counted its restart before it crashes: the run and its crash say the same count.
  it('reads the run that has just crashed, and does not read that run again when the next one starts', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:05:00Z') });
    const of = (restartCount: number, state: object, finishedAt: string) => [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ ...crashing, restartCount, state, lastState: { terminated: { exitCode: 1, finishedAt } } }] })];
    const waiting = crashing.state;
    const up = { running: { startedAt: '2026-01-01T00:04:55Z' } };
    read.pods = of(5, up, '2026-01-01T00:04:50Z');
    read.lines = { 'web-7d9-aaa': ['the run before'] };
    const page = sections(deployment());
    const becomes = (pods: unknown[], line: string) => {
      read.pods = pods;
      read.lines = { 'web-7d9-aaa': [line] };
      act(() => {
        page.show(deployment());
      });
    };

    becomes(of(5, waiting, '2026-01-01T00:05:00Z'), 'the run that has just crashed');

    expect(problem(page)!.rows[0]!.detail).toBe('Exit 1 \u00b7 5 restarts \u00b7 the run that has just crashed');

    becomes(of(6, up, '2026-01-01T00:05:00Z'), 'a previous log, which not every cluster serves');

    expect(vi.mocked(openPodExcerpt).mock.calls.map(([call]) => call.previous)).toEqual([true, false]);
    vi.useRealTimers();
  });

  it('holds no place while a rollout is under way: its Pods are only being replaced', () => {
    read.unread = true;

    expect(problem(sections(deployment({ replicas: 3, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1, conditions: [] })))).toBeUndefined();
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
    // The check that finds the same is not listed beside its row.
    expect(problem(sections(deployment()))).toMatchObject({ covers: ['kubernetes/deployment.rollout-stuck'] });
  });

  it('keeps what a quota refused, which no Pod can say', () => {
    const refused = { type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: 'pods "web-7d9-x" is forbidden: exceeded quota: shop, requested: pods=1' };

    const rows = problem(sections(deployment({ unavailableReplicas: 2, conditions: [unavailable[0], refused] })))!.rows;

    expect(rows).toMatchObject([{ word: 'FailedCreate', subject: 'ReplicaFailure', detail: 'exceeded quota: shop, requested: pods=1', note: refused.message }]);
    expect(problem(sections(deployment({ unavailableReplicas: 2, conditions: [unavailable[0], refused] })))).toMatchObject({ covers: ['kubernetes/deployment.cannot-create-pods'] });
  });

  it('holds one place while the Pods are read where a quota has let none be made, the row the refusal then takes', () => {
    const refused = { type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: 'pods "web-7d9-x" is forbidden: exceeded quota: shop, requested: pods=1' };
    read.unread = true;

    expect(problem(sections(deployment({ unavailableReplicas: 2, conditions: [unavailable[0], refused] })))!.rows).toHaveLength(1);
    read.unread = false;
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

  it('says why a Pod that is never made has nothing to run: the volume it waits for', () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:05:00Z') });
    read.pods = [pod('web-7d9-aaa', { phase: 'Pending', containerStatuses: [{ name: 'app', ready: false, state: { waiting: { reason: 'ContainerCreating' } } }] })];
    read.heard = [{ id: 'm', at: 2, severity: 'warning', reason: 'FailedMount', message: 'MountVolume.SetUp failed for volume "conf" : secret "web-conf" not found' }];

    const rows = problem(sections(deployment({ replicas: 2, unavailableReplicas: 1, conditions: [unavailable[0]] })))!.rows;

    expect(rows).toMatchObject([{ word: 'ContainerCreating', subject: 'web-7d9-aaa', detail: 'MountVolume.SetUp failed for volume "conf" : secret "web-conf" not found' }]);
    vi.useRealTimers();
  });

  it('names the Pods of the current ReplicaSet first, and those that are over last', () => {
    const evicted = (name: string) => pod(name, { phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' });
    const old = pod('web-old-zzz', undefined, { kind: 'ReplicaSet', name: 'web-6c6' });
    read.pods = [evicted('web-7d9-a'), evicted('web-7d9-b'), evicted('web-7d9-c'), old, pod('web-7d9-new')];
    // The stuck rollout names its ReplicaSet.
    const progressing = { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: 'ReplicaSet "web-7d9" has timed out progressing.' };

    const rows = problem(sections(deployment({ replicas: 2, unavailableReplicas: 2, conditions: [unavailable[0], progressing] })))!.rows;

    expect(rows.map(({ subject }) => subject).slice(0, 2)).toEqual(['web-7d9-new', 'web-old-zzz']);
  });

  it('keeps the last cause while a container runs for a few seconds between its crashes', () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:05:00Z') });
    const stopped = { terminated: { exitCode: 1, finishedAt: '2026-01-01T00:04:50Z' } };
    const down = { ...crashing, restartCount: 1, lastState: stopped };
    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [down] })];
    read.lines = { 'web-7d9-aaa': ['panic: no database url'] };
    const page = sections(deployment({ replicas: 1, unavailableReplicas: 1, conditions: [unavailable[0]] }));
    expect(problem(page)!.rows).toMatchObject([{ word: 'CrashLoopBackOff', detail: 'Exit 1 \u00b7 1 restart \u00b7 panic: no database url', at: Date.parse('2026-01-01T00:04:50Z') }]);
    expect(problem(page)!.rows[0]).not.toHaveProperty('meta', expect.anything());

    // It runs: the Deployment says for a moment that all is well.
    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ ...running, restartCount: 2, state: { running: { startedAt: '2026-01-01T00:05:00Z' } }, lastState: stopped }] })];
    act(() => {
      page.show(deployment({ replicas: 2, readyReplicas: 2, updatedReplicas: 2, conditions: [] }));
    });

    expect(problem(page)!.rows).toMatchObject([{ word: 'CrashLoopBackOff', subject: 'web-7d9-aaa', detail: 'Exit 1 \u00b7 1 restart \u00b7 panic: no database url', at: Date.parse('2026-01-01T00:04:50Z') }]);

    // It stays up: the trouble is over.
    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    expect(problem(page)).toBeUndefined();
    vi.useRealTimers();
  });

  it.each([
    ['StatefulSet', statefulSetDefinition, 'k8s:apps/statefulsets'],
    ['Deployment', deploymentDefinition, 'k8s:apps/deployments'],
  ] as const)('says that the Pods of a %s may not be listed, and still what the cluster said of making them', (kind, definition, type) => {
    read.denied.pods = true;
    read.heard = [{ id: 'e', at: 2, severity: 'warning', reason: 'FailedCreate', message: 'create Pod web-0 failed error: pods "web-0" is forbidden: exceeded quota' }];

    const rows = problem(sections({ definition, type, spec: { replicas: 1 }, status: { replicas: 0 } }))!.rows;

    expect(rows.map(({ word, subject, detail }) => [word, subject, detail])).toEqual([
      ['Forbidden', 'Pods', 'You may not list Pods in this namespace.'],
      ['FailedCreate', kind, 'exceeded quota'],
    ]);
  });

  it('says that a log may not be read, and draws no empty line for it', () => {
    read.denied.logs = true;
    read.pods = [pod('web-7d9-aaa')];

    expect(problem(sections(deployment()))!.rows).toMatchObject([{ word: 'CrashLoopBackOff', detail: 'Exit 1 \u00b7 5 restarts \u00b7 You may not read the logs of this Pod.' }]);
  });

  it('shows no trouble of a Job that runs well after tries that failed', () => {
    read.pods = [pod('web-a', { phase: 'Failed', containerStatuses: [{ name: 'app', ready: false, state: { terminated: { exitCode: 1, reason: 'Error' } } }] }, { kind: 'Job', name: 'web', uid: 'w1' })];

    expect(problem(sections({ definition: jobDefinition, type: 'k8s:batch/jobs', spec: {}, status: { active: 1, ready: 1, failed: 2 } }))).toBeUndefined();
    expect(useKindSource).not.toHaveBeenCalled();
  });

  it('says what the kubelet said of a probe that fails, and for a container a probe killed that and not its last line', () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:05:00Z') });
    const startedAt = '2026-01-01T00:00:00Z';
    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 0, state: { running: { startedAt } } }] })];
    read.heard = [{ id: 'u', at: 3, severity: 'warning', reason: 'Unhealthy', message: 'Readiness probe failed: HTTP probe failed with statuscode: 503' }];
    expect(problem(sections(deployment({ unavailableReplicas: 1, conditions: [] })))!.rows).toMatchObject([{ word: 'Not ready', detail: 'Readiness probe failed: HTTP probe failed with statuscode: 503' }]);

    read.pods = [pod('web-7d9-bbb', { phase: 'Running', containerStatuses: [{ ...crashing, lastState: { terminated: { exitCode: 137, reason: 'Error' } } }] })];
    read.heard = [{ id: 'l', at: 3, severity: 'warning', reason: 'Unhealthy', message: 'Liveness probe failed: Get "http://10.0.0.1/healthz": context deadline exceeded' }];
    read.lines = { 'web-7d9-bbb': ['GET /shop 200'] };
    expect(problem(sections(deployment()))!.rows).toMatchObject([{ word: 'CrashLoopBackOff', detail: 'Exit 137 \u00b7 5 restarts \u00b7 Liveness probe failed: Get "http://10.0.0.1/healthz": context deadline exceeded' }]);
    vi.useRealTimers();
  });

  it('reads again only the log of the container that stopped again', () => {
    const at = (restartCount: number) => ({ phase: 'Running', containerStatuses: [{ ...crashing, restartCount }] });
    read.pods = [pod('web-7d9-a', at(5)), pod('web-7d9-b', at(5))];
    const page = sections(deployment());
    expect(openPodExcerpt).toHaveBeenCalledTimes(2);

    read.pods = [read.pods[0], pod('web-7d9-b', at(6))];
    act(() => {
      page.show(deployment());
    });

    expect(vi.mocked(openPodExcerpt).mock.calls.map(([asked]) => asked.name)).toEqual(['web-7d9-a', 'web-7d9-b', 'web-7d9-b']);
  });

  it.each([
    ['was not scheduled, as before a node was added', { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: 'no node' }] }],
    ['crashed once', { phase: 'Running', containerStatuses: [{ ...crashing, restartCount: 1, lastState: { terminated: { exitCode: 1, finishedAt: '2026-01-01T00:04:50Z' } } }] }],
  ])('calls a workload that is well by its own status broken no longer, at once: its Pod %s', (_, before) => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:05:00Z') });
    read.pods = [pod('web-7d9-aaa', before)];
    const page = sections(deployment({ replicas: 1, unavailableReplicas: 1, conditions: [unavailable[0]] }));
    expect(problem(page)!.rows).toHaveLength(1);

    read.pods = [pod('web-7d9-aaa', { phase: 'Running', containerStatuses: [{ ...running, restartCount: 1 }] })];
    act(() => {
      page.show(deployment({ replicas: 2, readyReplicas: 2, updatedReplicas: 2, conditions: [] }));
    });

    expect(problem(page)).toBeUndefined();
    vi.useRealTimers();
  });

  it('says why an evicted Pod was evicted, not how its container ended', () => {
    read.pods = [pod('web-7d9-aaa', { phase: 'Failed', reason: 'Evicted', message: 'Usage of EmptyDir volume "d" exceeds the limit "1Mi".', containerStatuses: [{ name: 'app', ready: false, state: { terminated: { exitCode: 137, reason: 'Error' } } }] })];

    expect(problem(sections(deployment()))!.rows).toMatchObject([{ word: 'Evicted', subject: 'web-7d9-aaa', detail: 'Usage of EmptyDir volume "d" exceeds the limit "1Mi".' }]);
  });
});
