import { LinkProvider, useAge, type LinkHandler } from '@omniviewdev/kit';
import type * as Kit from '@omniviewdev/kit';
import type { CustomPageContextV1, ListFilterPageViewV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type * as Runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Profiler } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeColumns, type FakeColumns } from '../columnLayout.testing';
import type { KindRow } from '../kinds/definition';
import * as read from '../kinds/detail/useKindObject';
import { hostRecord } from '../kinds/testing';
import * as listing from '../kinds/useKindPage';
import { hostOf, viewOf } from '../landing/testing';

import { DISCOVERED_PAGE } from './catalog';
import { discoveredPage } from './page';

const native = vi.hoisted(() => ({
  phase: 'disconnected' as Runtime.ConnectionReadinessPhase,
  catalogError: null as Error | null,
  catalogData: undefined as ReadonlyArray<Runtime.ResourceType> | undefined,
  fetching: false,
  connect: vi.fn(async () => {}),
  refetch: vi.fn(async () => {}),
}));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...await importActual<typeof Runtime>(),
  useConnections: () => ({ connections: { data: [{ id: 'test-connection', name: 'Test' }], isPending: false } }),
  useConnectionReadiness: () => ({ phase: native.phase, connect: native.connect, retry: native.connect }),
  useResourceTypes: () => ({ resourceTypes: {
    data: native.catalogData, error: native.catalogError, isFetching: native.fetching,
    isSuccess: native.catalogData !== undefined && native.catalogError === null, refetch: native.refetch,
  } }),
}));
vi.mock('../kinds/detail/useKindObject', async (importActual) => ({
  ...await importActual<typeof read>(),
  useKindObject: vi.fn(),
}));
vi.mock('../kinds/useKindPage', async (importActual) => ({
  ...await importActual<typeof listing>(),
  useKindPage: vi.fn(),
}));
// jsdom lays nothing out: a table's scroll region is given the size a window would give it, so that the rows the table draws are the rows in view.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get: function get(this: HTMLElement) {
    return this.getAttribute('role') === 'region' ? 600 : 0;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: function get(this: HTMLElement) {
    return this.getAttribute('role') === 'region' ? 1117 : 0;
  },
});

// The age cell is the one the kit draws with its clock: counting its calls counts the age cells that were drawn.
vi.mock('@omniviewdev/kit', async (importActual) => {
  const actual = await importActual<typeof Kit>();
  return { ...actual, useAge: vi.fn(actual.useAge) };
});

beforeEach(() => {
  native.phase = 'disconnected';
  native.catalogError = null;
  native.catalogData = undefined;
  native.fetching = false;
  vi.clearAllMocks();
});

it('starts the connection before the custom type can be discovered and offers retry on a catalog failure', () => {
  const { Body } = discoveredPage;
  const context = {
    plugin: 'kubernetes',
    route: { page: DISCOVERED_PAGE, connection: 'test-connection', params: { type: 'k8s:monitoring.coreos.com/prometheuses' } },
    connections: hostOf(viewOf()).connections,
    setParams: vi.fn(),
  } satisfies CustomPageContextV1;
  const view = render(<Body context={context} />);
  expect(screen.getByRole('status', { name: 'Loading Custom resources' })).toBeInTheDocument();
  expect(native.connect).toHaveBeenCalledOnce();

  native.phase = 'connected';
  native.catalogError = new Error('catalog failed');
  view.rerender(<Body context={context} />);
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load Custom resources");
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(native.refetch).toHaveBeenCalledOnce();
});

describe('the table of a discovered kind: the columns a person chose', () => {
  const PROMETHEUS = 'k8s:monitoring.coreos.com/prometheuses';
  const WIDGET = 'k8s:inventory.example/widgets';
  const ZONE = 'k8s:cluster.example/zones';
  const scopeOf = (type: string) => `type:kubernetes/${type}`;
  /** The kit's `Link` asks its provider for an address: a page of the plugin is `#/kubernetes/<page>`, with its parameters as a query. */
  const links: LinkHandler = { hrefOf: (target) => `#/kubernetes/${target.page}${target.params === undefined ? '' : `?${new URLSearchParams(target.params).toString()}`}`, onOpen: vi.fn() };
  const ALL = ['name', 'namespace', 'status', 'age'];
  const NOW = Date.UTC(2026, 11, 13, 12);
  const ROWS: readonly KindRow[] = [
    { key: 'a', name: 'alpha', namespace: 'monitoring', nameTail: 0, createdAt: NOW - 3 * 3_600_000 },
    { key: 'b', name: 'bravo', namespace: 'tools', nameTail: 0, createdAt: NOW - 2 * 86_400_000 },
  ];
  const type = (kind: string, displayName: string, namespaced: boolean): Runtime.ResourceType => ({
    type: kind,
    displayName,
    identityDimensions: namespaced ? [{ name: 'namespace', allowEmpty: false }] : [],
    queryDimensions: [{ name: 'name', allowEmpty: false }],
    representations: [],
    capabilities: [{ operation: 'enumerate', scope: [] }],
  });
  /** What the data hook of a list answers: the rows, read and whole. */
  const answer = (rows: readonly KindRow[]): ListFilterPageViewV1<KindRow> => ({
    frame: { tab: { title: 'Custom resources', icon: 'blocks' }, path: ['Kubernetes', 'Custom resources'] },
    source: {
      state: { kind: 'ready' },
      rows,
      complete: true,
      refreshing: false,
      refresh: () => Promise.resolve(),
      filtering: { contextKey: 'test', received: 'snapshot', enumeration: 'exhausted', access: 'readable' },
    },
  });

  /** The page of one discovered kind as the window mounts it, in a profiler that counts the commits of the page. */
  function mountList(kind: string, store: FakeColumns | undefined) {
    native.phase = 'connected';
    native.catalogData = [type(PROMETHEUS, 'Prometheus', true), type(WIDGET, 'Widget', true), type(ZONE, 'Zone', false)];
    vi.mocked(listing.useKindPage).mockReturnValue(answer(ROWS));
    const context = {
      plugin: 'kubernetes',
      route: { page: DISCOVERED_PAGE, connection: 'test-connection', params: { type: kind } },
      connections: hostOf(viewOf()).connections,
      setParams: vi.fn(),
      ...(store === undefined ? {} : { columns: store.host }),
    } satisfies CustomPageContextV1;
    const commits = { count: 0 };
    const { Body } = discoveredPage;
    render(
      <LinkProvider handler={links}>
        <Profiler id="discovered" onRender={() => { commits.count += 1; }}>
          <Body context={context} />
        </Profiler>
      </LinkProvider>,
    );
    return commits;
  }

  const headers = () => screen.getAllByRole('columnheader').map((head) => head.textContent);
  const trigger = () => screen.getByRole('button', { name: 'Columns' });
  const panel = () => screen.getByRole('dialog', { name: 'Columns' });
  const box = (name: string) => within(panel()).getByRole('checkbox', { name });
  const listed = () => [...panel().querySelectorAll('li[data-ov-column]')].map((item) => item.getAttribute('data-ov-column'));

  beforeEach(() => {
    vi.mocked(useAge).mockClear();
  });

  it('offers the Columns chooser with the columns the table declares, the name among them as one that cannot be hidden, and none where the host keeps no choices', () => {
    mountList(PROMETHEUS, fakeColumns());
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
    fireEvent.click(trigger());
    expect(listed()).toEqual(ALL);
    expect(within(panel()).queryByRole('checkbox', { name: 'Name' })).toBeNull();
    expect(box('Namespace')).toBeChecked();
    cleanup();

    // A kind that is not namespaced has no Namespace to choose.
    mountList(ZONE, fakeColumns());
    fireEvent.click(trigger());
    expect(listed()).toEqual(['name', 'status', 'age']);
    cleanup();

    mountList(PROMETHEUS, undefined);
    expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
  });

  it('draws a column the person hid in no cell at all, and draws it again from the chooser', () => {
    const store = fakeColumns({ [scopeOf(PROMETHEUS)]: { order: ALL, hidden: ['age'] } });
    mountList(PROMETHEUS, store);
    expect(headers()).toEqual(['Name', 'Namespace', 'Status']);
    expect(useAge).not.toHaveBeenCalled();
    expect(screen.getByText('alpha')).toBeVisible();

    fireEvent.click(trigger());
    fireEvent.click(box('Age'));
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
    expect(vi.mocked(useAge).mock.calls.length).toBeGreaterThanOrEqual(ROWS.length);
    expect(store.held(scopeOf(PROMETHEUS))?.hidden ?? []).toEqual([]);
  });

  it('is drawn again once for a change of the columns of its own kind, and not at all for the change of another kind\'s', () => {
    const store = fakeColumns({ [scopeOf(PROMETHEUS)]: { order: ALL } });
    const commits = mountList(PROMETHEUS, store);
    fireEvent.click(trigger());
    commits.count = 0;
    fireEvent.click(box('Status'));
    expect(commits.count).toBe(1);
    expect(headers()).toEqual(['Name', 'Namespace', 'Age']);

    commits.count = 0;
    act(() => {
      store.remote(scopeOf(WIDGET), { order: ALL, hidden: ['namespace'] });
    });
    expect(commits.count).toBe(0);
    act(() => {
      store.remote(scopeOf(PROMETHEUS), { order: ALL, hidden: ['status', 'age'] });
    });
    expect(commits.count).toBe(1);
    expect(headers()).toEqual(['Name', 'Namespace']);
  });

  it('keeps the choices of each custom resource apart, filed under the key of its own type: the same columns in every tab of it, and no other type is touched', () => {
    const store = fakeColumns();
    mountList(PROMETHEUS, store);
    fireEvent.click(trigger());
    fireEvent.click(box('Status'));
    expect(store.written).toEqual([{ scope: 'type:kubernetes/k8s:monitoring.coreos.com/prometheuses', layout: expect.objectContaining({ hidden: ['status'] }) }]);
    cleanup();

    mountList(WIDGET, store);
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
    cleanup();

    mountList(PROMETHEUS, store);
    expect(headers()).toEqual(['Name', 'Namespace', 'Age']);
    expect(store.written).toHaveLength(1);
  });

  it('holds the header of the table until the host has read the choices, so that the columns drawn are the person\'s from the first frame, and follows the host\'s read when it comes', () => {
    const store = fakeColumns({ [scopeOf(PROMETHEUS)]: { order: ALL, hidden: ['namespace'] } }, 'waiting');
    mountList(PROMETHEUS, store);
    expect(screen.queryAllByRole('columnheader')).toEqual([]);
    fireEvent.click(trigger());
    expect(panel()).toHaveTextContent('Column choices are loading');
    expect(box('Status')).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      store.answer();
    });
    expect(headers()).toEqual(['Name', 'Status', 'Age']);
  });

  it('draws the columns it declares when the host cannot read the choices, and the chooser says so and changes nothing', () => {
    const store = fakeColumns({ [scopeOf(PROMETHEUS)]: { order: ALL, hidden: ['namespace'] } }, 'failed');
    mountList(PROMETHEUS, store);
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
    fireEvent.click(trigger());
    expect(panel()).toHaveTextContent('Column choices could not be read');
    fireEvent.click(box('Status'));
    expect(store.written).toEqual([]);
    expect(headers()).toEqual(['Name', 'Namespace', 'Status', 'Age']);
  });
});

it('refreshes a missing catalog type but never reads outside the selected scope', () => {
  const type = 'k8s:inventory.late.example/inventorywidgets';
  const apiVersion = 'inventory.late.example/v1';
  const name = 'late-object';
  const namespace = 'actual-namespace';
  const record = hostRecord({ apiVersion, kind: 'InventoryWidget', metadata: { name, namespace } }, 'late', type);
  vi.mocked(read.useKindObject).mockReturnValue({
    state: { kind: 'loaded' }, record, currentRecord: record, failure: undefined, deleted: false, live: false, refreshing: false,
    connect: native.connect, retry: native.connect, refresh: native.connect,
  } satisfies read.KindObjectView);
  native.phase = 'connected';
  native.catalogData = [];
  const context = {
    plugin: 'kubernetes',
    route: { page: DISCOVERED_PAGE, connection: 'test-connection', params: { type, name, namespace } },
    connections: hostOf(viewOf()).connections,
  } satisfies CustomPageContextV1;
  const { Body } = discoveredPage;
  const view = render(<Body context={context} />);
  expect(native.refetch).toHaveBeenCalledOnce();
  expect(screen.queryByRole('heading', { name })).not.toBeInTheDocument();
  expect(read.useKindObject).not.toHaveBeenCalled();

  native.fetching = true;
  view.rerender(<Body context={context} />);
  expect(screen.getByRole('status', { name: 'Loading Custom resources' })).toBeInTheDocument();
  expect(native.refetch).toHaveBeenCalledOnce();

  native.fetching = false;
  const descriptor: Runtime.ResourceType = {
    type, displayName: 'InventoryWidget', identityDimensions: [{ name: 'namespace', allowEmpty: false }],
    queryDimensions: [{ name: 'name', allowEmpty: false }], representations: [],
    capabilities: [{ operation: 'enumerate', scope: [] }],
  };
  native.catalogData = [descriptor];
  view.rerender(<Body context={context} />);
  expect(screen.getByRole('heading', { name, exact: true })).toBeVisible();
  expect(screen.getByText(apiVersion)).toBeVisible();
  expect(read.useKindObject).toHaveBeenLastCalledWith(expect.objectContaining({ type }), {
    pluginID: 'kubernetes', connectionID: 'test-connection', namespace, name,
  });
  expect(native.refetch).toHaveBeenCalledOnce();

  native.catalogData = [{ ...descriptor, identityDimensions: [] }];
  view.rerender(<Body context={context} />);
  expect(screen.getByText('Resource not found')).toBeVisible();
  expect(screen.queryByText(apiVersion)).not.toBeInTheDocument();
  expect(read.useKindObject).toHaveBeenLastCalledWith(expect.objectContaining({ type }), {
    pluginID: 'kubernetes', connectionID: undefined, namespace: undefined, name,
  });
});
