import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


import { overviewPage } from './page';
import { usePrefetchOverview } from './prefetch';

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    useConnectionMetadata: vi.fn(),
    useConnectionReadiness: vi.fn(),
    useConnections: vi.fn(),
    useResourceTypes: vi.fn(),
    useResolvedResourceTarget: vi.fn(),
    useBinding: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const metadata = vi.mocked(runtime.useConnectionMetadata);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
const bindings = vi.mocked(runtime.useBinding);
const connections = vi.mocked(runtime.useConnections);
const connect = vi.fn(async () => undefined);

const context: ContextV1 = { plugin: 'kubernetes', route: { page: 'overview', connection: 'kind-a', params: {} } };

beforeEach(() => {
  vi.clearAllMocks();
  readiness.mockReturnValue({ phase: 'connected', connect, retry: vi.fn() } as never);
  connections.mockReturnValue({ connections: { data: [{ id: 'kind-a', name: 'kind-a' }], isPending: false } } as never);
});

afterEach(cleanup);

describe('the Overview read ahead', () => {
  it('reads the connection\'s readiness, its catalog and its facts, and opens no collection and resolves no target', () => {
    renderHook(() => { usePrefetchOverview(context); });

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(metadata).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(bindings).not.toHaveBeenCalled();
    expect(resolvedTarget).not.toHaveBeenCalled();
  });

  it('reads no facts of a connection that is not connected, and never connects it or publishes a count', () => {
    readiness.mockReturnValue({ phase: 'disconnected', connect, retry: vi.fn() } as never);

    renderHook(() => { usePrefetchOverview(context); });

    expect(metadata).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(connect).not.toHaveBeenCalled();
  });

  it('reads nothing while the plugin\'s connections are not known', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);

    renderHook(() => { usePrefetchOverview(context); });

    expect(readiness).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(resourceTypes).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(metadata).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('is the page\'s warm-up', () => {
    expect(overviewPage.usePrefetch).toBe(usePrefetchOverview);
  });
});

it('reads ahead in no other connection for a link to one which is not in the kubeconfig any more', () => {
  renderHook(() => { usePrefetchOverview({ ...context, route: { page: 'overview', connection: 'prod-0123456789', params: {} } }); });
  expect(readiness.mock.calls.map(([options]) => options.connectionID).filter((id) => id !== undefined && id !== '')).toEqual([]);
  expect(metadata.mock.calls.filter(([options]) => options.enabled === true)).toEqual([]);
});
