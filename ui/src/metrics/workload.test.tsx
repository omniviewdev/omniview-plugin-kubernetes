import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { HostRecord, SignalQuery, SignalQueryOptions, SignalResult, SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { useWorkloadSections } from '../kinds/detail/useWorkloadSections';

// The page of a workload: what its Pods use between them, with how many of them answered, and how its rollout stands.

const host = vi.hoisted(() => ({
  pods: [] as unknown[],
  sets: [] as unknown[],
  phase: 'ready' as string,
  asked: [] as unknown[],
  current: new Map<string, unknown>(),
  history: new Map<string, unknown>(),
}));

vi.mock('../kinds/detail/useWorkloadObjects', () => ({
  useWorkloadObjects: () => ({ phase: host.phase, pods: host.pods, sets: host.sets }),
}));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useSignalQuery: (options: SignalQueryOptions): SignalQuery => {
    host.asked.push(options);
    const held = options.window === undefined ? host.current : host.history;
    return {
      phase: 'ready',
      error: undefined,
      stale: false,
      off: false,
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
    host.asked.length = 0;
    host.current.clear();
    host.history.clear();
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

  it('says in one line that there is no metrics server', () => {
    for (const name of ['a', 'b', 'c']) {
      host.current.set(`${name} cpu.usage`, without('unsupported'));
      host.current.set(`${name} memory.working_set`, without('unsupported'));
    }

    expect(section(sections().get(), 'usage')).toMatchObject({ kind: 'kv', rows: [{ cell: { text: 'No metrics server in this cluster.' } }] });
  });

  it('adds the last hour of the Pods point by point, with a gap where a Pod that ran then has none, and the request and limit across it', () => {
    const t = (minutes: number) => NOW - (10 - minutes) * MINUTE;
    host.pods = [pod('a', 'web-new'), pod('b', 'web-new', { created: t(3) })];
    host.history.set('a cpu.usage', series([[t(0), 0.1], [t(1), 0.1], [t(2), 0.1], [t(3), 0.1], [t(4), 0.1], [t(5), null], [t(6), 0.1]]));
    host.history.set('b cpu.usage', series([[t(4), 0.2], [t(5), 0.2], [t(6), 0.2]]));
    host.history.set('a memory.working_set', without('missing'));
    host.history.set('b memory.working_set', without('missing'));

    const found = sections().get();
    const chart = section(found, 'history-cpu');
    expect(chart).toMatchObject({ title: 'CPU, last hour · 2 Pods', thresholds: [{ value: 0.2, label: 'Request 200 mCPU' }, { value: 1, label: 'Limit 1 core' }] });
    expect(chart?.kind === 'chart' && chart.series[0]!.points.map(({ timeMs, value }) => [Math.round((timeMs - t(0)) / MINUTE), value === null ? null : Math.round(value * 1000)])).toEqual([[0, 100], [1, 100], [2, 100], [3, 100], [4, 300], [5, null], [6, 300]]);
  });

  it('asks the source for one where there is none, once for both', () => {
    for (const name of ['a', 'b', 'c']) {
      host.history.set(`${name} cpu.usage`, without('unsupported'));
      host.history.set(`${name} memory.working_set`, without('unsupported'));
    }

    expect(section(sections().get(), 'history')).toMatchObject({ kind: 'chart', title: 'Last hour', needsSource: 'metrics' });
  });

  it('asks the current values as often as the cluster renews them', () => {
    sections().get();
    const current = (host.asked as SignalQueryOptions[]).filter((options) => options.window === undefined && options.subjects.length > 0);
    expect(current.map((options) => options.intervalMs)).toContain(15_000);
  });
});

describe('the rollout on the page of a Deployment', () => {
  beforeEach(() => {
    host.phase = 'ready';
    host.current.clear();
    host.history.clear();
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
