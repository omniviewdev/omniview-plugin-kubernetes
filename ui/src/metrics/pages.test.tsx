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

import { forgetWhatConnectionsSaid, usePodHistory } from './usage';

// The CPU and memory of the Pod's page and of a Node's, as the pages' own hooks draw them from what the host's signals answer.

const host = vi.hoisted(() => ({
  asked: [] as unknown[],
  current: {} as Record<string, unknown>,
  history: {} as Record<string, unknown>,
  last: {} as Record<string, unknown>,
  off: false,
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
        off: host.off,
        lastOf: (_subject, signal) => host.last[signal] as ReturnType<SignalQuery['lastOf']>,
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
  return overviewSections();
}

const BARE = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { containers: [{ name: 'app', image: 'nginx' }] }, status: { phase: 'Running' } });

function overviewSections(panel?: ContextV1['panel']): readonly DetailSection[] {
  const context: ContextV1 = { plugin: 'kubernetes', ...(panel === undefined ? {} : { panel }), route: { page: 'pod', connection: 'kind-test', params: { namespace: 'shop', name: 'web' } } };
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
  host.last = {};
  host.off = false;
  forgetWhatConnectionsSaid();
  host.current = { 'cpu.usage': series([0.12]), 'memory.working_set': series([96 * 1024 ** 2]) };
  host.history = both(series([0.1, 0.2]));
});
afterEach(cleanup);

describe('CPU and memory on the Pod page', () => {
  /** The items of the usage section, each with its amounts in the words the meter says. */
  const usage = (sections: readonly DetailSection[] = podSections()) => {
    const found = section(sections, 'usage');
    return found?.kind === 'meters'
      ? found.items.map(({ label, value, references, format, note, pending, age }) => ({ label, value: value === undefined ? undefined : format(value), against: references?.map(({ name, value }) => `${name} ${format(value)}`), note, pending, age }))
      : undefined;
  };

  it('says what is used now against what bounds it', () => {
    expect(usage()).toEqual([
      { label: 'CPU', value: '120 mCPU', against: ['Request 100 mCPU', 'Limit 500 mCPU'] },
      { label: 'Memory', value: '96 MiB', against: ['Request 64 MiB', 'Limit 128 MiB'] },
    ]);
  });

  it('says that a Pod has neither, in place of a share', () => {
    host.current = { 'cpu.usage': series([0.001]), 'memory.working_set': series([2 * 1024 ** 2]) };
    vi.mocked(read.usePod).mockReturnValue({ state: { kind: 'loaded' }, failure: undefined, pod: podDetail(BARE), record: BARE, currentRecord: BARE, deleted: false, live: true, refreshing: false, connect: async () => undefined, retry: async () => undefined, refresh: async () => undefined } as never);

    expect(usage(overviewSections())).toMatchObject([{ value: '1 mCPU', note: 'No request or limit.' }, { value: '2 MiB', note: 'No request or limit.' }]);
  });

  /** The notes of the usage of a Pod of these containers. */
  const notes = (containers: ReadonlyArray<object> | undefined) => {
    const of = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: containers === undefined ? {} : { containers }, status: { phase: 'Running' } });
    vi.mocked(read.usePod).mockReturnValue({ state: { kind: 'loaded' }, failure: undefined, pod: podDetail(of), record: of, currentRecord: of, deleted: false, live: true, refreshing: false, connect: async () => undefined, retry: async () => undefined, refresh: async () => undefined } as never);
    return usage(overviewSections())?.map(({ note }) => note);
  };

  it('does not say a Pod has no request or limit when one of its containers has', () => {
    const limited = { name: 'app', image: 'nginx', resources: { limits: { cpu: '1' } } };
    expect(notes([limited, { name: 'proxy', image: 'envoy' }])).toEqual(['Not every container has a request or limit.', 'No request or limit.']);
  });

  it('keeps the history charts the page has shown when live metrics are switched off, so that nothing under them moves', () => {
    const page = renderHook(() => usePodHistory('kubernetes', RECORD));
    const drawn = () => page.result.current.map((given) => ({ id: given.id, kind: given.kind, title: given.title, points: given.kind === 'chart' ? given.series[0]?.points.length : undefined }));
    const before = drawn();
    expect(before.map(({ kind }) => kind)).toEqual(['chart', 'chart']);

    host.off = true;
    host.phase = 'idle';
    host.history = {};
    page.rerender();

    expect(drawn()).toEqual(before.map((chart) => ({ ...chart, title: `${chart.title} · live metrics off` })));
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
    expect(section(sections, 'usage')).toMatchObject({ items: [{ value: 0.12 }, { value: 96 * 1024 ** 2 }] });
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

    // Nothing at all of the Pod: a source that labels clusters needs this one's name.
    host.history = both(refused('missing'));
    cleanup();
    expect(section(podSections(), 'history')).toMatchObject({ rows: [{ label: 'History', cell: { text: 'No points. Where the source labels clusters, name this one in Data sources.' } }] });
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

  it('holds two charts while it reads on a connection that has drawn both, and keeps two where a Pod has nothing of one', () => {
    podSections();
    cleanup();
    host.history = {};
    host.phase = 'loading';
    expect(charts(podSections())).toMatchObject([{ id: 'history-cpu', title: 'CPU, last hour', loading: true }, { id: 'history-memory', title: 'Memory, last hour', loading: true }]);
    cleanup();

    host.phase = 'ready';
    host.history = { 'cpu.usage': series([0.1]), 'memory.working_set': refused('missing') };
    const sections = podSections();
    expect(charts(sections)).toMatchObject([{ id: 'history-cpu' }, { id: 'history-memory', title: 'Memory, last hour · No points in the last hour' }]);
    expect(section(sections, 'history')).toBeUndefined();
    cleanup();

    // The source is gone: one card again, from the next page on.
    host.history = both(refused('unsupported'));
    podSections();
    cleanup();
    host.history = {};
    host.phase = 'loading';
    expect(charts(podSections())).toMatchObject([{ id: 'history', loading: true }]);
  });

  it('a null point is a gap', () => {
    host.history = both(series([1, null, 3]));

    expect(charts(podSections())).toMatchObject([{ series: [{ points: [{ value: 1 }, { timeMs: 60_000, value: null }, { value: 3 }] }] }, {}]);
  });

  it('says no metrics server, a refusal and still reading apart, with no value of 0', () => {
    host.history = both(refused('unsupported'));

    host.current = { 'cpu.usage': refused('unsupported'), 'memory.working_set': series([1024]) };
    expect(usage()).toMatchObject([{ note: 'No metrics server in this cluster.' }, { value: '1 KiB' }]);
    cleanup();
    host.current = both(refused('denied'));
    expect(usage()).toMatchObject([{ note: 'The cluster refused this metrics read.' }, { note: 'The cluster refused this metrics read.' }]);
    cleanup();
    host.current = {};
    host.phase = 'loading';
    expect(usage()).toMatchObject([{ pending: true, value: undefined }, { pending: true, value: undefined }]);
  });

  it('says live metrics are off, of the value and of the history, where the person switched them off', () => {
    host.current = {};
    host.history = {};
    host.phase = 'idle';
    host.off = true;

    expect(usage()).toMatchObject([{ note: 'Live metrics are off.', value: undefined }, { note: 'Live metrics are off.', value: undefined }]);
    cleanup();
    expect(section(podSections(), 'history')).toMatchObject({ rows: [{ label: 'History', cell: { text: 'Live metrics are off.' } }] });
  });

  it('shows what this window last read of the Pod while there is no answer, and when it was read once it is old', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 25, 13, 31, 0) });
    host.current = {};
    host.phase = 'loading';
    const readAt = new Date(2026, 11, 25, 13, 29, 5).getTime();
    host.last = { 'cpu.usage': { result: series([0.25]), readAt, old: true }, 'memory.working_set': { result: series([32 * 1024 ** 2]), readAt: Date.now(), old: false } };

    // A time, not an age: nothing draws it again, and it stays true.
    expect(usage()).toMatchObject([{ value: '250 mCPU', age: 'at 13:29', pending: undefined }, { value: '32 MiB', age: undefined, pending: undefined }]);
    cleanup();
    host.last = { 'cpu.usage': { result: series([0.25]), readAt: new Date(2026, 11, 24, 23, 58, 0).getTime(), old: true } };
    expect(usage()).toMatchObject([{ value: '250 mCPU', age: 'at 2026-12-24 23:58' }, { pending: true }]);
    vi.useRealTimers();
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

describe('the page of a Pod that does not run', () => {
  const crashing = () => {
    const of = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { containers: [{ name: 'app', image: 'nginx' }] }, status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, reason: 'Error', message: 'FATAL: no database' } } }] } });
    vi.mocked(read.usePod).mockReturnValue({ state: { kind: 'loaded' }, failure: undefined, pod: podDetail(of), record: of, currentRecord: of, deleted: false, live: true, refreshing: false, connect: async () => undefined, retry: async () => undefined, refresh: async () => undefined } as never);
    return overviewSections({ logs: { open } } as unknown as ContextV1['panel']);
  };
  const open = vi.fn();

  it('says what is wrong first, with the way to its log, and draws no usage', () => {
    const sections = [...crashing()].sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50));
    const problem = sections[0];
    if (problem?.kind === 'table') {
      problem.action?.onSelect();
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(sections[0]).toMatchObject({ id: 'problem', title: 'Problem', action: { label: 'Logs' }, rows: [{ word: 'CrashLoopBackOff', subject: 'app', detail: 'FATAL: no database' }] });
    expect(section(sections, 'usage')).toBeUndefined();
  });

  it('says under the meters that there is no metrics server, at once on the next page of that connection', () => {
    host.current = both(refused('unsupported'));
    const none = 'No metrics server in this cluster.';
    const card = { id: 'usage', kind: 'meters', items: [{ label: 'CPU', note: none }, { label: 'Memory', note: none }] };
    expect(section(podSections(), 'usage')).toMatchObject(card);
    cleanup();

    host.current = {};
    host.phase = 'loading';
    expect(section(podSections(), 'usage')).toMatchObject(card);
    cleanup();

    host.current = { 'cpu.usage': series([0.1]), 'memory.working_set': series([1024]) };
    host.phase = 'ready';
    expect(section(podSections(), 'usage')).toMatchObject({ kind: 'meters', items: [{ value: 0.1 }, { value: 1024 }] });
  });

  it('keeps the history under the containers, so that nothing above them moves when it comes', () => {
    const sections = podSections();
    const containers = sections.find((given) => given.id === 'containers')!;
    for (const chart of charts(sections)) {
      expect(chart.priority).toBeGreaterThan(containers.priority!);
    }
    expect(charts(sections).length).toBeGreaterThan(0);
  });
});

describe('CPU and memory on a Node page', () => {
  it('draws no usage of a Node that is not ready', () => {
    const useSections = nodeDefinition.detail!.useSections!;
    const down = hostRecord({ metadata: { name: 'worker' }, status: { conditions: [{ type: 'Ready', status: 'Unknown' }], allocatable: { cpu: '4', memory: '8Gi' } } }, undefined, 'k8s:/nodes');
    const { result } = renderHook(() => useSections({ graph: undefined, pluginID: 'kubernetes', shown: down, record: down, target: undefined }));

    expect(result.current.sections).toEqual([]);
  });

  it('says that what a Node can allocate is not reported, and nothing of requests', () => {
    const useSections = nodeDefinition.detail!.useSections!;
    const bare = hostRecord({ metadata: { name: 'worker' }, status: {} }, undefined, 'k8s:/nodes');
    const { result } = renderHook(() => useSections({ graph: undefined, pluginID: 'kubernetes', shown: bare, record: bare, target: undefined }));

    expect(result.current.sections).toMatchObject([{ items: [{ note: 'Allocatable amount not reported.' }, { note: 'Allocatable amount not reported.' }] }]);
  });

  it('says what is used now against what can be allocated', () => {
    host.current = { 'cpu.usage': series([3.8]), 'memory.working_set': series([2 * 1024 ** 3]) };

    expect(nodeSections()).toMatchObject([{ id: 'usage', kind: 'meters', items: [{ value: 3.8, references: [{ role: 'ceiling', name: 'Allocatable', value: 4 }] }, { value: 2 * 1024 ** 3, references: [{ name: 'Allocatable', value: 8 * 1024 ** 3 }] }] }]);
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
