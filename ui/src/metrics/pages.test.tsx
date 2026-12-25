import type { ContextV1, DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { SignalQuery, SignalQueryOptions, SignalResult } from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeDefinition } from '../kinds/nodes/definition';
import { hostRecord } from '../kinds/testing';
import { podDetail } from '../pod/data/object';
import * as read from '../pod/data/usePod';
import { usePodPage } from '../pod/usePodPage';

// The CPU and memory of the Pod's page and of a Node's, as the pages' own hooks draw them from what the host's signals answer.

const host = vi.hoisted(() => ({
  asked: [] as unknown[],
  current: {} as Record<string, unknown>,
  history: {} as Record<string, unknown>,
  phase: 'ready' as string,
}));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { useFakeBinding } = await import('../history/fakeBinding');
  return {
    ...actual,
    useBinding: useFakeBinding,
    useConnections: () => ({ connections: { data: [{ id: 'kind-test', name: 'kind-test', labels: {}, data: { context: 'kind-test' } }], isPending: false } }),
    useConnectionMetadata: () => ({ supported: false, transportAvailable: false, isLoading: false, error: undefined, snapshot: undefined, refresh: () => undefined }),
    useSignalQuery: (options: SignalQueryOptions): SignalQuery => {
      host.asked.push(options);
      const results = options.window === undefined ? host.current : host.history;
      return {
        phase: host.phase as SignalQuery['phase'],
        error: undefined,
        stale: false,
        resultOf: (_subject, signal) => results[signal] as SignalResult | undefined,
        refresh: () => undefined,
      };
    },
  };
});
vi.mock('../pod/data/usePod', () => ({ usePod: vi.fn() }));

const SECOND = 1_000_000;
const series = (values: ReadonlyArray<number | null>): SignalResult => ({
  status: 'ok',
  message: undefined,
  truncated: false,
  series: [{ labels: [], unit: undefined, display: undefined, times: values.map((_, at) => at * 60 * SECOND), values }],
});
const refused = (status: SignalResult['status']): SignalResult => ({ status, message: undefined, series: [], truncated: false });
const both = (result: SignalResult) => ({ 'cpu.usage': result, 'memory.working_set': result });

const RECORD = hostRecord({
  metadata: { name: 'web', namespace: 'shop' },
  spec: {
    nodeName: 'worker',
    containers: [{ name: 'app', image: 'nginx', resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' } } }],
  },
  status: { phase: 'Running' },
});

function podSections(): readonly DetailSection[] {
  vi.mocked(read.usePod).mockReturnValue({
    state: { kind: 'loaded' },
    failure: undefined,
    pod: podDetail(RECORD),
    record: RECORD,
    currentRecord: RECORD,
    deleted: false,
    live: true,
    refreshing: false,
    connect: async () => undefined,
    retry: async () => undefined,
    refresh: async () => undefined,
  } as never);
  const context: ContextV1 = { plugin: 'kubernetes', route: { page: 'pod', connection: 'kind-test', params: { namespace: 'shop', name: 'web' } } };
  const { result } = renderHook(() => usePodPage(context));
  const overview = result.current.source.view?.tabs.overview;
  return overview?.kind === 'overview' ? overview.sections : [];
}

const NODE = hostRecord({ metadata: { name: 'worker' }, status: { capacity: { cpu: '8', memory: '16Gi' }, allocatable: { cpu: '4', memory: '8Gi' } } }, undefined, 'k8s:/nodes');

function nodeSections(): readonly DetailSection[] {
  const useSections = nodeDefinition.detail?.useSections;
  if (useSections === undefined) {
    return [];
  }

  return renderHook(() => useSections({ graph: undefined, pluginID: 'kubernetes', shown: NODE, record: NODE, target: undefined })).result.current.sections;
}

const section = (sections: readonly DetailSection[], id: string) => sections.find((candidate) => candidate.id === id);
const charts = (sections: readonly DetailSection[]) => sections.filter((candidate) => candidate.kind === 'chart');

beforeEach(() => {
  host.asked.length = 0;
  host.phase = 'ready';
  host.current = { 'cpu.usage': series([0.12]), 'memory.working_set': series([96 * 1024 ** 2]) };
  host.history = both(series([0.1, 0.2]));
});
afterEach(cleanup);

describe('CPU and memory on the Pod page', () => {
  it('says what is used now against what bounds it', () => {
    expect(section(podSections(), 'usage')).toMatchObject({
      kind: 'stats',
      items: [
        { label: 'CPU', value: '120 mCPU', note: '24% of limit (500 mCPU)' },
        { label: 'Memory', value: '96 MiB', note: '75% of limit (128 MiB)', tone: 'warning' },
      ],
    });
  });

  it('a Pod with a shared data source draws both lines', () => {
    expect(charts(podSections())).toMatchObject([
      { title: 'CPU, last hour', series: [{ points: [{ timeMs: 0, value: 0.1 }, { timeMs: 60_000, value: 0.2 }] }], thresholds: [{ value: 0.1, label: 'Request 100 mCPU' }, { value: 0.5, label: 'Limit 500 mCPU' }] },
      { title: 'Memory, last hour', thresholds: [{ value: 64 * 1024 ** 2, label: 'Request 64 MiB' }, { value: 128 * 1024 ** 2, label: 'Limit 128 MiB' }] },
    ]);
  });

  it('without one a chart of the hour says that it needs a source, once for both', () => {
    host.history = both(refused('unsupported'));
    const sections = podSections();

    expect(charts(sections)).toEqual([expect.objectContaining({ id: 'history', title: 'Last hour', needsSource: 'metrics' })]);
    // The chart as it would be drawn, with no reading: the host draws its way in at that height.
    expect(charts(sections)[0]).toMatchObject({ series: [{ id: 'cpu', points: [] }], thresholds: [{ value: 0.1, label: 'Request 100 mCPU' }, { value: 0.5, label: 'Limit 500 mCPU' }] });
    expect(section(sections, 'usage')).toMatchObject({ items: [{ value: '120 mCPU' }, { value: '96 MiB' }] });
  });

  it('leaves to the source what it has none of, or cannot answer, and says of the rest in words', () => {
    host.history = { 'cpu.usage': series([1, 2]), 'memory.working_set': refused('unsupported') };
    expect(charts(podSections())).toEqual([expect.objectContaining({ id: 'history-cpu' }), expect.objectContaining({ id: 'history-memory', title: 'Memory, last hour', needsSource: 'metrics' })]);
    cleanup();

    // A source that refused or did not answer is the host's to say: its state, and the way to it.
    host.history = { 'cpu.usage': refused('denied'), 'memory.working_set': refused('failed') };
    expect(charts(podSections())).toEqual([expect.objectContaining({ id: 'history', needsSource: 'metrics' })]);
    cleanup();

    host.history = { 'cpu.usage': series([null, null]), 'memory.working_set': refused('ambiguous') };
    expect(charts(podSections())).toEqual([]);
    expect(section(podSections(), 'history')).toMatchObject({ rows: [{ label: 'CPU', cell: { text: 'No points in the last hour.' } }, { label: 'Memory', cell: { text: 'Could not be read.' } }] });
    cleanup();

  });

  it('keeps the height of one card while it reads, so that a source being shared does not move the page', () => {
    host.history = {};
    host.phase = 'loading';
    const sections = podSections();

    // The host shows its loading placeholder in the plot's place: "No data" would say what is not yet known.
    expect(charts(sections)).toEqual([expect.objectContaining({ id: 'history', title: 'Last hour', loading: true })]);
    expect(charts(sections)[0]).toMatchObject({ series: [{ id: 'cpu', points: [] }] });
    expect(charts(sections)[0]).not.toHaveProperty('needsSource');
    expect(sections.filter(({ id, kind }) => id === 'history' && kind === 'kv')).toEqual([]);
  });

  it('a null point is a gap', () => {
    host.history = both(series([1, null, 3]));

    expect(charts(podSections())).toMatchObject([{ series: [{ points: [{ value: 1 }, { timeMs: 60_000, value: null }, { value: 3 }] }] }, {}]);
  });

  it('says no metrics server, a refusal and still reading apart, with no value of 0', () => {
    host.history = both(refused('unsupported'));
    const notes = () => section(podSections(), 'usage');

    host.current = both(refused('unsupported'));
    expect(notes()).toMatchObject({ items: [{ note: 'No metrics server in this cluster.' }, { note: 'No metrics server in this cluster.' }] });
    cleanup();
    host.current = both(refused('denied'));
    expect(notes()).toMatchObject({ items: [{ note: 'The cluster refused this metrics read.' }, {}] });
    cleanup();
    host.current = {};
    host.phase = 'loading';
    expect(notes()).toMatchObject({ items: [{ note: 'Still reading.' }, { note: 'Still reading.' }] });
    expect(notes()).not.toHaveProperty('items.0.value');
    expect(notes()).not.toHaveProperty('items.1.value');
  });

  it('reads the current values every 15 seconds and an hour of history every minute, of its own Pod', () => {
    podSections();

    const subjects = [{ pluginId: 'kubernetes', route: RECORD.route, reference: RECORD.record.reference }];
    expect(host.asked.slice(-2)).toMatchObject([
      { subjects, signals: ['cpu.usage', 'memory.working_set'], intervalMs: 15_000, enabled: true },
      { subjects, signals: ['cpu.usage', 'memory.working_set'], window: { range: { durationMs: 3_600_000, stepMs: 60_000 } }, intervalMs: 60_000, enabled: true },
    ]);
    expect(host.asked.at(-2)).not.toHaveProperty('window');
  });
});

describe('CPU and memory on a Node page', () => {
  it('says what is used now against what can be allocated', () => {
    host.current = { 'cpu.usage': series([3.8]), 'memory.working_set': series([2 * 1024 ** 3]) };

    expect(nodeSections()).toMatchObject([{ id: 'usage', items: [{ value: '3.8 cores', note: '95% of allocatable (4 cores)', tone: 'error' }, { value: '2 GiB', note: '25% of allocatable (8 GiB)' }] }]);
  });

  it('a Node page asks for no range', () => {
    nodeSections();

    expect(host.asked.length).toBeGreaterThan(0);
    for (const asked of host.asked) {
      expect(asked).not.toHaveProperty('window');
      expect(asked).toMatchObject({ intervalMs: 15_000, subjects: [{ pluginId: 'kubernetes', reference: NODE.record.reference }] });
    }
  });
});
