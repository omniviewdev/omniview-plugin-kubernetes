import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    useBinding: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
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
const TYPES = ['k8s:/nodes', 'k8s:/pods'];
/** What the host counts of the Pods, in every namespace: nothing said until a test does. */
let counted: runtime.CountsAnswer | undefined;
const count = (pods: number) => { counted = { rows: [{ type: 'k8s:/nodes', count: 1 }, { type: 'k8s:/pods', count: pods }] }; };
/** A binding whose answer has not come: nothing held, and the first answer on its way. The counts say what the test says. */
const waiting = (binding: runtime.Binding | undefined) => {
  if (binding === undefined) return { ...waitingList, data: undefined };
  return binding.source === 'counts' ? { ...waitingList, data: binding.scope === undefined ? counted : undefined } : waitingList;
};
const waitingList = { data: [], state: { phase: 'loading', freshness: 'stale', coverage: 'unknown', source: { owner: 'sessions', key: 'k' } }, generation: 0, refresh: vi.fn(async () => undefined) };

const context = (page = 'pods', params: Record<string, string> = {}, scope?: ContextV1['scope']): ContextV1 => ({ plugin: 'kubernetes', route: { page, connection: 'kind-a', params }, scope });

beforeEach(() => {
  vi.clearAllMocks();
  readiness.mockReturnValue({ phase: 'connected', connect, retry: vi.fn() } as never);
  resourceTypes.mockReturnValue({ resourceTypes: { data: catalog, error: null, refetch: vi.fn() } } as never);
  resolvedTarget.mockReturnValue({ data: { targetId: 'target-1', target, catalogRevision: 'epoch/catalog' }, error: null, refetch: vi.fn() } as never);
  bindings.mockImplementation(waiting as never);
  connections.mockReturnValue({ connections: { data: [{ id: 'kind-a', name: 'kind-a' }], isPending: false } } as never);
});

afterEach(() => {
  cleanup();
  counted = undefined;
});

const listRead = () => bindings.mock.calls.findLast(([binding]) => (binding as runtime.Binding | undefined)?.source !== 'counts');

/** What the runtime was asked, hook by hook, in the last render. */
const asked = () => ({
  readiness: readiness.mock.lastCall?.[0],
  catalog: resourceTypes.mock.lastCall?.[0],
  target: resolvedTarget.mock.lastCall?.[0],
  binding: listRead()?.[0],
  reads: listRead()?.[1],
});

describe('the list read ahead', () => {
  it('asks the runtime what the list asks it, for the same connection and namespaces, so that its keys are the list\'s', () => {
    const ahead = context('pods', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout', 'shop'] }]);
    renderHook(() => { usePrefetchKind(podDefinition, ahead, TYPES); });
    const prefetched = asked();
    vi.clearAllMocks();

    renderHook(() => useKindRows(podDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', scope: { kind: 'oneOf', namespaces: ['checkout', 'shop'] } }));

    expect(prefetched.binding).toMatchObject({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:/pods', scope: [{ dimension: 'namespace', match: 'oneOf', values: ['checkout', 'shop'] }] });
    expect(prefetched.target).toMatchObject({ type: 'k8s:/pods' });
    expect(prefetched).toEqual(asked());
  });

  it('reads a kind that lives in no namespace in none, whatever is chosen, as the list does', () => {
    renderHook(() => { usePrefetchKind(nodeDefinition, context('nodes', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }]), TYPES); });
    const prefetched = asked();
    vi.clearAllMocks();

    renderHook(() => useKindRows(nodeDefinition, { pluginID: 'kubernetes', connectionID: 'kind-a', scope: { kind: 'oneOf', namespaces: ['checkout'] } }));

    expect(prefetched).toEqual(asked());
  });

  it('never connects and never records an open, even for a connection that is stopped', () => {
    readiness.mockReturnValue({ phase: 'disconnected', connect, retry: vi.fn() } as never);

    renderHook(() => { usePrefetchKind(podDefinition, context(), TYPES); });

    expect(connect).not.toHaveBeenCalled();
  });

  it('reads nothing of a plugin whose connections are not known yet', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    // A disabled target query has no data, as the runtime's has none.
    resolvedTarget.mockReturnValue({ data: undefined, error: null, refetch: vi.fn() } as never);

    renderHook(() => { usePrefetchKind(podDefinition, context(), TYPES); });

    expect(asked().readiness).toMatchObject({ enabled: false });
    for (const [binding] of bindings.mock.calls) {
      expect(binding).toBeUndefined();
    }
  });

  describe('the size gate', () => {
    it('resolves the target and opens no binding of a kind the sidebar knows to have more than the limit', () => {
      count(PREFETCH_MAX_OBJECTS + 1);

      renderHook(() => { usePrefetchKind(podDefinition, context(), TYPES); });

      expect(asked().target).toMatchObject({ type: 'k8s:/pods', enabled: true });
      expect(asked().binding).toBeUndefined();
    });

    it('reads a kind that has exactly the limit, and one whose number is not known', () => {
      count(PREFETCH_MAX_OBJECTS);
      renderHook(() => { usePrefetchKind(podDefinition, context(), TYPES); });
      expect(asked().binding).toMatchObject({ source: 'resources', type: 'k8s:/pods' });

      counted = undefined;
      vi.clearAllMocks();
      bindings.mockImplementation(waiting as never);
      renderHook(() => { usePrefetchKind(podDefinition, context(), TYPES); });
      expect(asked().binding).toMatchObject({ source: 'resources', type: 'k8s:/pods' });
    });

    it('goes by the namespaces the page would read: a big kind in every namespace is no reason to skip a small choice of them', () => {
      count(PREFETCH_MAX_OBJECTS + 1);

      renderHook(() => { usePrefetchKind(podDefinition, context('pods', {}, [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }]), TYPES); });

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

    const scope = [
      { dimension: 'namespace', match: 'oneOf', values: ['checkout'] },
      { dimension: 'name', match: 'oneOf', values: ['cart-api'] },
    ];
    expect(prefetched.target?.scope).toEqual(scope);
    expect(prefetched.binding).toMatchObject({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:apps/deployments', scope });
    expect(prefetched).toEqual(asked());
  });

  it('reads a kind that lives in no namespace by its name alone, and nothing while the route names nothing', () => {
    renderHook(() => { usePrefetchObject(nodeDefinition, context('node', { name: 'kind-worker' })); });
    expect(asked().target?.scope).toEqual([{ dimension: 'name', match: 'oneOf', values: ['kind-worker'] }]);

    vi.clearAllMocks();
    renderHook(() => { usePrefetchObject(deploymentDefinition, context('deployment', { name: 'cart-api' })); });
    expect(asked().readiness).toMatchObject({ enabled: false });
    expect(asked().binding).toBeUndefined();
  });

  it('never connects', () => {
    readiness.mockReturnValue({ phase: 'disconnected', connect, retry: vi.fn() } as never);

    renderHook(() => { usePrefetchObject(deploymentDefinition, context('deployment', { namespace: 'checkout', name: 'cart-api' })); });

    expect(connect).not.toHaveBeenCalled();
  });
});

it('reads ahead in no other connection for a link to one which is not in the kubeconfig any more', () => {
  renderHook(() => { usePrefetchKind(podDefinition, { ...context(), route: { page: 'pods', connection: 'prod-0123456789', params: {} } }); });
  expect(readiness.mock.calls.map(([options]) => options.connectionID).filter((id) => id !== undefined && id !== '')).toEqual([]);
  expect(bindings.mock.calls.flatMap(([binding]) => (binding === undefined ? [] : [binding]))).toEqual([]);
});
