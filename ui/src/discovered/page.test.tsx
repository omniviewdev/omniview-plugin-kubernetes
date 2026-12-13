import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type * as Runtime from '@omniviewdev/runtime/ui/v2';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import * as read from '../kinds/detail/useKindObject';
import { hostRecord } from '../kinds/testing';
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
