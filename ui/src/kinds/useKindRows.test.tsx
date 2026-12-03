import type { HostRecord } from '@omniviewdev/runtime/ui/v1';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContextV1 } from '../contract/v1';
import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from '../sidebar/scope';

import type { KindSort } from './definition';
import { deploymentDefinition } from './deployments/definition';
import type { DeploymentRow } from './deployments/row';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import type { PodRow } from './pods/row';
import { hostRecord } from './testing';
import { useKindPage } from './useKindPage';
import { useKindRows, type KindView } from './useKindRows';

// `useKindRows` is the seam: it must drive the same fenced read chain the old screens use (catalog -> resolved target -> collection source
// view), unchanged, and add the first explicit page beside the collection (docs/ui-next/status/1a.2.md, "E10: the mechanism").
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    extensionRootOf: vi.fn(),
    useConnectionReadiness: vi.fn(),
    useConnections: vi.fn(),
    useResourceTypes: vi.fn(),
    useResolvedResourceTarget: vi.fn(),
    useResources: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
const resources = vi.mocked(runtime.useResources);
const extensionRoot = vi.mocked(runtime.extensionRootOf);

const target = { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type: 'k8s:/pods', scope: [], representation: 'kubernetes.object.v1/v1' };
const request = { targetId: 'target-1', request: { target, pageSize: 256 } };

const pod = (name: string, namespace = 'checkout', phase = 'Running') => hostRecord({ metadata: { name, namespace }, status: { phase } }, `row:${namespace}/${name}`);
const names = (rows: ReadonlyArray<{ readonly name: string }>) => rows.map((row) => row.name);

const connect = vi.fn(async () => undefined);
const retry = vi.fn(async () => undefined);
const refetchCollection = vi.fn(async () => undefined);
const refetchCatalog = vi.fn(async () => undefined);
const refetchTarget = vi.fn(async () => undefined);

type Answer = {
  readonly phase?: string;
  readonly message?: string;
  /** The catalog's types; one that is not `namespaced: false` has the namespace among its query dimensions, as the plugin's catalog gives a namespaced kind. */
  readonly types?: ReadonlyArray<{ readonly type: string; readonly operations?: readonly string[]; readonly namespaced?: boolean }>;
  readonly catalogError?: unknown;
  readonly target?: boolean;
  readonly targetError?: unknown;
  /** The collection: records once its snapshot is complete. */
  readonly collection?: readonly HostRecord[];
  readonly collectionError?: unknown;
  readonly count?: { readonly kind: string; readonly value?: string };
  readonly source?: Record<string, unknown>;
  readonly fetching?: boolean;
  readonly live?: boolean;
  readonly syncing?: boolean;
  readonly synced?: boolean;
  readonly current?: boolean;
  readonly deleteScope?: runtime.QueryScope;
  /** The first explicit page. */
  readonly page?: readonly HostRecord[];
  readonly pageError?: unknown;
  /** What the first explicit page says it holds (`sourcePage.count`): a page that says nothing carries an unknown count, as the plugin's backend sends one. */
  readonly pageCount?: { readonly kind: string; readonly value?: string };
};

const podType = { type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] };

const dimension = (name: string) => ({ name, allowEmpty: false });

function answer({ phase = 'connected', message, types = [podType], catalogError = null, target: targetReady = true, targetError = null, collection, collectionError = null, count, source, fetching = false, live = false, syncing = false, synced = live, current = true, deleteScope = [], page, pageError = null, pageCount = { kind: 'unknown' } }: Answer = {}) {
  readiness.mockReturnValue({ phase, message, connect, retry } as never);
  resourceTypes.mockReturnValue({
    resourceTypes: {
      data: catalogError === null
        ? types.map(({ type, operations = [], namespaced = true }) => ({
          type,
          queryDimensions: namespaced ? [dimension('namespace'), dimension('name')] : [dimension('name')],
          capabilities: operations.map((operation) => ({ operation, scope: operation === 'delete' ? deleteScope : [] })),
        }))
        : undefined,
      error: catalogError,
      refetch: refetchCatalog,
    },
  } as never);
  resolvedTarget.mockReturnValue({ data: targetReady ? { targetId: 'target-1', target } : undefined, error: targetError, refetch: refetchTarget } as never);
  resources.mockImplementation(((options: { collection?: boolean }) => options.collection
    ? {
      resources: { data: collection ? { records: collection, sourcePage: { count: { kind: 'exact', value: String(collection.length) } } } : undefined, error: collectionError, isFetching: fetching, isSuccess: collection !== undefined && collectionError === null, refetch: refetchCollection },
      view: collection && count ? { count } : undefined,
      source,
      isLive: live,
      isSynced: synced,
      isAcquiredRequestCurrent: current,
      isSyncing: syncing,
    }
    : {
      resources: { data: page ? { records: page, sourcePage: { count: pageCount } } : undefined, error: pageError, isSuccess: page !== undefined && pageError === null },
      isAcquiredRequestCurrent: current,
    }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  extensionRoot.mockReset();
});

afterEach(() => {
  cleanup();
});

type Props = {
  readonly sort?: KindSort;
};

const render = (sort?: KindSort) => renderHook<KindView<PodRow>, Props>((props) => useKindRows(podDefinition, { connectionID: 'kind-a', ...props }), { initialProps: { sort } });

describe('the read chain: the old table\'s arguments, unchanged', () => {
  it('asks the catalog, resolves the target, then reads the collection live, with the first page beside it', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] }] });

    render();

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: 'k8s:/pods', enabled: true });
    expect(resources).toHaveBeenCalledWith({ pluginID: 'kubernetes', request, collection: true, live: true });
    expect(resources).toHaveBeenCalledWith({ pluginID: 'kubernetes', request, collection: false });
  });

  it('follows the source live only when the Pod type advertises sourceUpdates', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate'] }] });

    render();

    expect(resources).toHaveBeenCalledWith(expect.objectContaining({ collection: true, live: false }));
  });

  it('does not resolve a target until the catalog lists the Pod type, and reads nothing before the target answers', () => {
    answer({ types: [{ type: 'k8s:apps/deployments', operations: ['enumerate'] }], target: false });

    render();

    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ type: 'k8s:/pods', enabled: false }));
    for (const call of resources.mock.calls) {
      expect(call[0]).toMatchObject({ request: undefined });
    }
  });

  it('reads through the plugin id it is given: the id the host installed the plugin under', () => {
    answer();

    renderHook(() => useKindRows(podDefinition, { pluginID: 'kubernetes-qa', connectionID: 'kind-a' }));

    for (const hook of [readiness, resourceTypes, resolvedTarget, resources]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
  });

  it('reads nothing while there is no connection to read: the connections are on their way, or the plugin has none', () => {
    answer({ phase: 'checking', types: [], target: false });

    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: undefined }));

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: '', enabled: false });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: '' }, enabled: false });
    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    for (const call of resources.mock.calls) {
      expect(call[0]).toMatchObject({ request: undefined });
    }

    expect(result.current.rows).toEqual([]);
    expect(result.current.state).toEqual({ kind: 'connecting' });
  });

  it('stops reading the first page as soon as the collection is complete', () => {
    answer({ collection: [pod('a')], page: [pod('a')] });

    render();

    const pageCalls = resources.mock.calls.filter(([options]) => options.collection !== true);
    expect(pageCalls.at(-1)?.[0]).toMatchObject({ collection: false, request: undefined });
  });
});

describe('delete targets from the list', () => {
  const deletable = { ...podType, operations: [...podType.operations, 'delete'] };
  const observed = (namespace: string, uid: string, revision: string) => {
    const record = pod('cart-api', namespace);
    record.route.connection = target.route.connection;
    record.record.reference.address.authority = target.authority;
    record.record.reference.incarnation = uid;
    record.record.sourceRevision = revision;
    return record;
  };

  it('resolves each selected row by its sampled v2 identity, even when both names match', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const monitoring = observed('monitoring', 'pod:monitoring', 'native:102');
    const types = [deletable];

    answer({ types, page: [checkout, monitoring] });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const actions = () => Object.fromEntries(result.current.rows.map((row) => [row.namespace, result.current.deleteTarget?.(row)]));
    const original = result.current.rows.find((row) => row.namespace === 'checkout');
    if (original === undefined) throw new Error('Missing checkout Pod');
    expect(actions()).toEqual({
      checkout: { reference: checkout.record.reference, kind: 'Pod', name: 'cart-api', scope: 'checkout', expectedRevision: 'native:91' },
      monitoring: { reference: monitoring.record.reference, kind: 'Pod', name: 'cart-api', scope: 'monitoring', expectedRevision: 'native:102' },
    });

    const replacement = observed('checkout', 'pod:replacement', 'native:103');
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockImplementation((host) => host === replacement || host === monitoring ? root : undefined);
    answer({ types, collection: [replacement, monitoring], live: true });
    rerender();
    expect(result.current.deleteTarget?.(original)).toBeUndefined();
    const latest = actions();
    expect(latest.checkout?.reference).toBe(replacement.record.reference);
    expect(latest.monitoring?.reference).toBe(monitoring.record.reference);

    // A sequence gap can revoke the witnesses before the React source publishes again.
    extensionRoot.mockReturnValue(undefined);
    expect(actions()).toStrictEqual({ checkout: undefined, monitoring: undefined });
  });

  it('does not resolve a row from an older snapshot even when its UID and key still match', () => {
    const first = observed('checkout', 'pod:checkout', 'native:91');
    const next = observed('checkout', 'pod:checkout', 'native:92');
    const types = [deletable];
    answer({ types, page: [first] });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const [previous] = result.current.rows;

    answer({ types, page: [next] });
    rerender();
    expect(result.current.deleteTarget?.(previous)).toBeUndefined();
    expect(result.current.deleteTarget?.(result.current.rows[0])?.expectedRevision).toBe('native:92');
  });

  it('looks up 50 tail rows with at most one pass over the acquisition, never during render', () => {
    const records = Array.from({ length: 320 }, (_, index) => observed(`namespace-${String(index).padStart(3, '0')}`, `pod:${index}`, `native:${index}`));
    const projection = podDefinition.model.rows(records);
    let rowReads = 0;
    const tracked = new Proxy(projection, {
      get(rows, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          rowReads++;
        }

        return Reflect.get(rows, key, receiver);
      },
    });
    const kind = { ...podDefinition, model: { ...podDefinition.model, rows: () => tracked } };
    const acquired = { types: [deletable], collection: records, synced: true };
    answer(acquired);
    const { result, rerender } = renderHook(
      (allowDelete: boolean) => useKindRows(kind, { connectionID: 'kind-a', allowDelete }),
      { initialProps: false },
    );
    const tail = result.current.rows.slice(-50);
    const expected = records.slice(-50).map(record => record.record.sourceRevision);
    const revisions = () => tail.map(row => result.current.deleteTarget?.(row)?.expectedRevision);

    rowReads = 0;
    rerender(true);
    expect(rowReads).toBe(0);
    expect(revisions()).toEqual(expected);
    expect(rowReads).toBeLessThanOrEqual(records.length);

    answer({ ...acquired, fetching: true });
    rerender(true);
    answer(acquired);
    rerender(true);
    rowReads = 0;
    expect(revisions()).toEqual(expected);
    expect(rowReads).toBe(0);
  });

  it('retains preview rows but refuses Delete after a first-page refetch is forbidden', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const initial = { types: [deletable], page: [checkout] };
    answer(initial);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const [row] = result.current.rows;
    expect(result.current.deleteTarget?.(row)?.reference).toBe(checkout.record.reference);

    answer({ ...initial, pageError: { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, detail: 'No access' } });
    rerender();
    expect(result.current.rows[0]).toBe(row);
    expect(result.current.deleteTarget?.(row)).toBeUndefined();
  });

  it('allows list Delete on a connectionless restored tab only for its one verified connection', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    answer({ types: [deletable], collection: [checkout], synced: true });
    const connections = vi.mocked(runtime.useConnections);
    const know = (...ids: string[]) => {
      connections.mockReturnValue({ connections: { data: ids.map((id) => ({ id, name: id })), isPending: false } } as never);
    };
    const restored: ContextV1 = { plugin: 'kubernetes', route: { page: 'pods', params: {} }, deleteResources: vi.fn() };
    know('kind-a');
    const { result, rerender } = renderHook((ctx: ContextV1) => useKindPage(podDefinition, ctx), { initialProps: restored });
    const [row] = result.current.source.rows;
    expect(result.current.deleteTarget?.(row)?.reference).toBe(checkout.record.reference);

    know('kind-a', 'kind-b');
    rerender(restored);
    expect(result.current.source.rows[0]).toBe(row);
    expect(result.current.deleteTarget).toBeUndefined();

    know('kind-a');
    rerender({ ...restored, route: { ...restored.route, connection: 'removed' } });
    expect(result.current.source.rows[0]).toBe(row);
    expect(result.current.deleteTarget).toBeUndefined();
  });

  it('refuses rows retained from a failed read or outside the delete capability', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const monitoring = observed('monitoring', 'pod:monitoring', 'native:102');
    const baseline: Answer = {
      types: [deletable],
      deleteScope: [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }, { dimension: 'name', match: 'any' }],
      collection: [checkout, monitoring],
      synced: true,
    };
    answer(baseline);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const hasTarget = (namespace: string) => result.current.rows.some((row) => row.namespace === namespace && result.current.deleteTarget?.(row) !== undefined);
    expect(hasTarget('checkout')).toBe(true);
    expect(hasTarget('monitoring')).toBe(false);

    for (const state of [
      { fetching: true },
      { current: false },
      { collectionError: { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, detail: 'No access' } },
    ] satisfies Answer[]) {
      answer({ ...baseline, ...state });
      rerender();
      expect(result.current.rows.map((row) => row.namespace).sort()).toEqual(['checkout', 'monitoring']);
      expect(result.current.deleteTarget).toBeTypeOf('function');
      expect(hasTarget('checkout')).toBe(false);
    }
  });

  it('cannot delete an unversioned identity, a different cluster, or a Pod already terminating', () => {
    const unknown = observed('checkout', 'unused', 'native:91');
    delete unknown.record.reference.incarnation;
    const foreign = observed('monitoring', 'pod:other', 'native:92');
    foreign.record.reference.address.authority = 'local:other';
    const terminating = observed('production', 'pod:pending', 'native:93');
    terminating.record.body = runtime.jsonToValue({
      metadata: { name: 'cart-api', namespace: 'production', deletionTimestamp: '2026-11-21T12:00:00Z' },
    });
    answer({ types: [deletable], collection: [unknown, foreign, terminating], synced: true });
    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    expect(Object.fromEntries(result.current.rows.map((row) => [row.namespace, result.current.deleteTarget?.(row)]))).toStrictEqual({
      checkout: undefined, monitoring: undefined, production: undefined,
    });
  });
});

describe('the same chain for another kind: the type, the rows and the order are the definition\'s', () => {
  const deployment = (name: string, replicas: number, ready: number) =>
    hostRecord({ metadata: { name, namespace: 'checkout' }, spec: { replicas }, status: { readyReplicas: ready, availableReplicas: ready, updatedReplicas: replicas } }, `row:checkout/${name}`, 'k8s:apps/deployments');

  it('asks for the type the definition names, and finds that type in the catalog (a catalog that lists only Pods does not serve Deployments)', () => {
    answer({ types: [{ type: 'k8s:apps/deployments', operations: ['enumerate', 'sourceUpdates'] }] });

    renderHook(() => useKindRows(deploymentDefinition, { connectionID: 'kind-a' }));

    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: 'k8s:apps/deployments', enabled: true });
    expect(resources).toHaveBeenCalledWith(expect.objectContaining({ collection: true, live: true }));

    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] }], target: false });
    const { result } = renderHook(() => useKindRows(deploymentDefinition, { connectionID: 'kind-a' }));

    expect(resolvedTarget).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'k8s:apps/deployments', enabled: false }));
    expect(result.current.state).toEqual({ kind: 'unsupported' });
  });

  it('turns the records into the definition\'s rows, sorted by the definition\'s default (the name), and by any of its columns when told', () => {
    answer({ types: [{ type: 'k8s:apps/deployments', operations: ['enumerate', 'sourceUpdates'] }], collection: [deployment('zeta', 2, 2), deployment('alpha', 3, 1), deployment('mid', 1, 1)] });

    const { result, rerender } = renderHook((props: { sort?: KindSort }) => useKindRows(deploymentDefinition, { connectionID: 'kind-a', ...props }), { initialProps: {} });

    // The catalog serves Deployments, so the chain is not `unsupported`: the rows are the read's, not a mock's that answers whatever it is asked.
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.rows.map((row: DeploymentRow) => row.name)).toEqual(['alpha', 'mid', 'zeta']);
    expect(result.current.rows[0]?.ready).toEqual({ ready: 1, total: 3 });
    // Ready sorts by its fraction, the least ready first: alpha 1/3, then mid (1/1) and zeta (2/2), which are whole and tie on it, the smaller total first.
    rerender({ sort: { id: 'ready', direction: 'asc' } });
    expect(result.current.rows.map((row: DeploymentRow) => row.name)).toEqual(['alpha', 'mid', 'zeta']);
    rerender({ sort: { id: 'ready', direction: 'desc' } });
    expect(result.current.rows.map((row: DeploymentRow) => row.name)).toEqual(['zeta', 'mid', 'alpha']);
  });
});

describe('the bounded first set (owner decision A10)', () => {
  it('shows the first page before the collection completes: the rows, how many, and that the set is not complete', () => {
    answer({ page: [pod('zeta'), pod('alpha'), pod('mid')] });

    const { result } = render();

    expect(names(result.current.rows)).toEqual(['alpha', 'mid', 'zeta']);
    expect(result.current).toMatchObject({ loaded: 3, complete: false, count: { kind: 'unknown', loaded: '3' }, state: { kind: 'loaded' } });
  });

  it('hands over to the collection when it completes: the whole set, an exact count, the same keys', () => {
    const first = [pod('alpha'), pod('mid')];
    answer({ page: first });
    const { result, rerender } = render();
    const before = result.current.rows;

    answer({ page: first, collection: [...first, pod('zeta'), pod('beta')], count: { kind: 'exact', value: '4' } });
    rerender({});

    expect(names(result.current.rows)).toEqual(['alpha', 'beta', 'mid', 'zeta']);
    expect(result.current).toMatchObject({ loaded: 4, complete: true, count: { kind: 'exact', value: '4' } });
    expect(result.current.rows.find((row) => row.name === 'alpha')).toBe(before.find((row) => row.name === 'alpha'));
  });

  it('keeps the order of the first set while it is provisional, whatever else the page says', () => {
    const page = [pod('zeta'), pod('alpha'), pod('mid')];
    answer({ page });
    const { result, rerender } = render();
    const first = result.current.rows;

    answer({ page, fetching: true });
    rerender({});

    expect(result.current.rows).toBe(first);
  });

  it('re-sorts the rows it holds when the user changes the sort, and only then', () => {
    answer({ page: [pod('zeta'), pod('alpha'), pod('mid')] });
    const { result, rerender } = render({ id: 'name', direction: 'asc' });

    rerender({ sort: { id: 'name', direction: 'desc' } });

    expect(names(result.current.rows)).toEqual(['zeta', 'mid', 'alpha']);
  });

  it('sorts the complete set once it arrives, and follows the sort while it is live', () => {
    answer({ page: [pod('b')], collection: [pod('b'), pod('d')] });
    const { result, rerender } = render();
    expect(names(result.current.rows)).toEqual(['b', 'd']);

    answer({ collection: [pod('b'), pod('d'), pod('a'), pod('c')] });
    rerender({});

    expect(names(result.current.rows)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives the same rows array while nothing changed, so an unrelated update re-renders nothing', () => {
    const collection = [pod('a'), pod('b')];
    answer({ collection });
    const { result, rerender } = render();
    const rows = result.current.rows;

    answer({ collection, live: true });
    rerender({});

    expect(result.current.rows).toBe(rows);
  });

  it('counts a complete set by its records', () => {
    answer({ collection: [pod('a'), pod('b')] });

    expect(render().result.current.count).toEqual({ kind: 'exact', value: '2' });
  });

  it('does not trust the count of the source view: it is not kept live (captured on the real host: after a Pod was added the source still said 5025 with 5026 rows held)', () => {
    answer({ collection: [pod('a'), pod('b'), pod('c')], count: { kind: 'exact', value: '2' } });

    expect(render().result.current.count).toEqual({ kind: 'exact', value: '3' });
  });
});

// What the sidebar draws for a kind whose list is open is what the list knows (Q2): the count its first page says it holds, until the whole set is here, and then the number of its rows. The first is
// the page's `sourcePage.count`, which the plugin's backend sets (Q1: exact when the page ends the read, an estimate when more follows, unknown otherwise).
describe('the count of the first page, for the sidebar', () => {
  it('is what the first page says it holds while the set is not complete: an exact count, an estimate or an unknown one', () => {
    for (const pageCount of [{ kind: 'exact', value: '40' }, { kind: 'estimate', value: '5025' }, { kind: 'unknown' }]) {
      answer({ page: [pod('a')], pageCount });

      expect(render().result.current.firstCount).toEqual(pageCount);
      cleanup();
    }
  });

  it('is nothing before the first page has arrived', () => {
    answer();

    expect(render().result.current.firstCount).toBeUndefined();
  });

  it('is nothing once the collection is complete: the first page is not read any more, and the count of the set is its rows', () => {
    answer({ page: [pod('a')], pageCount: { kind: 'estimate', value: '5025' }, collection: [pod('a'), pod('b')] });

    const { result } = render();

    expect(result.current.firstCount).toBeUndefined();
    expect(result.current.count).toEqual({ kind: 'exact', value: '2' });
  });

  it('is nothing for a connection that is not connected, whatever the hooks still hold: an old count never speaks for a connection the runtime has replaced', () => {
    answer({ phase: 'disconnected', page: [pod('a')], pageCount: { kind: 'exact', value: '1' } });

    expect(render().result.current.firstCount).toBeUndefined();
  });

  it('leaves the count of the footer as it was: it counts the rows it holds, and says how many are loaded while the set is not complete', () => {
    answer({ page: [pod('a'), pod('b')], pageCount: { kind: 'estimate', value: '5025' } });

    expect(render().result.current.count).toEqual({ kind: 'unknown', loaded: '2' });
  });
});

// Whether the kind lives in a namespace is the catalog's word (the namespace is, or is not, among the type's query dimensions): the list's words for a refusal name the namespaces a read covers, or the cluster.
describe('whether the kind is namespaced, from the catalog', () => {
  it('is true for a type that has the namespace among its query dimensions', () => {
    answer({ types: [{ type: 'k8s:/pods', namespaced: true }] });

    expect(render().result.current.namespaced).toBe(true);
  });

  it('is false for a type that has none, as a Node does', () => {
    answer({ types: [{ type: 'k8s:/nodes', operations: ['enumerate'], namespaced: false }] });

    const { result } = renderHook(() => useKindRows(nodeDefinition, { connectionID: 'kind-a' }));

    expect(result.current.namespaced).toBe(false);
  });

  it('is not known until the catalog has answered, and not known for a cluster that does not serve the type', () => {
    answer({ catalogError: { type: 'omniview:internal', title: 'x', status: 500, detail: 'y' }, target: false });
    expect(render().result.current.namespaced).toBeUndefined();
    cleanup();

    answer({ types: [{ type: 'k8s:apps/deployments' }], target: false });
    expect(render().result.current.namespaced).toBeUndefined();
  });
});

describe('the states', () => {
  it('shows no row of a connection that is not connected, whatever the hooks still hold', () => {
    answer({ phase: 'disconnected', collection: [pod('a')], page: [pod('a')] });

    const { result } = render();

    expect(result.current).toMatchObject({ state: { kind: 'disconnected' }, rows: [], loaded: 0, complete: false });
  });

  it('is loading until the first rows arrive, then empty only for a complete empty set', () => {
    answer();
    expect(render().result.current.state).toEqual({ kind: 'loading' });

    cleanup();
    answer({ collection: [] });
    expect(render().result.current.state).toEqual({ kind: 'empty' });
  });

  it('files a failed read as denied when no row came, and keeps the rows when they did', () => {
    const forbidden = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };

    answer({ collectionError: forbidden });
    expect(render().result.current).toMatchObject({ state: { kind: 'denied' }, rows: [], failure: undefined });

    cleanup();
    answer({ collectionError: forbidden, page: [pod('a'), pod('b')] });
    expect(render().result.current).toMatchObject({ state: { kind: 'loaded' }, loaded: 2, failure: { kind: 'denied' } });
  });

  it('files a catalog that fails, and a cluster that does not serve Pods', () => {
    answer({ catalogError: { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'y' }, target: false });
    expect(render().result.current.state).toMatchObject({ kind: 'denied' });

    cleanup();
    answer({ types: [{ type: 'k8s:apps/deployments' }], target: false });
    expect(render().result.current.state).toEqual({ kind: 'unsupported' });
  });

  it('reports a live source, and a refresh that is running on a complete set', () => {
    answer({ collection: [pod('a')], live: true, fetching: true });

    const { result } = render();

    expect(result.current).toMatchObject({ live: true, refreshing: true });
  });

  it('is not refreshing while the first set is still loading', () => {
    answer({ page: [pod('a')], fetching: true });

    expect(render().result.current.refreshing).toBe(false);
  });
});

describe('the commands: explicit, and each does one thing', () => {
  it('connect starts the connection; nothing starts it by itself', async () => {
    answer({ phase: 'disconnected' });
    const { result } = render();
    expect(connect).not.toHaveBeenCalled();

    await act(async () => result.current.connect());

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('retry checks the connection again when it is not connected', async () => {
    answer({ phase: 'error', message: 'resource operation failed' });
    const { result } = render();

    await act(async () => result.current.retry());

    expect(retry).toHaveBeenCalledTimes(1);
    expect(refetchCollection).not.toHaveBeenCalled();
  });

  it('retry asks again for what failed: the catalog, then the target, then the collection', async () => {
    const broken = { type: 'omniview:internal', title: 'x', status: 500, detail: 'y' };

    answer({ catalogError: broken });
    const catalog = render();
    await act(async () => catalog.result.current.retry());
    expect(refetchCatalog).toHaveBeenCalledTimes(1);
    cleanup();

    answer({ targetError: broken });
    const targeted = render();
    await act(async () => targeted.result.current.retry());
    expect(refetchTarget).toHaveBeenCalledTimes(1);
    cleanup();

    answer({ collectionError: broken });
    const collected = render();
    await act(async () => collected.result.current.retry());
    expect(refetchCollection).toHaveBeenCalledTimes(1);
  });

  it('refresh refreshes the collection, and a failure is the state, not an exception', async () => {
    refetchCollection.mockRejectedValueOnce(new Error('refresh failed'));
    answer({ collection: [pod('a')] });
    const { result } = render();

    await act(async () => result.current.refresh());

    expect(refetchCollection).toHaveBeenCalledTimes(1);
  });
});

// The data-layer items of docs/ui-next/optimisations.md that this hook touches (2.1, 11.2). Each is a guard the inventory asks for.
describe('must not regress: the data layer (optimisations.md MNR-D1, D3, D5, D6)', () => {
  it('MNR-D1: one source view, the collection; the first page is a finite read, not a second view', () => {
    answer({ page: [pod('a')] });

    render();

    expect(resources.mock.calls.filter(([options]) => options.collection === true)).toHaveLength(1);
    expect(resources.mock.calls.filter(([options]) => options.collection !== true)).toHaveLength(1);
  });

  it('MNR-D5: every page request asks for at most 256 records, and for no tiny page', () => {
    answer({ page: [pod('a')] });

    render();

    for (const [options] of resources.mock.calls) {
      const pageSize = options.request?.request.pageSize ?? 0;
      expect(pageSize).toBeLessThanOrEqual(256);
      expect(pageSize).toBeGreaterThanOrEqual(64);
    }
  });

  it('MNR-D3: the order of the rows does not depend on the order the host delivers them in', () => {
    const names = ['pod-10', 'pod-2', 'alpha', 'pod-1', 'Zeta', 'mid'];
    const records = names.map((name) => pod(name));
    const shuffled = [4, 0, 5, 2, 1, 3].map((index) => records[index]);

    answer({ collection: records });
    const sorted = render().result.current.rows.map((row) => row.key);
    cleanup();
    answer({ collection: shuffled });

    expect(render().result.current.rows.map((row) => row.key)).toEqual(sorted);
  });

  it('MNR-D3: a connection that leaves `connected` clears the rows: nothing is applied across a generation', () => {
    answer({ collection: [pod('a'), pod('b')] });
    const { result, rerender } = render();
    expect(result.current.loaded).toBe(2);

    answer({ phase: 'checking', collection: [pod('a'), pod('b')] });
    rerender({});

    expect(result.current).toMatchObject({ rows: [], loaded: 0, complete: false, state: { kind: 'connecting' } });
  });

  it('MNR-D6: a failed read is shown once and never asked for again by the hook', () => {
    const forbidden = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };
    answer({ collectionError: forbidden });

    const { rerender } = render();
    rerender({});
    rerender({});

    for (const refetch of [refetchCollection, refetchCatalog, refetchTarget, retry, connect]) {
      expect(refetch).not.toHaveBeenCalled();
    }
  });
});

// The namespaces a list is read in (SC1). A list reads the namespaces the person chose: a kind that lives in a namespace is read with them as the scope of its target, up to the cap; a kind that lives in none is never given a namespace, which the backend
// refuses; above the cap one source reads every namespace and the page keeps the rows of the namespaces chosen, so that what it counts is what it shows.
describe('the namespaces the list is read in', () => {
  const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });
  const named = (count: number) => Array.from({ length: count }, (_, index) => `ns-${String(index)}`);
  const renderIn = (scope: NamespaceScope | undefined) =>
    renderHook((props: { readonly scope: NamespaceScope | undefined }) => useKindRows(podDefinition, { connectionID: 'kind-a', ...props }), { initialProps: { scope } });
  const asked = () => resolvedTarget.mock.calls.map(([options]) => options).filter((options) => options.enabled === true);
  const namespacesAsked = () => asked().map((options) => JSON.stringify(options.scope));
  const constraint = (...values: readonly string[]) => JSON.stringify([{ dimension: 'namespace', match: 'oneOf', values }]);

  it('reads every namespace when it is given no scope, as it did: the target is asked for with no constraint', () => {
    answer();

    renderIn(undefined);

    expect(asked().length).toBeGreaterThan(0);
    expect(asked().every((options) => options.scope === undefined)).toBe(true);
  });

  it('reads every namespace when every namespace is chosen', () => {
    answer();

    renderIn(ALL_NAMESPACES);

    expect(asked().length).toBeGreaterThan(0);
    expect(asked().every((options) => options.scope === undefined)).toBe(true);
  });

  it('puts the namespaces chosen, sorted and each once, on the target of a kind that lives in a namespace', () => {
    answer();

    renderIn(oneOf('b', 'a', 'b'));

    expect(asked().length).toBeGreaterThan(0);
    expect(new Set(namespacesAsked())).toEqual(new Set([constraint('a', 'b')]));
  });

  it('puts nothing on the target of a kind that lives in no namespace, whatever is chosen: the backend refuses a namespace for it', () => {
    answer({ types: [{ type: nodeDefinition.type, operations: ['enumerate'], namespaced: false }] });

    for (const scope of [oneOf('a'), oneOf('a', 'b'), oneOf(...named(MAX_NAMESPACE_READS + 1))]) {
      resolvedTarget.mockClear();
      renderHook(() => useKindRows(nodeDefinition, { connectionID: 'kind-a', scope }));

      expect(asked().length).toBeGreaterThan(0);
      expect(asked().every((options) => options.type === nodeDefinition.type && options.scope === undefined)).toBe(true);
      cleanup();
    }
  });

  it('holds one scope array for one choice: a render, and a new object that says the same choice, ask the runtime for the same array', () => {
    answer();
    const { rerender } = renderIn(oneOf('b', 'a'));

    rerender({ scope: oneOf('b', 'a') });
    rerender({ scope: oneOf('a', 'b', 'a') });

    const scopes = asked().map((options) => options.scope);
    expect(scopes.length).toBeGreaterThanOrEqual(3);
    expect(scopes[0]).toBeDefined();
    for (const scope of scopes) {
      expect(scope).toBe(scopes[0]);
    }
  });

  it('asks for the new constraint when the choice changes, and for none when it goes back to every namespace', () => {
    answer();
    const { rerender } = renderIn(oneOf('a'));

    rerender({ scope: oneOf('a', 'b') });
    expect(namespacesAsked().at(-1)).toBe(constraint('a', 'b'));

    rerender({ scope: ALL_NAMESPACES });
    expect(asked().at(-1)?.scope).toBeUndefined();
  });

  describe('above the cap, which is the one source of every namespace', () => {
    const above = named(MAX_NAMESPACE_READS + 1);
    const chosenPod = (name: string) => pod(name, above[3] ?? '');
    const elsewhere = (name: string) => pod(name, 'elsewhere');

    it('reads every namespace through its one source: the target is asked for with no constraint', () => {
      answer({ collection: [chosenPod('a')] });

      renderIn(oneOf(...above));

      expect(asked().length).toBeGreaterThan(0);
      expect(asked().every((options) => options.scope === undefined)).toBe(true);
    });

    it('keeps the rows of the namespaces chosen of the complete set, and no others', () => {
      answer({ collection: [pod('a', above[0] ?? ''), elsewhere('x'), pod('b', above[MAX_NAMESPACE_READS] ?? ''), chosenPod('c'), elsewhere('y')] });

      const { result } = renderIn(oneOf(...above));

      expect(names(result.current.rows)).toEqual(['a', 'b', 'c']);
    });

    it('keeps the rows of the namespaces chosen of the first page too, before the collection is here', () => {
      answer({ page: [chosenPod('a'), elsewhere('x'), chosenPod('b')] });

      const { result } = renderIn(oneOf(...above));

      expect(names(result.current.rows)).toEqual(['a', 'b']);
    });

    it('counts what it keeps: how many are loaded, and the exact count of a complete set', () => {
      answer({ collection: [chosenPod('a'), elsewhere('x'), chosenPod('b'), elsewhere('y'), elsewhere('z')] });

      const { result } = renderIn(oneOf(...above));

      expect(result.current).toMatchObject({ loaded: 2, complete: true, count: { kind: 'exact', value: '2' } });
    });

    it('says no count of the first page: it is the count of every namespace, which is not the count of the rows it keeps', () => {
      answer({ page: [chosenPod('a'), elsewhere('x'), elsewhere('y')], pageCount: { kind: 'exact', value: '3' } });

      const { result } = renderIn(oneOf(...above));

      expect(result.current.firstCount).toBeUndefined();
      expect(result.current).toMatchObject({ loaded: 1, complete: false, count: { kind: 'unknown', loaded: '1' } });
    });

    it('keeps no row of a set that has none of the namespaces chosen, and says the set is complete and empty', () => {
      answer({ collection: [elsewhere('x'), elsewhere('y')] });

      const { result } = renderIn(oneOf(...above));

      expect(result.current).toMatchObject({ rows: [], loaded: 0, complete: true, count: { kind: 'exact', value: '0' }, state: { kind: 'empty' } });
    });

    it('keeps the same rows while nothing it depends on changes, however often it renders, and keeps the rows of the new choice when the choice changes', () => {
      const wide = named(MAX_NAMESPACE_READS + 3);
      answer({ collection: [pod('a', 'ns-3'), elsewhere('x'), pod('b', 'ns-7')] });
      const { result, rerender } = renderIn(oneOf(...wide));
      const rows = result.current.rows;

      rerender({ scope: oneOf(...wide) });
      expect(result.current.rows).toBe(rows);

      rerender({ scope: oneOf(...wide.filter((namespace) => namespace !== 'ns-3')) });
      expect(names(result.current.rows)).toEqual(['b']);
    });

    it('keeps every row of a kind that lives in no namespace: a Node has none to be kept by', () => {
      answer({ types: [{ type: nodeDefinition.type, operations: ['enumerate'], namespaced: false }], collection: [hostRecord({ metadata: { name: 'n1' } }, 'row:n1', nodeDefinition.type), hostRecord({ metadata: { name: 'n2' } }, 'row:n2', nodeDefinition.type)] });

      const { result } = renderHook(() => useKindRows(nodeDefinition, { connectionID: 'kind-a', scope: oneOf(...above) }));

      expect(result.current.rows.map((row) => row.name)).toEqual(['n1', 'n2']);
      expect(result.current.count).toEqual({ kind: 'exact', value: '2' });
    });
  });

  it('hands the choice to the backend at the cap itself, and keeps every row it is given: the backend did the choosing', () => {
    const atTheCap = named(MAX_NAMESPACE_READS);
    answer({ collection: [pod('a', atTheCap[0] ?? ''), pod('x', 'elsewhere')], page: [pod('a', atTheCap[0] ?? '')], pageCount: { kind: 'exact', value: '1' } });

    const { result } = renderIn(oneOf(...atTheCap));

    expect(new Set(namespacesAsked())).toEqual(new Set([constraint(...atTheCap)]));
    expect(names(result.current.rows)).toEqual(['a', 'x']);
  });

  it('says the first page\'s count when it reads the namespaces chosen: that page is of them', () => {
    answer({ page: [pod('a', 'ns-1')], pageCount: { kind: 'exact', value: '1' } });

    const { result } = renderIn(oneOf('ns-1', 'ns-2'));

    expect(result.current.firstCount).toEqual({ kind: 'exact', value: '1' });
  });

  // optimisations.md MNR-D1 / T-22: a page reads through the old table's arguments with ONE collection observer, and a choice of namespaces does not add a source to it: a few namespaces are one source that follows them, and above the cap one source of every namespace.
  it.each<[string, NamespaceScope]>([
    ['every namespace', ALL_NAMESPACES],
    ['a few namespaces', oneOf('ns-1', 'ns-2')],
    ['more namespaces than the cap', oneOf(...named(MAX_NAMESPACE_READS + 1))],
  ])('keeps one collection observer and one first page for the page, with the old table\'s arguments, when %s are chosen', (_name, scope) => {
    answer({ page: [pod('a', 'ns-1')] });

    renderIn(scope);

    const collections = resources.mock.calls.map(([options]) => options).filter((options) => options.collection === true);
    const pages = resources.mock.calls.map(([options]) => options).filter((options) => options.collection === false);
    expect(collections).toHaveLength(1);
    expect(pages).toHaveLength(1);
    expect(collections[0]).toEqual({ pluginID: 'kubernetes', request, collection: true, live: true });
    expect(pages[0]).toEqual({ pluginID: 'kubernetes', request, collection: false });
    expect(request.request.pageSize).toBe(256);
  });

  // What the page says it read (`KindView.read`) is what the words of a refusal name: the namespaces chosen up to the cap, and every namespace when none is chosen, when the page reads them all to keep the rows of a few, and for a kind that lives in none.
  it.each<[string, NamespaceScope | undefined, NamespaceScope]>([
    ['none is chosen', undefined, ALL_NAMESPACES],
    ['every namespace is chosen', ALL_NAMESPACES, ALL_NAMESPACES],
    ['a few are chosen: sorted and each once', oneOf('b', 'a', 'b'), oneOf('a', 'b')],
    ['the cap is chosen', oneOf(...named(MAX_NAMESPACE_READS)), oneOf(...named(MAX_NAMESPACE_READS))],
    ['more than the cap are chosen: every namespace is read, to keep the rows of a few', oneOf(...named(MAX_NAMESPACE_READS + 1)), ALL_NAMESPACES],
  ])('says it read what the plan reads when %s', (_name, scope, read) => {
    answer();

    expect(renderIn(scope).result.current.read).toEqual(read);
  });

  it('says it read every namespace for a kind that lives in none, whatever is chosen', () => {
    answer({ types: [{ type: nodeDefinition.type, operations: ['enumerate'], namespaced: false }] });

    const { result } = renderHook(() => useKindRows(nodeDefinition, { connectionID: 'kind-a', scope: oneOf('a', 'b') }));

    expect(result.current.read).toEqual(ALL_NAMESPACES);
  });
});
