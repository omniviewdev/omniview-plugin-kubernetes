import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import type { SignalResult, TableSignalDemand } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render, screen, within } from '@testing-library/react';
import { Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KindDefinition, KindRow } from '../kinds/definition';
import { detailTarget } from '../kinds/index';
import { listPage } from '../kinds/list';
import { nodeDefinition } from '../kinds/nodes/definition';
import { podDefinition } from '../kinds/pods/definition';
import { hostRecord } from '../kinds/testing';
import * as kindRows from '../kinds/useKindRows';

// The CPU and Memory columns of the Pods and Nodes lists, drawn by the lists' own page hook and cells from what the host's signals answer.

const host = vi.hoisted(() => ({ demand: undefined as unknown, asked: [] as unknown[] }));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useConnections: () => ({ connections: { data: [{ id: 'kind-a', name: 'kind-a', labels: {}, data: { context: 'kind-a' } }], isPending: false } }),
  useConnectionMetadata: () => ({ supported: false, transportAvailable: false, isLoading: false, error: undefined, snapshot: undefined, refresh: () => undefined }),
  useTableSignalDemand: (options: unknown) => {
    host.asked.push(options);
    return host.demand;
  },
}));
vi.mock('../kinds/useKindRows', async (importActual) => ({ ...(await importActual<typeof kindRows>()), useKindRows: vi.fn() }));

const register = vi.fn((_body: object) => () => undefined);

const sample = (value: number): SignalResult => ({ status: 'ok', message: undefined, truncated: false, series: [{ labels: [], unit: undefined, display: undefined, times: [1], values: [value] }] });
const refused = (status: SignalResult['status']): SignalResult => ({ status, message: undefined, series: [], truncated: false });

/** What the host answered of the rows, by the row's name. */
function answer(results: Readonly<Record<string, Readonly<Record<string, SignalResult>>>>, over: Partial<TableSignalDemand> = {}): void {
  host.demand = {
    metrics: new Map(Object.entries(results).map(([name, signals]) => [name, new Map(Object.entries(signals))])),
    register,
    tokenFor: (body: object) => (body as KindRow).name,
    isLoading: false,
    isLoadingFor: () => false,
    isFetching: false,
    error: undefined,
    refresh: async () => undefined,
    off: false,
    lastOf: () => undefined,
    ...over,
  } satisfies TableSignalDemand;
}

const pod = (name: string, containers: ReadonlyArray<{ readonly requests?: object; readonly limits?: object }>) =>
  podDefinition.model.row(
    hostRecord({
      metadata: { name, namespace: 'shop' },
      spec: { containers: containers.map((resources, at) => ({ name: `c${at}`, resources })) },
      status: { phase: 'Running' },
    }),
  );

const node = (name: string) => nodeDefinition.model.row(hostRecord({ metadata: { name }, status: { capacity: { cpu: '8', memory: '16Gi' }, allocatable: { cpu: '4', memory: '8Gi' } } }, undefined, 'k8s:/nodes'));

/** The list's page hook, with the CPU and Memory cells of the rows that are on screen. */
function show<TRow extends KindRow>(kind: KindDefinition<TRow>, rows: readonly TRow[], mounted: readonly TRow[] = rows) {
  vi.mocked(kindRows.useKindRows).mockReturnValue({
    filtering: { contextKey: 'k', access: 'readable', received: 'snapshot', enumeration: 'exhausted' },
    state: { kind: 'loaded' },
    failure: undefined,
    rows,
    complete: true,
    refreshing: false,
    connect: async () => undefined,
    refresh: async () => undefined,
  } as never);
  const page = listPage(kind, detailTarget);
  const context: ContextV1 = { plugin: 'kubernetes', route: { page: kind.page, connection: 'kind-a', params: {} } };
  const columns = page.definition.columns.filter(({ id }) => id === 'cpu' || id === 'memory');
  function Table() {
    page.usePage(context);
    return (
      <>
        {mounted.map((row) => (
          <div key={row.key} data-testid={row.name}>
            {columns.map((column) => (
              <Fragment key={column.id}>{column.cell(row)}</Fragment>
            ))}
          </div>
        ))}
      </>
    );
  }

  render(<Table />);
  return { page, columns };
}

const said = (name: string) =>
  within(screen.getByTestId(name))
    .getAllByRole('img')
    .map((cell) => cell.getAttribute('aria-label'));

beforeEach(() => {
  host.asked.length = 0;
  register.mockClear();
  answer({});
});
afterEach(cleanup);

describe('the CPU and Memory columns', () => {
  it('a Pod with a limit shows its CPU as a share of it', () => {
    const web = pod('web', [
      { requests: { cpu: '50m' }, limits: { cpu: '200m', memory: '128Mi' } },
      { requests: { cpu: '50m' }, limits: { cpu: '300m', memory: '128Mi' } },
    ]);
    answer({ web: { 'cpu.usage': sample(0.12), 'memory.working_set': sample(64 * 1024 ** 2) } });
    show(podDefinition, [web]);

    expect(said('web')).toEqual(['CPU, 120 mCPU: 24% of limit (500 mCPU); Request 100 mCPU; Limit 500 mCPU', 'Memory, 64 MiB: 25% of limit (256 MiB); Limit 256 MiB']);
    // The number stands above its bar.
    expect(screen.getByTestId('web')).toHaveTextContent('120 mCPU64 MiB');
  });

  it('a Pod is measured against its request where a container has no limit, and alone where one has neither', () => {
    const requested = pod('requested', [{ requests: { cpu: '100m' }, limits: { cpu: '200m' } }, { requests: { cpu: '100m' } }]);
    const bare = pod('bare', [{ requests: { cpu: '100m' } }, {}]);
    const measured = { 'cpu.usage': sample(0.12), 'memory.working_set': sample(64 * 1024 ** 2) };
    answer({ requested: measured, bare: measured });
    show(podDefinition, [requested, bare]);

    expect(said('requested')[0]).toContain('CPU, 120 mCPU: 60% of request (200 mCPU)');
    expect(screen.getByTestId('bare')).toHaveTextContent('120 mCPU64 MiB');
    expect(said('bare')).toEqual(['CPU, 120 mCPU', 'Memory, 64 MiB']);
  });

  it('a usage over its limit fills the bar, keeps the marks and draws an end past it', () => {
    answer({ web: { 'cpu.usage': sample(0.9), 'memory.working_set': sample(64 * 1024 ** 2) } });
    show(podDefinition, [pod('web', [{ requests: { cpu: '50m' }, limits: { cpu: '150m' } }])]);
    const [cpu] = within(screen.getByTestId('web')).getAllByRole('img');

    expect(cpu).toHaveAttribute('data-ov-cap', 'error');
    expect(cpu).toHaveAccessibleName('CPU, 900 mCPU: 600% of limit (150 mCPU), over; Request 50 mCPU; Limit 150 mCPU');
  });

  it('a Node is measured against what it can allocate', () => {
    answer({ worker: { 'cpu.usage': sample(3.8), 'memory.working_set': sample(2 * 1024 ** 3) } });
    show(nodeDefinition, [node('worker')]);

    expect(said('worker')).toEqual([expect.stringContaining('95% of allocatable (4 cores)'), expect.stringContaining('25% of allocatable (8 GiB)')]);
  });

  it('a bar against the request has no colour, however far above it the usage is; against a limit or an allocatable amount it has', () => {
    const requested = pod('requested', [{ requests: { cpu: '150m', memory: '32Mi' } }]);
    const limited = pod('limited', [{ limits: { cpu: '150m', memory: '64Mi' } }]);
    const measured = { 'cpu.usage': sample(0.15), 'memory.working_set': sample(48 * 1024 ** 2) };
    answer({ requested: measured, limited: measured });
    show(podDefinition, [requested, limited]);
    const tones = (name: string) => [...screen.getByTestId(name).querySelectorAll('[data-ov-part="part"]')].map((part) => part.getAttribute('data-ov-tone'));

    expect(tones('requested')).toEqual([null, null]);
    expect(tones('limited')).toEqual(['error', 'warning']);
  });

  it('a row with no sample shows a dash and its reason, not 0', () => {
    answer({ web: { 'cpu.usage': refused('missing'), 'memory.working_set': refused('missing') } });
    show(podDefinition, [pod('web', [{ limits: { cpu: '1' } }])]);

    const reason = 'No value: No sample (not running, or older than 2 minutes).';
    expect(said('web')).toEqual([reason, reason]);
    expect(screen.getByTestId('web')).not.toHaveTextContent('0');
  });

  it('unsupported says there is no metrics server', () => {
    answer({ web: { 'cpu.usage': refused('unsupported'), 'memory.working_set': refused('unsupported') } });
    show(podDefinition, [pod('web', [{}])]);

    expect(said('web')).toEqual(['No value: No metrics server in this cluster.', 'No value: No metrics server in this cluster.']);
  });

  it('denied says the cluster refused', () => {
    answer({ worker: { 'cpu.usage': refused('denied'), 'memory.working_set': refused('failed') } });
    show(nodeDefinition, [node('worker')]);

    expect(said('worker')).toEqual(['No value: The cluster refused this metrics read.', 'No value: Could not be read.']);
  });

  it('says it is reading while there is no answer yet', () => {
    answer({}, { isLoadingFor: () => true });
    show(podDefinition, [pod('web', [{}])]);

    expect(said('web')).toEqual(['CPU, reading', 'Memory, reading']);
  });

  /** The last value the window holds of the CPU of `web`, and none of its memory. */
  const lastCpu = (old: boolean): TableSignalDemand['lastOf'] => (body, signal) =>
    (body as KindRow).name === 'web' && signal === 'cpu.usage' ? { result: sample(0.12), readAt: Date.now() - 120_000, old } : undefined;

  it('says live metrics are off where nothing was read, and shows what was with when it was read', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 25, 13, 31, 0) });
    answer({}, { off: true, lastOf: lastCpu(true) });
    show(podDefinition, [pod('web', [{ limits: { cpu: '500m' } }])]);

    expect(said('web')).toEqual(['CPU, 120 mCPU, read at 13:29: 24% of limit (500 mCPU); Limit 500 mCPU', 'No value: Live metrics are off.']);
    vi.useRealTimers();
  });

  it('shows the last value while a read has no answer yet', () => {
    answer({}, { isLoadingFor: () => true, lastOf: lastCpu(false) });
    show(podDefinition, [pod('web', [{}])]);

    expect(said('web')).toEqual(['CPU, 120 mCPU', 'Memory, reading']);
  });

  it('the demand names the two signals, no window, and only mounted rows', () => {
    const rows = [pod('web', [{}]), pod('off-screen', [{}])];
    show(podDefinition, rows, rows.slice(0, 1));

    expect(host.asked.at(-1)).toMatchObject({ ownerConnectionID: 'kind-a', resourceKey: 'k8s:/pods', signalIDs: ['cpu.usage', 'memory.working_set'], intervalMs: 15_000, enabled: true });
    expect(host.asked.at(-1)).not.toHaveProperty('window');
    expect(new Set(register.mock.calls.map(([body]) => (body as KindRow).name))).toEqual(new Set(['web']));
  });

  it('are shown by default, between what a list says of a row and its age, and do not sort', () => {
    const lists = [podDefinition, nodeDefinition].map((kind) => listPage(kind as KindDefinition<KindRow>, detailTarget).definition.columns);
    for (const columns of lists) {
      const measured = columns.filter(({ id }) => id === 'cpu' || id === 'memory');
      expect(measured.map(({ header, defaultHidden }) => [header, defaultHidden])).toEqual([['CPU', undefined], ['Memory', undefined]]);
      for (const column of measured) {
        expect(column).not.toHaveProperty('sortKey');
        expect(column).not.toHaveProperty('sortKind');
      }
    }
  });
});
