import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetSidebarCounts } from '../sidebar/countStores';
import { getOpenCounts, openKey, publishOpenCount, resetOpenCounts } from '../sidebar/openCounts';
import { ALL_NAMESPACES } from '../sidebar/scope';

import { deploymentDefinition } from './deployments/definition';
import { useKindObject } from './detail/useKindObject';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import { PREFETCH_MAX_OBJECTS, usePrefetchKind, usePrefetchObject } from './prefetch';
import { useKindRows } from './useKindRows';

// A read ahead of a page is the page's own read chain, called with the arguments the page gives it: what a click then finds was read, and nothing is read twice. The runtime's hooks are fakes that keep the arguments they were
// asked with, so what is compared is the keys the runtime would have been given.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    useConnectionMetadata: vi.fn(),
    useConnectionReadiness: vi.fn(),
    useConnections: vi.fn(),
    useResourceTypes: vi.fn(),
    useResolvedResourceTarget: vi.fn(),
    useResources: vi.fn(),
    useBinding: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
const resources = vi.mocked(runtime.useResources);
const bindings = vi.mocked(runtime.useBinding);
const connections = vi.mocked(runtime.useConnections);

const connect = vi.fn(async () => undefined);
const target = { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type: 'k8s:/pods', scope: [], representation: 'kubernetes.object.v1/v1' };
const dimension = (name: string) => ({ name, allowEmpty: false });
const catalog = ['k8s:/pods', 'k8s:apps/deployments', 'k8s:/nodes'].map((type) => ({
  type,
  queryDimensions: type === 'k8s:/nodes' ? [dimension('name')] : [dimension('namespace'), dimension('name')],
  capabilities: [{ operation: 'enumerate', scope: [] }, { operation: 'sourceUpdates', scope: [] }],
}));
/** A binding whose answer has not come: nothing held, and the first answer on its way. */
const waiting = { data: [], state: { phase: 'loading', freshness: 'stale', coverage: 'unknown', source: { owner: 'sessions', key: 'k' } }, refresh: vi.fn(async () => undefined) };
const idle = {
  resources: { data: undefined, error: null, isFetching: false, isSuccess: false, refetch: vi.fn(async () => undefined) },
  source: undefined,
  isLive: false,
  isSynced: false,
  isAcquiredRequestCurrent: true,
  isSyncing: false,
};

const context = (page = 'pods', params: Record<string, string> = {}, scope?: ContextV1['scope']): ContextV1 => ({ plugin: 'kubernetes', route: { page, connection: 'kind-a', params }, scope });

beforeEach(() => {
  vi.clearAllMocks();
  readiness.mockReturnValue({ phase: 'connected', connect, retry: vi.fn() } as never);
  resourceTypes.mockReturnValue({ resourceTypes: { data: catalog, error: null, refetch: vi.fn() } } as never);
  resolvedTarget.mockReturnValue({ data: { targetId: 'target-1', target, catalogRevision: 'epoch/catalog' }, error: null, refetch: vi.fn() } as never);
  resources.mockReturnValue(idle as never);
  bindings.mockReturnValue(waiting as never);
  connections.mockReturnValue({ connections: { data: [{ id: 'kind-a', name: 'kind-a' }], isPending: false } } as never);
});

afterEach(() => {
  cleanup();
  resetOpenCounts();
  forgetSidebarCounts();
});

/** What the runtime was asked, hook by hook, in the last render. */
const asked = () => ({
  readiness: readiness.mock.lastCall?.[0],
  catalog: resourceTypes.mock.lastCall?.[0],
  target: resolvedTarget.mock.lastCall?.[0],
  binding: bindings.mock.lastCall?.[0],
  collection: resources.mock.calls.filter(([options]) => options.collection === true).at(-1)?.[0],
});

describe('the list read ahead', () => {
  it('asks the runtime what the list asks it, for the same connection and namespaces, so that its keys are the list\'s', () => {
    const ahead = context('pods', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout', 'shop'] }]);
    renderHook(() => { usePrefetchKind(podDefinition, ahead); });
    const prefetched = asked();
    vi.clearAllMocks();

    renderHook(() => useKindRows(podDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', scope: { kind: 'oneOf', namespaces: ['checkout', 'shop'] } }));

    expect(prefetched.binding).toMatchObject({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:/pods', first: 'page', scope: [{ dimension: 'namespace', match: 'oneOf', values: ['checkout', 'shop'] }] });
    expect(prefetched.target).toMatchObject({ type: 'k8s:/pods' });
    expect(prefetched).toEqual(asked());
  });

  it('reads a kind that lives in no namespace in none, whatever is chosen, as the list does', () => {
    renderHook(() => { usePrefetchKind(nodeDefinition, context('nodes', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }])); });
    const prefetched = asked();
    vi.clearAllMocks();

    renderHook(() => useKindRows(nodeDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', scope: { kind: 'oneOf', namespaces: ['checkout'] } }));

    expect(prefetched).toEqual(asked());
  });

  it('never connects, never records an open and never publishes a count, even for a connection that is stopped', () => {
    readiness.mockReturnValue({ phase: 'disconnected', connect, retry: vi.fn() } as never);

    renderHook(() => { usePrefetchKind(podDefinition, context()); });

    expect(connect).not.toHaveBeenCalled();
    expect(getOpenCounts().size).toBe(0);
  });

  it('reads nothing of a plugin whose connections are not known yet', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    // A disabled target query has no data, as the runtime's has none.
    resolvedTarget.mockReturnValue({ data: undefined, error: null, refetch: vi.fn() } as never);

    renderHook(() => { usePrefetchKind(podDefinition, context()); });

    expect(asked().readiness).toMatchObject({ enabled: false });
    for (const [options] of resources.mock.calls) {
      expect(options.request).toBeUndefined();
    }
    for (const [binding] of bindings.mock.calls) {
      expect(binding).toBeUndefined();
    }
  });

  describe('the size gate', () => {
    const listOpen = (count: number) => {
      publishOpenCount(openKey('kubernetes', 'kind-a', podDefinition.type, ALL_NAMESPACES), count);
    };

    it('resolves the target and opens no binding of a kind the sidebar knows to have more than the limit', () => {
      listOpen(PREFETCH_MAX_OBJECTS + 1);

      renderHook(() => { usePrefetchKind(podDefinition, context()); });

      expect(asked().target).toMatchObject({ type: 'k8s:/pods', enabled: true });
      expect(asked().binding).toBeUndefined();
    });

    it('reads a kind that has exactly the limit, and one whose number is not known', () => {
      listOpen(PREFETCH_MAX_OBJECTS);
      renderHook(() => { usePrefetchKind(podDefinition, context()); });
      expect(asked().binding).toMatchObject({ source: 'resources', type: 'k8s:/pods', first: 'page' });

      resetOpenCounts();
      vi.clearAllMocks();
      bindings.mockReturnValue(waiting as never);
      renderHook(() => { usePrefetchKind(podDefinition, context()); });
      expect(asked().binding).toMatchObject({ source: 'resources', type: 'k8s:/pods', first: 'page' });
    });

    it('goes by the namespaces the page would read: a big kind in every namespace is no reason to skip a small choice of them', () => {
      listOpen(PREFETCH_MAX_OBJECTS + 1);

      renderHook(() => { usePrefetchKind(podDefinition, context('pods', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }])); });

      expect(asked().binding).toMatchObject({ source: 'resources', type: 'k8s:/pods', scope: [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }] });
    });
  });
});

describe('the page of one object read ahead', () => {
  it('asks the runtime what the page asks it, for the namespace and the name the route says', () => {
    const route = context('deployment', { namespace: 'checkout', name: 'cart-api' });
    renderHook(() => { usePrefetchObject(deploymentDefinition, route); });
    const prefetched = asked();
    vi.clearAllMocks();

    renderHook(() => useKindObject(deploymentDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', namespace: 'checkout', name: 'cart-api' }));

    expect(prefetched.target?.scope).toEqual([
      { dimension: 'namespace', match: 'oneOf', values: ['checkout'] },
      { dimension: 'name', match: 'oneOf', values: ['cart-api'] },
    ]);
    expect(prefetched).toEqual(asked());
  });

  it('reads a kind that lives in no namespace by its name alone, and nothing while the route names nothing', () => {
    renderHook(() => { usePrefetchObject(nodeDefinition, context('node', { name: 'kind-worker' })); });
    expect(asked().target?.scope).toEqual([{ dimension: 'name', match: 'oneOf', values: ['kind-worker'] }]);

    vi.clearAllMocks();
    renderHook(() => { usePrefetchObject(deploymentDefinition, context('deployment', { name: 'cart-api' })); });
    expect(asked().readiness).toMatchObject({ enabled: false });
    expect(asked().collection).toMatchObject({ request: undefined });
  });

  it('never connects and never publishes a count', () => {
    readiness.mockReturnValue({ phase: 'disconnected', connect, retry: vi.fn() } as never);

    renderHook(() => { usePrefetchObject(deploymentDefinition, context('deployment', { namespace: 'checkout', name: 'cart-api' })); });

    expect(connect).not.toHaveBeenCalled();
    expect(getOpenCounts().size).toBe(0);
  });
});
