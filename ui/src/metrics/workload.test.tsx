import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord, SignalQuery, SignalQueryOptions, SignalResult, SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { useWorkloadSections } from '../kinds/detail/useWorkloadSections';
import { forgetWhatConnectionsSaid } from './usage';

// The page of a workload: what its Pods use between them, with how many of them answered, and how its rollout stands.

const host = vi.hoisted(() => ({
  pods: [] as unknown[],
  sets: [] as unknown[],
  untold: undefined as string | undefined,
  waiting: false,
  phase: 'ready' as string,
  asked: [] as unknown[],
  off: false,
  current: new Map<string, unknown>(),
  history: new Map<string, unknown>(),
}));

vi.mock('../kinds/detail/useWorkloadObjects', () => ({
  useWorkloadObjects: () => ({ phase: host.phase, untold: host.untold, pods: host.pods, sets: host.sets }),
}));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useSignalQuery: (options: SignalQueryOptions): SignalQuery => {
    host.asked.push(options);
    const held = options.window === undefined ? host.current : host.history;
    return {
      phase: host.waiting ? 'loading' : 'ready',
      error: undefined,
      stale: false,
      off: host.off,
      refresh: () => undefined,
      lastOf: () => undefined,
      resultOf: (subject: SignalSubjectRequest, signal: string) => held.get(`${(subject.reference as { address: { id: string } }).address.id} ${signal}`) as SignalResult | undefined,

    };
  },
}));

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-26T12:00:00Z');
const MIB = 1024 ** 2;
const at = (ms: number) => new Date(ms).toISOString();

const series = (points: ReadonlyArray<readonly [number, number | null]>): SignalResult => ({
  status: 'ok', message: undefined, truncated: false,
  series: [{ labels: [], unit: undefined, display: undefined, times: points.map(([ms]) => ms * 1000), values: points.map(([, value]) => value) }],
});
const without = (status: SignalResult['status']): SignalResult => ({ status, message: undefined, series: [], truncated: false });

const uid = (name: string) => `uid-${name}`;
const owned = (kind: string, name: string) => [{ apiVersion: 'apps/v1', kind, name, uid: uid(name), controller: true }];

const resources = { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } };

function pod(name: string, set: string, { ready = true, created = NOW - 60 * MINUTE, phase = 'Running' } = {}): HostRecord {
  return hostRecord({
    metadata: { name, namespace: 'shop', uid: uid(name), creationTimestamp: at(created), ownerReferences: owned('ReplicaSet', set) },
    spec: { nodeName: 'worker', containers: [{ name: 'app', image: 'nginx', resources }] },
    status: { phase, conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
  }, undefined, 'k8s:/pods');
}

function set(name: string, revision: number, replicas: number): HostRecord {
  return hostRecord({
    metadata: { name, namespace: 'shop', uid: uid(name), creationTimestamp: at(NOW - 60 * MINUTE), annotations: { 'deployment.kubernetes.io/revision': String(revision) }, ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', uid: uid('web'), controller: true }] },
    spec: { replicas },
    status: { replicas, readyReplicas: replicas },
  }, undefined, 'k8s:apps/replicasets');
}

const DEPLOYMENT = hostRecord({
  metadata: { name: 'web', namespace: 'shop', uid: uid('web'), generation: 4, annotations: { 'deployment.kubernetes.io/revision': '4' } },
  spec: { replicas: 3 },
  status: { replicas: 3, updatedReplicas: 2 },
}, undefined, 'k8s:apps/deployments');

function sections(): { readonly get: () => readonly DetailSection[] } {
  const { result } = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: DEPLOYMENT, record: DEPLOYMENT, target: undefined }));
  return { get: () => result.current.sections };
}

const section = (found: readonly DetailSection[], id: string) => found.find((each) => each.id === id);

const usage = (found: readonly DetailSection[]) => {
  const meters = section(found, 'usage');
  return meters?.kind === 'meters'
    ? { title: meters.title, items: meters.items.map(({ label, value, references, format, note, pending }) => ({ label, value: value === undefined ? undefined : format(value), against: references?.map((of) => `${of.name} ${format(of.value)}`), note, pending })) }
    : meters;
};

const answers = (name: string, cpu: number, memory: number) => {
  host.current.set(`${name} cpu.usage`, series([[NOW, cpu]]));
  host.current.set(`${name} memory.working_set`, series([[NOW, memory]]));
};

describe('CPU and memory on the page of a workload', () => {
  beforeEach(() => {
    host.phase = 'ready';
    host.untold = undefined;
    host.waiting = false;
    host.off = false;
    host.asked.length = 0;
    host.current.clear();
    host.history.clear();
    forgetWhatConnectionsSaid();
    host.sets = [set('web-new', 4, 2), set('web-old', 3, 1), set('web-older', 2, 0), set('web-oldest', 1, 0)];
    host.pods = [pod('a', 'web-new'), pod('b', 'web-new'), pod('c', 'web-old'), pod('other', 'elsewhere'), pod('done', 'web-new', { phase: 'Succeeded' })];
  });
  afterEach(cleanup);

  it('sums what the running Pods of the workload use against what they ask for together, and says how many', () => {
    answers('a', 0.1, 40 * MIB);
    answers('b', 0.2, 50 * MIB);
    answers('c', 0.05, 30 * MIB);
    answers('other', 9, 999 * MIB);

    expect(usage(sections().get())).toEqual({
      title: 'Usage now · 3 Pods',
      items: [
        { label: 'CPU', value: '350 mCPU', against: ['Request 300 mCPU', 'Limit 1.5 cores'], note: undefined, pending: undefined },
        { label: 'Memory', value: '120 MiB', against: ['Request 192 MiB', 'Limit 384 MiB'], note: undefined, pending: undefined },
      ],
    });
  });

  it('says how many answered where not every Pod did, and reads the sum of those against what those ask for', () => {
    answers('a', 0.1, 40 * MIB);
    answers('b', 0.2, 50 * MIB);
    host.current.set('c cpu.usage', without('missing'));
    host.current.set('c memory.working_set', without('missing'));

    expect(usage(sections().get())).toMatchObject({ title: 'Usage now · 2 of 3 Pods', items: [{ value: '300 mCPU', against: ['Request 200 mCPU', 'Limit 1 core'] }, { value: '90 MiB' }] });
  });

  it('keeps its place while the Pods are read and while they are asked, and shows no number then', () => {
    host.phase = 'reading';
    host.pods = [];
    expect(usage(sections().get())).toMatchObject({ title: 'Usage now', items: [{ label: 'CPU', pending: true }, { label: 'Memory', pending: true }] });
  });

  // The card is there before anything has answered: what it says at last stands where the numbers would, and moves nothing below it.
  it('says in the same card that there is no metrics server, so that nothing moves', () => {
    for (const name of ['a', 'b', 'c']) {
      host.current.set(`${name} cpu.usage`, without('unsupported'));
      host.current.set(`${name} memory.working_set`, without('unsupported'));
    }

    expect(usage(sections().get())).toMatchObject({ title: 'Usage now', items: [{ label: 'CPU', note: 'No metrics server in this cluster.' }, { label: 'Memory', note: 'No metrics server in this cluster.' }] });
  });

  it('keeps the card where none of the Pods that are wanted runs, and has none where none is wanted, not even while reading', () => {
    host.pods = [];
    expect(usage(sections().get())).toMatchObject({ title: 'Usage now', items: [{ label: 'CPU', note: 'No Pod is running.' }, { label: 'Memory', note: 'No Pod is running.' }] });

    host.phase = 'reading';
    const stopped = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: uid('web') }, spec: { replicas: 0 }, status: {} }, undefined, 'k8s:apps/deployments');
    const { result } = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: stopped, record: stopped, target: undefined }));
    expect(section(result.current.sections, 'usage')).toBeUndefined();
  });

  // The table of ReplicaSets arrives with the lists: its place is held from the first status, or everything below it moves.
  it.each([
    ['one row of a Deployment at rest', { replicas: 3, updatedReplicas: 3, readyReplicas: 3 }, [['web-new', 3], ['web-old', 0]] as const, 1],
    ['two while a rollout is under way', { replicas: 3, updatedReplicas: 2 }, [['web-new', 2], ['web-old', 1]] as const, 2],
    ['two where every wanted Pod is new and cannot start beside the old one', { replicas: 2, updatedReplicas: 1, readyReplicas: 1 }, [['web-new', 1], ['web-old', 1]] as const, 2, 1],
  ])('holds the place of the ReplicaSets while they are read: %s', (_, status, sets, rows, desired = 3) => {
    const workload = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: uid('web'), annotations: { 'deployment.kubernetes.io/revision': '4' } }, spec: { replicas: desired }, status }, undefined, 'k8s:apps/deployments');
    const table = () => {
      const { result } = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: workload, record: workload, target: undefined }));
      return section(result.current.sections, 'replicasets') as { readonly rows: readonly unknown[] } | undefined;
    };
    host.phase = 'reading';
    expect(table()?.rows).toHaveLength(rows);

    host.phase = 'ready';
    host.sets = sets.map(([name, replicas], at) => set(name, 4 - at, replicas));
    expect(table()?.rows).toHaveLength(rows);
  });

  const t = (minutes: number) => NOW - (10 - minutes) * MINUTE;
  const minutes = (found: readonly DetailSection[], id: string) => {
    const chart = section(found, id);
    return chart?.kind === 'chart' ? chart.series[0]!.points.map(({ timeMs, value }) => [Math.round((timeMs - t(0)) / MINUTE), value === null ? null : Math.round(value * 1000)]) : undefined;
  };
  const hour = (of: string, signal: string, result: SignalResult) => host.history.set(`${of} ${signal}`, result);
  const WHOLE = ['cpu.deployment_usage', 'memory.deployment_working_set'] as const;

  it('draws the hour the source summed for the workload itself, the Pods that are gone among them, and asks no Pod', () => {
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-50), 0.8], [t(-20), 0.8], [t(10), 0.8]]));
    }

    const found = sections().get();
    expect(minutes(found, 'history-cpu')).toEqual([[-50, 800], [-20, 800], [10, 800]]);
    expect(section(found, 'history-cpu')).toMatchObject({ title: 'CPU, last hour', thresholds: [{ label: 'Request 300 mCPU' }, { label: 'Limit 1.5 cores' }] });
    const ranged = (host.asked as SignalQueryOptions[]).filter((options) => options.window !== undefined && options.subjects.length > 0);
    expect(ranged.every((options) => options.subjects.length === 1)).toBe(true);
  });

  it('reads with the lines of its template before the Pods are known, and holds two charts once the connection has drawn both', () => {
    const workload = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: uid('web') }, spec: { replicas: 3, template: { spec: { containers: [{ name: 'app', resources }] } } } }, undefined, 'k8s:apps/deployments');
    const hourOfIt = () => renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: workload, record: workload, target: undefined })).result.current.sections.filter(({ kind }) => kind === 'chart');
    const reading = () => {
      cleanup();
      host.phase = 'reading';
      host.waiting = true;
      host.history.clear();
      return hourOfIt();
    };

    expect(reading()).toMatchObject([{ id: 'history', loading: true, thresholds: [{ label: 'Request 300 mCPU' }, { label: 'Limit 1.5 cores' }] }]);
    cleanup();
    host.phase = 'ready';
    host.waiting = false;
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-20), 0.8], [t(10), 0.8]]));
    }
    hourOfIt();

    expect(reading()).toMatchObject([{ id: 'history-cpu', title: 'CPU, last hour', loading: true }, { id: 'history-memory', title: 'Memory, last hour', loading: true }]);

    // Scaled to none and nothing summed: still two, saying so.
    cleanup();
    host.phase = 'ready';
    host.waiting = false;
    host.history.clear();
    host.pods = [];
    expect(hourOfIt()).toMatchObject([{ id: 'history-cpu', title: 'CPU, last hour · No points in the last hour' }, { id: 'history-memory', title: 'Memory, last hour · No points in the last hour' }]);
  });

  it('keeps the lines of its template, for the Pods it wants, on the hour of a workload that has no Pod', () => {
    const workload = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: uid('web') }, spec: { replicas: 3, template: { spec: { containers: [{ name: 'app', resources }] } } } }, undefined, 'k8s:apps/deployments');
    const lines = () => renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: workload, record: workload, target: undefined })).result.current.sections
      .flatMap((each) => (each.kind === 'chart' ? [each.thresholds?.map(({ label }) => label)] : []));
    // None can be made (a quota), and then none are read yet: the card is as high either way, summed by the source or not.
    host.pods = [];
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-20), 0.8], [t(10), 0.8]]));
    }
    expect(lines()).toEqual([['Request 300 mCPU', 'Limit 1.5 cores'], ['Request 192 MiB', 'Limit 384 MiB']]);
    // The Rollout card stays when there is no Pod to count: a card that goes moves everything under it.
    cleanup();
    const rollout = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: workload, record: workload, target: undefined })).result.current.sections.find(({ id }) => id === 'rollout');
    expect(rollout).toMatchObject({ parts: [{ label: 'Pods', value: 0 }] });

    cleanup();
    host.phase = 'reading';
    host.waiting = true;
    host.history.clear();
    expect(lines()).toEqual([['Request 300 mCPU', 'Limit 1.5 cores'], ['Request 192 MiB', 'Limit 384 MiB']]);
  });

  it('draws no line across the hour of a workload that is scaled to none: the hour it had was not of one Pod', () => {
    const workload = hostRecord({ metadata: { name: 'web', namespace: 'shop', uid: uid('web') }, spec: { replicas: 0, template: { spec: { containers: [{ name: 'app', resources }] } } } }, undefined, 'k8s:apps/deployments');
    host.pods = [];
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-20), 0.8], [t(10), 0.8]]));
    }
    const charts = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: workload, record: workload, target: undefined })).result.current.sections.filter((each) => each.kind === 'chart');

    expect(charts.map((each) => [each.id, each.thresholds])).toEqual([['history-cpu', []], ['history-memory', []]]);
  });

  it('says from when it knows, where the source knows less than the hour', () => {
    for (const signal of WHOLE) {
      hour('web', signal, series([[NOW - 20 * MINUTE, 0.1], [NOW, 0.1]]));
    }

    expect(section(sections().get(), 'history-cpu')?.title).toMatch(/^CPU, last hour · from \d\d:\d\d$/);
  });

  it('falls back to the Pods there are now where the source knows no owners, says so, and draws nothing before the oldest of them', () => {
    for (const signal of WHOLE) {
      hour('web', signal, series([]));
    }
    host.pods = [pod('a', 'web-new', { created: t(3) }), pod('b', 'web-new', { created: t(6) })];
    hour('a', 'cpu.usage', series([[t(0), 0.7], [t(2), 0.7], [t(4), 0.1], [t(5), null], [t(7), 0.1], [t(9), 0.1]]));
    hour('b', 'cpu.usage', series([[t(7), 0.2], [t(9), 0.2]]));
    hour('a', 'memory.working_set', without('missing'));
    hour('b', 'memory.working_set', without('missing'));

    const found = sections().get();
    expect(section(found, 'history-cpu')?.title).toBe('CPU, last hour · Pods of now');
    expect(minutes(found, 'history-cpu')).toEqual([[4, 100], [5, null], [7, 300], [9, 300]]);
  });

  it('says that more than 80 Pods need kube-state-metrics, and asks none of them for the hour', () => {
    for (const signal of WHOLE) {
      hour('web', signal, series([]));
    }
    host.pods = Array.from({ length: 81 }, (_, index) => pod(`p${index}`, 'web-new'));

    expect(section(sections().get(), 'history')).toMatchObject({ kind: 'kv', rows: [{ cell: { text: 'Needs kube-state-metrics, or this cluster’s name in Data sources.' } }] });
    expect((host.asked as SignalQueryOptions[]).filter((options) => options.window !== undefined).every((options) => options.subjects.length <= 1)).toBe(true);
  });

  const MORE = /mixed clusters/;
  const titled = (found: readonly DetailSection[]) => found.filter((each) => each.kind === 'chart').map(({ title }) => title);
  /** The count the source gives, at moments this long before and after now. */
  const counted = (...points: ReadonlyArray<readonly [number, number]>) => hour('web', 'pods.deployment_count', series(points.map(([ms, value]) => [NOW + ms, value])));
  const many = (count: number) => Array.from({ length: count }, (_, index) => pod(`p${index}`, 'web-new'));
  const page = () => renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: DEPLOYMENT, record: DEPLOYMENT, target: undefined }));

  it.each([
    ['a scale-down', 10, 2],
    ['a surge that is over', 4, 3],
    ['an autoscaler that takes Pods away', 8, 3],
  ])('says nothing of another cluster after %s: only what was counted 90 s after the change tells', (_, before, after) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-50), 1], [t(10), 1]]));
    }
    counted([-60_000, before], [0, before]);
    host.pods = many(before);
    const { result, rerender } = page();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);

    // The Pods are gone from the cluster now; the source's last moments are older than the change, or barely newer.
    host.pods = many(after);
    rerender();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.setSystemTime(NOW + 80_000);
    counted([0, before], [60_000, before]);
    rerender();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.useRealTimers();
  });

  // A deleted Pod is gone from the list, so the newest start or end the page can see says nothing of when it went: the source's last moments may still count it.
  it('says nothing of another cluster on a page opened after a scale-down, before the source has counted 90 s of it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-50), 1], [t(10), 1]]));
    }
    counted([-60_000, 8], [0, 8]);
    host.pods = many(2);
    const { result, rerender } = page();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.setSystemTime(NOW + 180_000);
    counted([0, 8], [100_000, 2], [160_000, 2]);
    rerender();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.useRealTimers();
  });

  it('tells it where the source keeps counting more, in the place of the charts and at their height', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-50), 1.6], [t(10), 1.6]]));
    }
    counted([-60_000, 8], [0, 8]);
    host.pods = many(4);
    const { result, rerender } = page();
    const found = () => result.current.sections.filter((each) => each.kind === 'chart');

    // Told once the source has counted more for two moments that are 90 s past the opening.
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.setSystemTime(NOW + 180_000);
    counted([100_000, 8], [160_000, 8]);
    rerender();
    expect(found().map(({ id, title }) => [id, title])).toEqual([
      ['history-cpu', 'CPU: maybe mixed clusters'],
      ['history-memory', 'Memory: maybe mixed clusters'],
    ]);
    // The charts stay, empty: nothing under them moves.
    expect(found().map((each) => each.kind === 'chart' && [each.series[0]!.points.length, each.thresholds?.length])).toEqual([[0, 2], [0, 2]]);

    // A change on the page is waited out, and then it is told again.
    host.pods = many(3);
    rerender();
    expect(titled(result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.setSystemTime(NOW + 360_000);
    counted([280_000, 8], [340_000, 8]);
    rerender();
    expect(titled(result.current.sections).every((title) => MORE.test(title))).toBe(true);
    vi.useRealTimers();
  });

  it('waits where the page opens on Pods that have only just been made', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const signal of WHOLE) {
      hour('web', signal, series([[t(-50), 1], [t(10), 1]]));
    }
    counted([-60_000, 8], [0, 8]);
    host.pods = [pod('a', 'web-new', { created: NOW - 30_000 })];
    expect(titled(page().result.current.sections)).toEqual(['CPU, last hour', 'Memory, last hour']);
    vi.useRealTimers();
  });

  it('says where to name the cluster where the source gives nothing at all', () => {
    for (const signal of WHOLE) {
      hour('web', signal, series([]));
    }
    host.pods = [pod('a', 'web-new')];
    hour('a', 'cpu.usage', without('missing'));
    hour('a', 'memory.working_set', without('missing'));

    expect(section(sections().get(), 'history')).toMatchObject({ rows: [{ cell: { text: 'No points. Where the source labels clusters, name this one in Data sources.' } }] });
  });

  it('asks the source for one where there is none, once for both', () => {
    for (const signal of WHOLE) {
      hour('web', signal, without('unsupported'));
    }

    expect(section(sections().get(), 'history')).toMatchObject({ kind: 'chart', title: 'Last hour', needsSource: 'metrics' });
  });

  it('keeps the numbers it drew until those of the new Pods arrive', () => {
    answers('a', 0.1, 40 * MIB);
    answers('b', 0.2, 50 * MIB);
    answers('c', 0.05, 30 * MIB);
    const { result, rerender } = renderHook(() => useWorkloadSections('Deployment', { graph: undefined, pluginID: 'kubernetes', shown: DEPLOYMENT, record: DEPLOYMENT, target: undefined }));
    host.current.clear();
    host.waiting = true;
    host.pods = [...host.pods as HostRecord[], pod('d', 'web-new')];
    rerender();

    expect(usage(result.current.sections)).toMatchObject({ title: 'Usage now · 3 Pods', items: [{ value: '350 mCPU' }, { value: '120 MiB' }] });
  });

  it('marks what it shows as not live while live metrics are off', () => {
    answers('a', 0.1, 40 * MIB);
    host.off = true;
    expect(usage(sections().get())).toMatchObject({ title: 'Usage now · 1 of 3 Pods · live metrics off' });
  });

  it('says which of the two is missing: a request and a limit nowhere, or not everywhere', () => {
    const bare = (name: string, containers: object[]) => hostRecord({ metadata: { name, namespace: 'shop', uid: uid(name), ownerReferences: owned('ReplicaSet', 'web-new') }, spec: { nodeName: 'worker', containers }, status: { phase: 'Running' } }, undefined, 'k8s:/pods');
    host.pods = [bare('a', [{ name: 'app' }])];
    answers('a', 0.1, 40 * MIB);
    expect(usage(sections().get())).toMatchObject({ items: [{ note: 'No request or limit.' }, { note: 'No request or limit.' }] });
    cleanup();
    host.pods = [bare('a', [{ name: 'app', resources }, { name: 'log' }])];
    expect(usage(sections().get())).toMatchObject({ items: [{ note: 'Not every container has a request or limit.' }, { note: 'Not every container has a request or limit.' }] });
  });

  it('says that the ReplicaSets may not be listed, without which no Pod is known to be the Deployment\'s', () => {
    host.phase = 'denied';
    host.untold = 'ReplicaSets';
    host.sets = [];
    expect(section(sections().get(), 'usage')).toMatchObject({ kind: 'kv', rows: [{ cell: { text: 'You may not list the ReplicaSets.' } }] });
  });

  it('asks the current values as often as the cluster renews them', () => {
    sections().get();
    const current = (host.asked as SignalQueryOptions[]).filter((options) => options.window === undefined && options.subjects.length > 0);
    expect(current.map((options) => options.intervalMs)).toContain(15_000);
  });
});

describe('the rollout on the page of a Deployment', () => {
  it('counts no Pod that has failed or ended: it is not one that is not ready', () => {
    host.phase = 'ready';
    host.sets = [set('web-new', 4, 3)];
    host.pods = [pod('a', 'web-new'), pod('b', 'web-new'), pod('c', 'web-new'), pod('evicted', 'web-new', { ready: false, phase: 'Failed' }), pod('done', 'web-new', { ready: false, phase: 'Succeeded' })];

    expect(section(sections().get(), 'rollout')).toMatchObject({ parts: [{ label: 'Ready', value: 3 }], max: 3 });
  });

  it('gives no green tick to a current ReplicaSet whose Pods are not ready', () => {
    host.sets = [{ ...set('web-new', 4, 0) }, set('web-old', 3, 1)];
    host.pods = [];
    const stuck = hostRecord({ metadata: { name: 'web-new', namespace: 'shop', uid: uid('web-new'), annotations: { 'deployment.kubernetes.io/revision': '4' }, ownerReferences: [{ kind: 'Deployment', name: 'web', uid: uid('web'), controller: true }] }, spec: { replicas: 1 }, status: { replicas: 1 } }, undefined, 'k8s:apps/replicasets');
    host.sets = [stuck, set('web-old', 3, 1)];
    const found = section(sections().get(), 'replicasets');

    expect(found?.kind === 'table' && found.columns[2]!.cell(found.rows[0]!)).toEqual({ kind: 'status', label: 'Current', role: 'progress' });
  });

  beforeEach(() => {
    host.phase = 'ready';
    host.current.clear();
    host.history.clear();
    forgetWhatConnectionsSaid();
    host.sets = [set('web-new', 4, 2), set('web-old', 3, 1), set('web-older', 2, 0), set('web-oldest', 1, 0)];
    host.pods = [pod('a', 'web-new'), pod('b', 'web-new', { ready: false }), pod('c', 'web-old')];
  });
  afterEach(cleanup);

  it('draws the new Pods beside the old ones', () => {
    expect(section(sections().get(), 'rollout')).toMatchObject({
      kind: 'bar', title: 'Rollout', placement: 'main', label: 'Revision 4', max: 3,
      parts: [{ label: 'New, ready', value: 1, tone: 'success' }, { label: 'New, not ready', value: 1, tone: 'warning' }, { label: 'Old, ready', value: 1, tone: 'info' }],
    });
    host.pods = [pod('a', 'web-new'), pod('b', 'web-new'), pod('c', 'web-new')];
    cleanup();
    expect(section(sections().get(), 'rollout')).toMatchObject({ parts: [{ label: 'Ready', value: 3, tone: 'success' }] });
  });

  it('lists the revisions with the current one marked, and the ones with no Pods put away until asked for', () => {
    const shown = sections();
    const table = () => {
      const found = section(shown.get(), 'replicasets');
      if (found?.kind !== 'table') {
        return undefined;
      }

      return { count: found.count, action: found.action?.label, rows: found.rows.map((row) => found.columns.map((column) => column.cell(row)).map((cell) => (cell.kind === 'text' || cell.kind === 'ref' ? cell.text : cell.kind === 'status' ? cell.label : cell.kind === 'ratio' ? cell.text : cell.kind)).slice(0, 4)) };
    };

    const drawn = section(shown.get(), 'replicasets');
    expect(drawn?.kind === 'table' && drawn.columns.map((column) => column.cell(drawn.rows[0]!).kind)).toEqual(['text', 'text', 'status', 'text', 'age']);
    expect(table()).toEqual({ count: 4, action: 'Show 2 empty', rows: [['4', 'web-new', 'Current', '2/2'], ['3', 'web-old', 'Old', '1/1']] });
    act(() => {
      const found = section(shown.get(), 'replicasets');
      found?.action?.onSelect();
    });
    expect(table()?.action).toBe('Hide empty');
    expect(table()?.rows.map(([revision, name]) => `${revision} ${name}`)).toEqual(['4 web-new', '3 web-old', '2 web-older', '1 web-oldest']);
  });
});
