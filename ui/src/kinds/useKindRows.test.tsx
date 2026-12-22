import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from '../sidebar/scope';
import { dataStates, failureState } from '../sidebar/testing';

import type { KindSort } from './definition';
import { deploymentDefinition } from './deployments/definition';
import type { DeploymentRow } from './deployments/row';
import { listDefinition } from './list';
import { nodeDefinition } from './nodes/definition';
import { podDefinition } from './pods/definition';
import type { PodRow } from './pods/row';
import { kindFilterListSource } from './source';
import { hostRecord } from './testing';
import { useKindPage } from './useKindPage';
import { useKindRows, useKindSource, type KindView } from './useKindRows';

import { detailTarget } from './index';

// `useKindRows` is the seam: it must drive the same fenced read chain the old screens use (catalog -> resolved target), and read the collection through one `resources` binding that asks the host for the early first page
// (`first: 'page'`) of the snapshot it is reading: the runtime's `useBinding` is the fake, and tells what the host tells (docs/views/MIGRATING.md, "The early first page").
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    extensionRootOf: vi.fn(),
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
const extensionRoot = vi.mocked(runtime.extensionRootOf);

const target = { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type: 'k8s:/pods', scope: [], representation: 'kubernetes.object.v1/v1' };
/** What the list asks the host for: the type and the namespaces, never a provider or an authority, and the early first page. */
const binding = { source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:/pods', first: 'page' };

const pod = (name: string, namespace = 'checkout', phase = 'Running') => {
  const record = hostRecord({ metadata: { name, namespace }, status: { phase } }, `row:${namespace}/${name}`);
  record.route = target.route;
  record.record.reference.address.authority = target.authority;
  return record;
};
const onTarget = (record: HostRecord, targetId: string, authority = target.authority): HostRecord => ({
  ...record, targetId,
  record: { ...record.record, reference: { ...record.record.reference, address: { ...record.record.reference.address, authority } } },
});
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
  readonly targetAdmission?: string;
  readonly targetAuthority?: string;
  readonly targetScope?: runtime.QueryScope;
  readonly catalogRevision?: string;
  /** The snapshot: records once it is ready, which the host tells with the state `ready`. */
  readonly collection?: readonly HostRecord[];
  /** When the host confirmed the snapshot (`DataState.asOf`). */
  readonly viewGeneration?: string;
  /** The host's name for the snapshot (`BindingResult.publication`), told while it is ready; by default another for each time it was confirmed at, and `null` where nothing vouches for the rows since a snapshot was lost. */
  readonly publication?: string | null;
  /** False: the rows are held while the snapshot is awaited again (`loading`, over the rows). */
  readonly readableSnapshot?: boolean;
  /** What the snapshot says of the set it is a part of. The plugin's lists enumerate to the end (`EnumerationExhausted`), and so does a snapshot here unless a test says otherwise. */
  readonly enumeration?: 'unknown' | 'partial' | 'exhausted';
  /** What the read failed with, beside the rows the view holds (a denial clears them, as the host does). */
  readonly collectionError?: unknown;
  /** What the source says of itself, for the states that carry no rows of their own: `failed` (with its error), `closed`, and a source that opens, snapshots or resets again. */
  readonly source?: Record<string, unknown> | null;
  readonly live?: boolean;
  readonly syncing?: boolean;
  readonly deleteScope?: runtime.QueryScope;
  /** The early first page: the rows the host tells before the snapshot (`first: 'page'`), which `loading`, `stale` and `partial` say are some of the set. */
  readonly page?: readonly HostRecord[];
  /** The source offered more than the page holds (`truncated: 'limit'`). */
  readonly nextCursor?: string;
  readonly pageError?: unknown;
};

const podType = { type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] };

const COVERAGE = { exhausted: 'complete', partial: 'partial', unknown: 'unknown' } as const;

const dimension = (name: string) => ({ name, allowEmpty: false });

function answer({
  phase = 'connected', message, types = [podType], catalogError = null,
  target: targetReady = true, targetError = null, targetAdmission = 'target-1', targetAuthority = target.authority, targetScope = target.scope, catalogRevision = 'epoch-a/catalog',
  collection, viewGeneration = '2026-12-20T10:00:01.000Z', publication = `publication:${viewGeneration}`, readableSnapshot = true, enumeration = 'exhausted', collectionError = null,
  source, live = false, syncing = false, deleteScope = [],
  page, nextCursor, pageError = null,
}: Answer = {}) {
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
  const admittedTarget = { ...target, type: types[0]?.type ?? target.type, authority: targetAuthority, scope: targetScope };
  resolvedTarget.mockReturnValue({ data: targetReady ? { targetId: targetAdmission, target: admittedTarget, catalogRevision } : undefined, error: targetError, refetch: refetchTarget } as never);
  // What the host tells the reader of the binding (`DataState`): the words of one table, by what the source says.
  const failing = [collectionError, source?.state === 'failed' ? source.error : null, pageError].find((error) => error !== null && error !== undefined);
  const resyncing = syncing || !readableSnapshot || ['opening', 'snapshotting', 'resetRequired'].includes(String(source?.state));
  let held: readonly HostRecord[] = collection ?? page ?? [];
  let state: runtime.DataState;
  if (failing !== undefined) {
    state = failureState(failing, collection === undefined ? undefined : viewGeneration);
    // A denial is withdrawn with its rows, as the host withdraws them.
    if (state.phase === 'denied') held = [];
  } else if (source?.state === 'closed') {
    state = dataStates.idle();
    held = [];
  } else if (collection !== undefined) {
    state = resyncing ? dataStates.resync(viewGeneration) : dataStates.ready({ coverage: COVERAGE[enumeration], live, asOf: viewGeneration });
  } else if (page !== undefined) {
    // A reset that leaves the page in place tells `loading` with unknown coverage over its rows, which is what a snapshot that is read again says too.
    state = syncing ? dataStates.resync(viewGeneration) : dataStates.page(nextCursor !== undefined);
  } else {
    state = dataStates.loading();
  }

  bindings.mockImplementation(((requested: unknown) => requested === undefined
    ? { data: undefined, state: dataStates.idle(), refresh: refetchCollection }
    : { data: held, state, publication: state.phase === 'ready' ? publication ?? undefined : undefined, refresh: refetchCollection }) as never);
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
  it('asks the catalog, resolves the target, then reads the collection through one binding that asks for the early first page', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] }] });

    render();

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: 'k8s:/pods', enabled: true });
    expect(bindings).toHaveBeenCalledWith(binding);
    // One read: the early first page is the head of the snapshot that read brings, never a second read of 256 beside it.
    expect(new Set(bindings.mock.calls.map(([asked]) => JSON.stringify(asked)))).toEqual(new Set([JSON.stringify(binding)]));
  });

  it('names no provider, no authority and no update mode: the host resolves the target and follows the source where the plugin can', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate'] }] });

    render();

    expect(bindings).toHaveBeenCalledWith(binding);
    expect(Object.keys(bindings.mock.lastCall?.[0] ?? {}).sort()).toEqual(['connection', 'first', 'plugin', 'source', 'type']);
  });

  it('reads nothing until the catalog lists the Pod type: a type that is not served has no binding', () => {
    answer({ types: [{ type: 'k8s:apps/deployments', operations: ['enumerate'] }], target: false });

    render();

    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ type: 'k8s:/pods', enabled: false }));
    for (const call of bindings.mock.calls) {
      expect(call[0]).toBeUndefined();
    }
  });

  it('reads through the plugin id it is given: the id the host installed the plugin under', () => {
    answer();

    renderHook(() => useKindRows(podDefinition, { pluginID: 'kubernetes-qa', connectionID: 'kind-a' }));

    for (const hook of [readiness, resourceTypes, resolvedTarget]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
    expect(bindings).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
    expect(bindings).not.toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes' }));
  });

  it('reads nothing while there is no connection to read: the connections are on their way, or the plugin has none', () => {
    answer({ phase: 'checking', types: [], target: false });

    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: undefined }));

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: '', enabled: false });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: '' }, enabled: false });
    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    for (const call of bindings.mock.calls) {
      expect(call[0]).toBeUndefined();
    }

    expect(result.current.rows).toEqual([]);
    expect(result.current.state).toEqual({ kind: 'connecting' });
  });

  it('asks for the same binding once the collection is complete: the snapshot replaces the page in the one read, and nothing is read in addition', () => {
    answer({ collection: [pod('a')] });

    render();

    expect(new Set(bindings.mock.calls.map(([asked]) => JSON.stringify(asked)))).toEqual(new Set([JSON.stringify(binding)]));
  });
});

describe('useKindSource: the read chain on its own', () => {
  const source = () => renderHook(() => useKindSource(podDefinition, { connectionID: 'kind-a' }));

  it('asks the runtime the same questions as the list does, so that both name the same keys', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] }] });
    render();
    const listCalls = [readiness.mock.lastCall, resourceTypes.mock.lastCall, resolvedTarget.mock.lastCall, bindings.mock.lastCall];
    vi.clearAllMocks();

    source();

    expect([readiness.mock.lastCall, resourceTypes.mock.lastCall, resolvedTarget.mock.lastCall, bindings.mock.lastCall]).toEqual(listCalls);
  });

  it('says what it read, and never connects, retries or refetches by itself', () => {
    answer({ collection: [pod('a')], viewGeneration: 'G0', live: true });

    const { result } = source();

    expect(result.current).toMatchObject({ readiness: { phase: 'connected' }, served: { type: 'k8s:/pods' }, namespaced: true, binding });
    expect(result.current.admission?.targetId).toBe('target-1');
    expect(result.current.collection.data).toHaveLength(1);
    expect(result.current.collection.state).toMatchObject({ phase: 'ready', freshness: 'live' });
    expect(connect).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(refetchCollection).not.toHaveBeenCalled();
    expect(refetchTarget).not.toHaveBeenCalled();
  });

  it('asks nothing of the runtime without a connection', () => {
    answer();

    renderHook(() => useKindSource(podDefinition, { connectionID: undefined }));

    expect(readiness).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(resourceTypes).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});

describe('a remount that finds its rows retained', () => {
  const evidence = (pluginID: string) => {
    const frames: string[] = [];
    const hook = renderHook(() => {
      const view = useKindRows(podDefinition, { pluginID, connectionID: 'kind-a', filterList: true });
      frames.push(`${view.filtering.received}:${String(view.rows.length)}`);
      return view;
    });
    return { frames, ...hook };
  };

  it('draws the snapshot and its rows in its first render once the identities were digested by an earlier mount', async () => {
    answer({ collection: [pod('a'), pod('b')], viewGeneration: 'G0', enumeration: 'exhausted' });
    const first = evidence('first-frame');
    expect(first.frames[0]).toBe('none:0');
    await waitFor(() => expect(first.result.current.filtering.received).toBe('snapshot'));
    first.unmount();

    const again = evidence('first-frame');

    expect(again.frames[0]).toBe('snapshot:2');
    expect(again.result.current).toMatchObject({ complete: true, refreshing: false });
  });
});

describe('live actions on a filtered Kubernetes list', () => {
  it('offers only the displayed namespace scope even when the acquisition reads every namespace', async () => {
    const namespaces = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => `namespace-${index}`);
    const inside = pod('cart-api', namespaces[0]);
    const outside = pod('cart-api', 'elsewhere');
    inside.record.reference.incarnation = 'inside-uid';
    outside.record.reference.incarnation = 'outside-uid';
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockReturnValue(root);
    const baseline: Answer = {
      types: [{ ...podType, operations: [...podType.operations, 'action'] }],
      collection: [inside, outside],
      targetScope: [{ dimension: 'namespace', match: 'any' }, { dimension: 'name', match: 'any' }],
      viewGeneration: 'actions-wide',
      enumeration: 'exhausted',
      live: true,
    };
    answer(baseline);
    vi.mocked(runtime.useConnections).mockReturnValue({
      connections: { data: [{ id: 'kind-a', name: 'Cluster A' }], isPending: false },
    } as never);
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: false, transportAvailable: false, isLoading: false, refresh: vi.fn(async () => undefined),
    });
    const context: ContextV1 = {
      plugin: 'kubernetes-actions-wide',
      route: { page: 'pods', connection: 'kind-a', params: {} },
      scope: [{ dimension: 'namespace', match: 'oneOf', values: namespaces }],
    };
    const { result, rerender } = renderHook((ctx: ContextV1) => useKindPage(podDefinition, ctx), { initialProps: context });
    await waitFor(() => expect(result.current.source.rows.map((row) => row.namespace)).toEqual([namespaces[0]]));
    const [shown] = result.current.source.rows;
    expect(result.current.record?.(shown)).toBe(inside);
    expect(result.current.record?.(podDefinition.model.row(outside))).toBeUndefined();
    expect(result.current.typeTarget).toEqual({
      provider: 'kubernetes', authority: target.authority, type: podDefinition.type,
      scope: [{ dimension: 'namespace', match: 'oneOf', values: namespaces }, { dimension: 'name', match: 'any' }],
    });

    const newScope = [...namespaces.slice(1), 'elsewhere'].sort();
    rerender({ ...context, scope: [{ dimension: 'namespace', match: 'oneOf', values: newScope }] });
    await waitFor(() => expect(result.current.source.rows.map((row) => row.namespace)).toEqual(['elsewhere']));
    expect(result.current.record?.(shown)).toBeUndefined();
    expect(result.current.record?.(result.current.source.rows[0])).toBe(outside);
    expect(result.current.typeTarget?.scope).toEqual([
      { dimension: 'namespace', match: 'oneOf', values: newScope }, { dimension: 'name', match: 'any' },
    ]);

    rerender({ ...context, route: { ...context.route, connection: 'removed' } });
    expect(result.current.typeTarget).toBeUndefined();
    expect(result.current.record?.(shown)).toBeUndefined();
  });

  it('has no type to act on while refreshing, and no record to act on once its live witness is revoked', async () => {
    const original = pod('cart-api');
    original.record.reference.incarnation = 'first-uid';
    const replacement = pod('cart-api');
    replacement.record.reference.incarnation = 'second-uid';
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockReturnValue(root);
    const baseline: Answer = {
      types: [{ ...podType, operations: [...podType.operations, 'action'] }],
      collection: [original],
      viewGeneration: 'actions-live',
      enumeration: 'exhausted',
      live: true,
    };
    answer(baseline);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, {
      pluginID: 'kubernetes-actions-live', connectionID: 'kind-a', filterList: true, allowActions: true,
    }));
    await waitFor(() => expect(result.current.rows[0]?.name).toBe('cart-api'));
    const [shown] = result.current.rows;
    expect(result.current.record?.(shown)).toBe(original);

    // A refresh: the snapshot is awaited again over the rows, which the host says is `loading`.
    answer({ ...baseline, syncing: true });
    rerender();
    expect(result.current.rows[0]).toBe(shown);
    expect(result.current.typeTarget).toBeUndefined();
    // The host acts on no row of a page that has no type to act on, and the row keeps the record its selection identity is read from.
    expect(result.current.record?.(shown)).toBe(original);

    answer({ ...baseline, collection: [replacement], viewGeneration: 'actions-live-2' });
    rerender();
    await waitFor(() => expect(result.current.rows[0]?.resourceReference?.incarnation).toBe('second-uid'));
    const [latest] = result.current.rows;
    expect(result.current.record?.(shown)).toBeUndefined();
    expect(result.current.record?.(latest)).toBe(replacement);

    extensionRoot.mockReturnValue(undefined);
    expect(result.current.rows[0]).toBe(latest);
    expect(result.current.record?.(latest)).toBeUndefined();
  });

  it('offers Delete but no action on a finished source, and both on a following one', async () => {
    const checkout = pod('cart-api');
    checkout.record.reference.incarnation = 'first-uid';
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    // A source that is not followed is finished, and has no witness to give.
    const baseline: Answer = {
      types: [{ ...podType, operations: ['enumerate', 'action', 'delete'] }],
      collection: [checkout],
      viewGeneration: 'actions-finished',
      enumeration: 'exhausted',
    };
    answer(baseline);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, {
      pluginID: 'kubernetes-actions-finished', connectionID: 'kind-a', filterList: true, allowActions: true, allowDelete: true,
    }));
    await waitFor(() => expect(result.current.rows[0]?.name).toBe('cart-api'));
    const [shown] = result.current.rows;
    // Without the live witness the host has no type to act on, so row and bulk actions are refused; Delete is built from the displayed record.
    expect(result.current.typeTarget).toBeUndefined();
    expect(result.current.record?.(shown)).toBe(checkout);
    expect(result.current.delete).toBeDefined();
    expect(result.current.delete === true || result.current.delete?.(shown)).toBe(true);

    extensionRoot.mockReturnValue(root);
    answer({ ...baseline, types: [{ ...podType, operations: [...podType.operations, 'action', 'delete'] }], live: true });
    rerender();
    expect(result.current.typeTarget).toBeDefined();
    expect(result.current.record?.(shown)).toBe(checkout);
    expect(result.current.delete === true || result.current.delete?.(shown)).toBe(true);
  });
});

describe('Delete on the list', () => {
  const deletable = { ...podType, operations: [...podType.operations, 'delete'] };
  // The host follows these Pods: it publishes a witness for each member it holds, which a test takes back where it says that a source stopped vouching for one.
  beforeEach(() => {
    extensionRoot.mockReturnValue(Object.freeze({}) as runtime.ExtensionRootV1);
  });
  /** The record the host builds a row's Delete target from (`ListPageViewV1.record`), for a row the page accepts (`ListPageViewV1.delete`) and for no other. */
  function deleting<TRow>(
    view: { readonly record?: ((row: TRow) => HostRecord | undefined) | undefined; readonly delete?: true | ((row: TRow) => boolean) | undefined },
    row: TRow,
  ): HostRecord | undefined {
    const accepted = view.delete === true || (typeof view.delete === 'function' && view.delete(row));
    return accepted ? view.record?.(row) : undefined;
  }
  const observed = (namespace: string, uid: string, revision: string) => {
    const record = pod('cart-api', namespace);
    record.record.reference.incarnation = uid;
    record.record.sourceRevision = revision;
    return record;
  };

  it('resolves each selected row by its sampled v2 identity, even when both names match', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const monitoring = observed('monitoring', 'pod:monitoring', 'native:102');
    const types = [deletable];

    answer({ types, collection: [checkout, monitoring] });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const records = () => Object.fromEntries(result.current.rows.map((row) => [row.namespace, deleting(result.current, row)]));
    const original = result.current.rows.find((row) => row.namespace === 'checkout');
    if (original === undefined) throw new Error('Missing checkout Pod');
    const sampled = records();
    expect(sampled.checkout).toBe(checkout);
    expect(sampled.monitoring).toBe(monitoring);

    const replacement = observed('checkout', 'pod:replacement', 'native:103');
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockImplementation((host) => host === replacement || host === monitoring ? root : undefined);
    answer({ types, collection: [replacement, monitoring], live: true });
    rerender();
    expect(deleting(result.current, original)).toBeUndefined();
    const latest = records();
    expect(latest.checkout).toBe(replacement);
    expect(latest.monitoring).toBe(monitoring);

    // A sequence gap can revoke the witnesses before the React source publishes again.
    extensionRoot.mockReturnValue(undefined);
    expect(records()).toStrictEqual({ checkout: undefined, monitoring: undefined });
  });

  it('does not resolve a row from an older snapshot even when its UID and key still match', () => {
    const first = observed('checkout', 'pod:checkout', 'native:91');
    const next = observed('checkout', 'pod:checkout', 'native:92');
    const types = [deletable];
    answer({ types, collection: [first] });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const [previous] = result.current.rows;

    // Another revision of the object is other evidence: the row that was made of the older record is not the row of the newer one.
    answer({ types, collection: [next], viewGeneration: '2026-12-20T10:00:02.000Z' });
    rerender();
    expect(deleting(result.current, previous)).toBeUndefined();
    expect(deleting(result.current, result.current.rows[0])?.record.sourceRevision).toBe('native:92');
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
    const acquired = { types: [deletable], collection: records };
    answer(acquired);
    const { result, rerender } = renderHook(
      (allowDelete: boolean) => useKindRows(kind, { connectionID: 'kind-a', allowDelete }),
      { initialProps: false },
    );
    const tail = result.current.rows.slice(-50);
    const expected = records.slice(-50).map(record => record.record.sourceRevision);
    const revisions = () => tail.map(row => deleting(result.current, row)?.record.sourceRevision);

    rowReads = 0;
    rerender(true);
    expect(rowReads).toBe(0);
    expect(revisions()).toEqual(expected);
    expect(rowReads).toBeLessThanOrEqual(records.length);

    answer({ ...acquired, syncing: true });
    rerender(true);
    answer(acquired);
    rerender(true);
    rowReads = 0;
    expect(revisions()).toEqual(expected);
    expect(rowReads).toBe(0);
  });

  it('offers no Delete on the early first page, which is not kept current, and withdraws the page with a denial', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const initial = { types: [deletable], page: [checkout] };
    answer(initial);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const [row] = result.current.rows;
    expect(row?.name).toBe('cart-api');
    expect(deleting(result.current, row)).toBeUndefined();

    answer({ ...initial, pageError: { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, detail: 'No access' } });
    rerender();
    expect(result.current.rows).toEqual([]);
    expect(result.current.state).toMatchObject({ kind: 'denied' });
  });

  // A source that follows its cluster publishes a witness for each member it holds and takes it back when the member leaves, before it says anything else (`extensionRootOf`). What a binding says of freshness cannot tell a following source that
  // degraded from one that finished: both are `ready` and stale. So for a type the host follows Delete asks for the witness whatever the freshness says.
  it('asks a type the host follows for its live witness whatever its freshness says: a stream that degraded is ready and stale, and a member can leave it unannounced', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockReturnValue(root);
    answer({ types: [deletable], collection: [checkout], enumeration: 'exhausted', live: false });
    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const [row] = result.current.rows;
    expect(result.current.live).toBe(false);
    expect(deleting(result.current, row)).toBe(checkout);

    // The host took the member's witness back: the rows are held still, ready and stale.
    extensionRoot.mockReturnValue(undefined);
    expect(deleting(result.current, row)).toBeUndefined();
  });

  it('asks no witness of a type the host does not follow: a finished snapshot has none to give, and its rows are the last word', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    answer({ types: [{ ...podType, operations: ['enumerate', 'delete'] }], collection: [checkout], enumeration: 'exhausted' });
    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));

    expect(deleting(result.current, result.current.rows[0])).toBe(checkout);
    expect(extensionRoot).not.toHaveBeenCalled();
  });

  // The host draws the checkboxes of a list for the commands it offers, so `delete` is offered from the first rows and refuses each one until it is current. A type to act on is offered on current rows only.
  it('offers Delete from the first rows, and refuses every row and offers no type to act on while they are the early first page or are read again', async () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockReturnValue(root);
    const types = [{ ...deletable, operations: [...deletable.operations, 'action'] }];
    answer({ types, page: [checkout], nextCursor: 'more' });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', filterList: true, allowActions: true, allowDelete: true }));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    const [row] = result.current.rows;
    // The row keeps the record its selection identity is read from, and nothing is offered on it.
    expect(result.current.record?.(row)).toBe(checkout);
    expect(result.current.delete?.(row)).toBe(false);
    expect(result.current.typeTarget).toBeUndefined();

    const snapshot = { types, collection: [checkout], enumeration: 'exhausted', live: true } as const;
    answer(snapshot);
    rerender();
    expect(result.current.delete?.(row)).toBe(true);
    expect(result.current.typeTarget).toBeDefined();

    answer({ ...snapshot, syncing: true });
    rerender();
    expect(result.current.rows[0]).toBe(row);
    expect(result.current.delete?.(row)).toBe(false);
    expect(result.current.typeTarget).toBeUndefined();
  });

  it('allows Delete on a connectionless restored filter tab only for its one verified connection', async () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const readable: Answer = {
      types: [deletable],
      collection: [checkout],
      viewGeneration: 'snapshot-1',
      enumeration: 'exhausted',
    };
    answer(readable);
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: false, transportAvailable: false, isLoading: false, refresh: vi.fn(async () => undefined),
    });
    const connections = vi.mocked(runtime.useConnections);
    const know = (...ids: string[]) => {
      connections.mockReturnValue({ connections: { data: ids.map((id) => ({ id, name: id })), isPending: false } } as never);
    };
    const restored: ContextV1 = { plugin: 'kubernetes', route: { page: 'pods', params: {} }, deleteResources: vi.fn() };
    know('kind-a');
    const { result, rerender } = renderHook((ctx: ContextV1) => useKindPage(podDefinition, ctx), { initialProps: restored });
    await waitFor(() => expect(result.current.source.rows[0]?.name).toBe('cart-api'));
    const [row] = result.current.source.rows;
    expect(deleting(result.current, row)?.record.reference).toBe(checkout.record.reference);
    expect(result.current.record?.(row)).toBe(checkout);

    await act(async () => result.current.source.refresh());
    expect(refetchCollection).toHaveBeenCalledTimes(1);
    answer({ ...readable, syncing: true });
    rerender(restored);
    expect(result.current.source.rows[0]).toBe(row);
    // The rows are stale while the snapshot is read again, and a source gives `refreshing` for a readable list only.
    expect(result.current.source.refreshing).toBe(false);
    expect(deleting(result.current, row)).toBeUndefined();
    expect(result.current.record?.(row)).toBe(checkout);

    answer(readable);
    know('kind-a', 'kind-b');
    rerender(restored);
    expect(result.current.source.rows[0]).toBe(row);
    expect(result.current.delete).toBeUndefined();

    know('kind-a');
    rerender({ ...restored, route: { ...restored.route, connection: 'removed' } });
    expect(result.current.source.rows[0]).toBe(row);
    expect(result.current.delete).toBeUndefined();
  });

  it('refuses rows retained from a failed read or outside the delete capability', () => {
    const checkout = observed('checkout', 'pod:checkout', 'native:91');
    const monitoring = observed('monitoring', 'pod:monitoring', 'native:102');
    const baseline: Answer = {
      types: [deletable],
      deleteScope: [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }, { dimension: 'name', match: 'any' }],
      collection: [checkout, monitoring],
    };
    answer(baseline);
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    const hasTarget = (namespace: string) => result.current.rows.some((row) => row.namespace === namespace && deleting(result.current, row) !== undefined);
    expect(hasTarget('checkout')).toBe(true);
    expect(hasTarget('monitoring')).toBe(false);

    for (const state of [
      { syncing: true },
      { readableSnapshot: false },
      { collectionError: { type: 'omniview:connection/failed', title: 'x', status: 503, detail: 'The cluster did not answer.', code: 'UNAVAILABLE' } },
    ] satisfies Answer[]) {
      answer({ ...baseline, ...state });
      rerender();
      expect(result.current.rows.map((row) => row.namespace).sort()).toEqual(['checkout', 'monitoring']);
      // Rows that stay on screen are not acted on.
      expect(result.current.rows.map((row) => result.current.delete?.(row))).toEqual([false, false]);
      expect(hasTarget('checkout')).toBe(false);
    }

    // A denial withdraws the rows with it, as the host does: there is nothing left to delete.
    answer({ ...baseline, collectionError: { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, detail: 'No access' } });
    rerender();
    expect(result.current.rows).toEqual([]);
    expect(hasTarget('checkout')).toBe(false);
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
    answer({ types: [deletable], collection: [unknown, foreign, terminating] });
    const { result } = renderHook(() => useKindRows(podDefinition, { connectionID: 'kind-a', allowDelete: true }));
    expect(Object.fromEntries(result.current.rows.map((row) => [row.namespace, deleting(result.current, row)]))).toStrictEqual({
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
    expect(bindings).toHaveBeenCalledWith({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:apps/deployments', first: 'page' });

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

describe('filter-list source evidence', () => {
  const read = (kind = podDefinition, pluginID = 'filter-evidence') =>
    renderHook(() => kindFilterListSource(useKindRows(kind, { pluginID, connectionID: 'kind-a', filterList: true }), 'Pods'));

  it('distinguishes the first reply, partial or unknown snapshots, and exhausted enumeration', async () => {
    answer();
    const { result, rerender } = read();
    expect(result.current.filtering).toMatchObject({ received: 'none', access: 'readable', enumeration: 'unknown' });

    const first = [pod('first')];
    answer({ page: first, nextCursor: 'next', source: { state: 'snapshotting' } });
    rerender();
    await waitFor(() => expect(result.current.filtering.received).toBe('page'));
    const { contextKey } = result.current.filtering;
    expect(result.current.filtering).toEqual({ contextKey, received: 'page', access: 'readable', enumeration: 'partial' });

    for (const enumeration of ['unknown', 'partial', 'exhausted'] as const) {
      answer({ collection: first, viewGeneration: 'snapshot-1', enumeration });
      rerender();
      expect(result.current.filtering).toEqual({ contextKey, received: 'snapshot', access: 'readable', enumeration });
      expect(result.current.complete).toBe(enumeration === 'exhausted');
    }
  });

  it('does not use rows that the host does not vouch for yet, and keeps what it vouched for while the snapshot is awaited again', async () => {
    const collection = { collection: [pod('cached')], viewGeneration: 'G1', enumeration: 'exhausted' } as const;
    answer({ ...collection, viewGeneration: 'G0', readableSnapshot: false });
    const { result, rerender } = read(podDefinition, 'unattached-source');
    // Nothing has vouched for these rows yet: they are stale and are not kept on screen.
    await waitFor(() => expect(result.current.filtering.contextKey).not.toBe('pending'));
    expect(result.current.filtering).toMatchObject({ received: 'none', access: 'stale' });
    expect(result.current.rows).toEqual([]);
    expect(result.current.complete).toBe(false);

    answer(collection);
    rerender();
    expect(names(result.current.rows)).toEqual(['cached']);
    expect(result.current.filtering.access).toBe('readable');
    const readable = result.current.filtering;

    // The snapshot is awaited again: the rows were vouched for, so they stay, stale, and nothing may be done to them.
    answer({ ...collection, readableSnapshot: false });
    rerender();
    expect(result.current.filtering).toEqual({ ...readable, access: 'stale', enumeration: 'unknown' });
    expect(names(result.current.rows)).toEqual(['cached']);
    // Stale rows are never complete, and a source that failed nothing is ready beside them.
    expect(result.current).toMatchObject({ complete: false, refreshing: false, state: { kind: 'ready' } });

    // The snapshot that ends the wait is a new one: the host confirms it at a time of its own.
    answer({ ...collection, viewGeneration: 'G2' });
    rerender();
    expect(result.current.filtering).toEqual(readable);
  });

  it('restores the same authority context after re-admission, not after a native generation change', async () => {
    const page = [pod('visible')];
    answer({ page });
    const initial = read();
    await waitFor(() => expect(names(initial.result.current.rows)).toEqual(['visible']));
    const { contextKey } = initial.result.current.filtering;
    initial.unmount();

    answer({ page: [onTarget(page[0]!, 'fresh-request')], targetAdmission: 'fresh-request' });
    const { result, rerender } = read();
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    expect(result.current.filtering.contextKey).toBe(contextKey);

    answer({ page: [onTarget(page[0]!, 'replacement')], targetAdmission: 'replacement', catalogRevision: 'epoch-b/catalog' });
    rerender();
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    expect(result.current.filtering.contextKey).not.toBe(contextKey);
  });

  it('adopts a recovered collection under its actual authority even when the target ID did not change', async () => {
    const open = () => read(podDefinition, 'same-target-recovery');
    const old = { collection: [pod('old')], viewGeneration: 'G0', enumeration: 'exhausted' } as const;
    answer(old);
    const first = open();
    await waitFor(() => expect(names(first.result.current.rows)).toEqual(['old']));
    const oldKey = first.result.current.filtering.contextKey;
    first.unmount();

    const fresh = { collection: [onTarget(pod('replacement'), 'target-1', 'local:b')], viewGeneration: 'G1', enumeration: 'exhausted' } as const;
    answer(fresh);
    const recovered = open();
    await waitFor(() => expect(names(recovered.result.current.rows)).toEqual(['replacement']));
    const recoveredKey = recovered.result.current.filtering.contextKey;
    expect(recoveredKey).not.toBe(oldKey);

    answer({ ...fresh, viewGeneration: 'G2' });
    recovered.rerender();
    expect(names(recovered.result.current.rows)).toEqual(['replacement']);
    expect(recovered.result.current.filtering.contextKey).toBe(recoveredKey);
    recovered.unmount();

    answer({ page: old.collection });
    const preview = open();
    await waitFor(() => expect(preview.result.current.filtering.contextKey).not.toBe('pending'));
    expect(preview.result.current.filtering.received).toBe('none');
    expect(preview.result.current.rows).toEqual([]);
    answer(old);
    preview.rerender();
    expect(preview.result.current.rows).toEqual([]);
    expect(preview.result.current.filtering.contextKey).not.toBe(oldKey);
  });

  it('withholds a collection with mixed authority or a mismatched admission envelope', async () => {
    const first = pod('current');
    answer({ collection: [first], viewGeneration: 'G0', enumeration: 'exhausted' });
    const { result, rerender } = read(podDefinition, 'mismatched-snapshot-envelope');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['current']));

    answer({ collection: [first, onTarget(pod('other'), 'target-1', 'local:b')], viewGeneration: 'G1', enumeration: 'exhausted' });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', enumeration: 'unknown' });
    expect(result.current.rows).toEqual([]);

  });

  it('uses a new scope for an unproved empty generation but keeps proof across live member removal', async () => {
    const collection = [pod('only')];
    answer({ collection, viewGeneration: 'G0', enumeration: 'exhausted' });
    const { result, rerender } = read(podDefinition, 'empty-snapshot-recovery');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['only']));
    const context = result.current.filtering.contextKey;

    answer({ collection: [], viewGeneration: 'G0', enumeration: 'exhausted' });
    rerender();
    expect(result.current.filtering).toEqual({ contextKey: context, received: 'snapshot', access: 'readable', enumeration: 'exhausted' });

    answer({ collection: [], viewGeneration: 'G1', enumeration: 'exhausted' });
    rerender();
    await waitFor(() => expect(result.current.complete).toBe(true));
    expect(result.current.rows).toEqual([]);
    expect(result.current.filtering.contextKey).not.toBe(context);
  });

  it.each(['unsupported', 'denied'] as const)('keeps a sibling kind’s %s read from retiring Pods criteria', async (reason) => {
    const open = () => read(podDefinition, `local-${reason}`);
    const page = [pod('visible')];
    answer({ page });
    const first = open();
    await waitFor(() => expect(names(first.result.current.rows)).toEqual(['visible']));
    const context = first.result.current.filtering.contextKey;
    first.unmount();

    answer(reason === 'unsupported' ? { target: false } : {
      types: [{ type: nodeDefinition.type, namespaced: false }],
      target: false,
      targetError: { code: 'FORBIDDEN', title: 'Access denied', message: 'Forbidden.' },
    });
    const sibling = renderHook(() => kindFilterListSource(
      useKindRows(nodeDefinition, { pluginID: `local-${reason}`, connectionID: 'kind-a', filterList: true }), 'Nodes'));
    expect(sibling.result.current.filtering).toMatchObject({ received: 'none', access: reason === 'denied' ? 'denied' : 'unavailable' });
    expect(sibling.result.current.state).toEqual({
      kind: 'failed',
      message: reason === 'denied' ? 'You do not have permission to list Nodes in this cluster.' : 'This cluster does not serve Nodes.',
    });
    sibling.unmount();

    answer({ page });
    const restored = open();
    await waitFor(() => expect(names(restored.result.current.rows)).toEqual(['visible']));
    expect(restored.result.current.filtering.contextKey).toBe(context);
  });

  it('keeps ordinary refresh readable, and keeps the rows on screen, stale, through an outage and the replay that follows it', async () => {
    const collection = [pod('visible')];
    answer({ collection, viewGeneration: 'snapshot-1', enumeration: 'exhausted' });
    const { result, rerender } = read(podDefinition, 'source-replay');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    const initial = result.current;

    // A refresh reads the snapshot again behind the rows, which the host says is `loading`: the rows stay on screen, stale, and nothing may be done to them until it ends.
    answer({ collection, viewGeneration: 'snapshot-1', enumeration: 'exhausted', syncing: true });
    rerender();
    expect(result.current.filtering).toEqual({ ...initial.filtering, access: 'stale', enumeration: 'unknown' });
    expect(result.current.rows).toBe(initial.rows);

    answer({ collection, viewGeneration: 'snapshot-1', enumeration: 'exhausted', source: { state: 'failed' },
      collectionError: { code: 'UNAVAILABLE', title: '', message: 'The cluster stopped responding.' } });
    rerender();
    expect(result.current.filtering).toEqual({ contextKey: initial.filtering.contextKey, access: 'stale', received: 'snapshot', enumeration: 'unknown' });
    expect(result.current.rows).toBe(initial.rows);
    // The failure is kept beside the rows, with a Retry; it does not replace them.
    expect(result.current).toMatchObject({ complete: false, state: { kind: 'failed' } });

    // The rows are an interruption's: they are kept on screen while the feed opens again and replays under generations that nothing vouches for, never as a readable reply.
    const replay = { collection, viewGeneration: 'retained-replay', enumeration: 'exhausted' } as const;
    for (const state of ['opening', 'snapshotting']) {
      // The runtime reports a resynchronisation while the feed opens again.
      answer({ ...replay, source: { state }, syncing: true });
      rerender();
      expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', enumeration: 'unknown', contextKey: initial.filtering.contextKey });
      expect(names(result.current.rows)).toEqual(['visible']);
      expect(result.current.complete).toBe(false);
    }

    answer({ collection, viewGeneration: 'snapshot-1', enumeration: 'exhausted', source: { state: 'following' } });
    rerender();
    expect(result.current.filtering.access).toBe('stale');
    expect(names(result.current.rows)).toEqual(['visible']);

    answer({ collection: [pod('current')], viewGeneration: 'snapshot-2', enumeration: 'exhausted', source: { state: 'following' } });
    rerender();
    expect(result.current.filtering).toEqual(initial.filtering);
    expect(names(result.current.rows)).toEqual(['current']);
  });

  // The host's `asOf` is when the SESSION last read its source to the end: a view that is built again (a window that could not be reached, a panel shown after its pause) is told every member the session holds in a new snapshot, and the session
  // confirmed nothing again, so the time did not move. What tells that a snapshot is new is the host's name for it (`BindingResult.publication`).
  it('recovers on the snapshot that a view built again is told, though the host confirmed it at the time of the one before', async () => {
    const members = [pod('visible')];
    const held = { collection: members, viewGeneration: 'confirmed-once', enumeration: 'exhausted', live: true } as const;
    answer(held);
    const { result, rerender } = read(podDefinition, 'resync-same-confirmation');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    const readable = result.current.filtering;

    answer({ ...held, syncing: true });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });

    answer({ ...held, collection: [...members], publication: 'next' });
    rerender();
    expect(result.current.filtering).toEqual(readable);
    expect(names(result.current.rows)).toEqual(['visible']);
    expect(result.current).toMatchObject({ complete: true, state: { kind: 'ready' } });
  });

  it('does not recover on what the host says of the rows it already held: a state that is ready again, and the changes that follow it, publish no snapshot', async () => {
    const members = [pod('visible')];
    const held = { collection: members, viewGeneration: 'confirmed-once', enumeration: 'exhausted', live: true } as const;
    answer(held);
    const { result, rerender } = read(podDefinition, 'status-only-recovery');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    const readable = result.current.filtering;

    answer({ ...held, syncing: true });
    rerender();
    // The host says `ready` again over the rows it held, which it published once: nothing vouches for them.
    answer({ ...held, publication: null });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });
    // The source then follows its cluster, and a change is a new array of records but not a new snapshot.
    answer({ ...held, collection: [...members, pod('added')], publication: null });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });
    expect(result.current.complete).toBe(false);

    // The next snapshot is a publication of its own, after a time that it was not ready.
    answer({ ...held, collection: [...members, pod('added')], syncing: true });
    rerender();
    answer({ ...held, collection: [...members, pod('added'), pod('again')], publication: 'next' });
    rerender();
    expect(result.current.filtering).toEqual(readable);
    expect(names(result.current.rows)).toEqual(['added', 'again', 'visible']);
  });

  it('revokes retained rows on a refusal, and draws none until the host publishes a snapshot after it', async () => {
    const project = vi.fn(podDefinition.model.rows);
    const name = podDefinition.fields.find((field) => field.id === 'name')!;
    const sortValue = vi.fn(name.sortValue);
    const kind = {
      ...podDefinition,
      model: { ...podDefinition.model, rows: project },
      fields: podDefinition.fields.map((field) => field !== name ? field : { ...field, sortValue }),
    };
    answer({ collection: [pod('visible')], viewGeneration: 'snapshot-old', enumeration: 'exhausted' });
    const { result, rerender } = read(kind, 'refused-snapshot');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    expect(project).toHaveBeenCalled();
    expect(sortValue).toHaveBeenCalled();
    project.mockClear();
    sortValue.mockClear();
    const collection = [pod('cached-2'), pod('cached-1')];
    const original = result.current.filtering.contextKey;

    answer({ collection, viewGeneration: 'snapshot-old', enumeration: 'exhausted',
      source: { state: 'failed', error: { code: 'FORBIDDEN', title: '', message: 'Forbidden.' } } });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'denied', received: 'none', enumeration: 'unknown' });
    expect(result.current.filtering.contextKey).not.toBe(original);
    expect(result.current.rows).toEqual([]);
    expect(project).not.toHaveBeenCalled();
    expect(sortValue).not.toHaveBeenCalled();

    // The host admits the reader again and tells a snapshot. The session read nothing again, so the snapshot is confirmed at the time of the one that was refused: it is a publication of its own all the same.
    answer({ collection: [pod('late')], viewGeneration: 'snapshot-old', publication: 'next', enumeration: 'exhausted', source: { state: 'following' } });
    rerender();
    expect(names(result.current.rows)).toEqual(['late']);
    expect(result.current.filtering.access).toBe('readable');
    expect(result.current.filtering.contextKey).not.toBe(original);
  });

  // A refusal that the host's snapshot did not carry (the catalog or the target says it) retires the publication that was held, which the host says nothing new of when the refusal ends.
  it('keeps the publication that a refusal retired retired while the host publishes nothing new, and draws the next one', async () => {
    const held = { collection: [pod('visible')], viewGeneration: 'snapshot-old', enumeration: 'exhausted', live: true } as const;
    answer(held);
    const { result, rerender } = read(podDefinition, 'retired-publication');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    const original = result.current.filtering.contextKey;

    answer({ ...held, target: false, targetError: { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, detail: 'No access' } });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'denied', received: 'none' });
    expect(result.current.filtering.contextKey).not.toBe(original);

    // The refusal ends over the rows the host held, and nothing vouches for them.
    answer(held);
    rerender();
    expect(result.current.rows).toEqual([]);
    expect(result.current.filtering.received).toBe('none');

    answer({ ...held, syncing: true });
    rerender();
    answer({ ...held, collection: [pod('fresh')], publication: 'next' });
    rerender();
    expect(names(result.current.rows)).toEqual(['fresh']);
    expect(result.current.filtering.access).toBe('readable');
  });

  it('rejects status-only recovery on a replayed snapshot received while hidden', async () => {
    const open = () => read(podDefinition, 'hidden-recovery');
    const old = { collection: [pod('old')], viewGeneration: 'G0', enumeration: 'exhausted' } as const;
    answer(old);
    const first = open();
    await waitFor(() => expect(names(first.result.current.rows)).toEqual(['old']));
    const original = first.result.current.filtering.contextKey;
    answer({ ...old, collectionError: { code: 'FORBIDDEN', title: '', message: 'Forbidden.' } });
    first.rerender();
    const retired = first.result.current.filtering.contextKey;
    expect(retired).not.toBe(original);
    first.unmount();

    answer({ ...old, viewGeneration: 'G1', readableSnapshot: false, source: { state: 'following' } });
    const restored = open();
    await waitFor(() => expect(restored.result.current.filtering.contextKey).toBe(retired));
    expect(restored.result.current.rows).toEqual([]);
    expect(restored.result.current.filtering).toMatchObject({ access: 'stale', enumeration: 'unknown' });

    const fresh = { viewGeneration: 'G2', enumeration: 'exhausted', source: { state: 'following' } } as const;
    answer({ ...fresh, collection: [pod('fresh')] });
    restored.rerender();
    expect(names(restored.result.current.rows)).toEqual(['fresh']);

    answer({ ...fresh, collection: [pod('watch-update')] });
    restored.rerender();
    expect(names(restored.result.current.rows)).toEqual(['watch-update']);
    expect(restored.result.current.filtering.contextKey).toBe(retired);
  });

  it('shares a retirement across two observers and keeps it after both remount', async () => {
    const open = () => read(podDefinition, 'two-pod-tabs');
    const collection = [pod('cached')];
    const old = { collection, viewGeneration: 'snapshot-old', enumeration: 'exhausted' } as const;
    answer(old);
    const first = open();
    const second = open();
    await waitFor(() => {
      expect(names(first.result.current.rows)).toEqual(['cached']);
      expect(names(second.result.current.rows)).toEqual(['cached']);
    });
    const original = first.result.current.filtering.contextKey;
    expect(second.result.current.filtering.contextKey).toBe(original);

    answer({ ...old, collectionError: { code: 'FORBIDDEN', title: '', message: 'Forbidden.' } });
    first.rerender();
    const retired = first.result.current.filtering.contextKey;
    expect(retired).not.toBe(original);

    // Even if this observer has not received the error, the old publication is fenced.
    answer(old);
    second.rerender();
    expect(second.result.current.filtering.contextKey).toBe(retired);
    expect(second.result.current.rows).toEqual([]);
    first.unmount();
    second.unmount();

    answer({ collection: [onTarget(pod('fresh'), 'fresh-request')], targetAdmission: 'fresh-request', viewGeneration: 'snapshot-new',
      enumeration: 'exhausted', source: { state: 'following' } });
    const restored = open();
    await waitFor(() => expect(names(restored.result.current.rows)).toEqual(['fresh']));
    expect(restored.result.current.filtering.contextKey).toBe(retired);
  });

  it('withholds a first-page refusal and cached rows while signed out or waiting for readmission', async () => {
    const page = [pod('cached')];
    answer({ page });
    const { result, rerender } = read(podDefinition, 'refused-preview');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['cached']));
    const original = result.current.filtering.contextKey;

    answer({ page, pageError: { code: 'FORBIDDEN', title: '', message: 'Forbidden.' } });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'denied', received: 'none' });
    expect(result.current.rows).toEqual([]);
    expect(result.current.state.kind).toBe('failed');

    answer({ phase: 'unauthorized', page });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'unavailable', received: 'none' });
    expect(result.current.rows).toEqual([]);

    answer({ target: false, page });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'readable', received: 'none' });
    expect(result.current.rows).toEqual([]);

    answer({ targetAdmission: 'replacement', page: [onTarget(pod('readmitted'), 'replacement')] });
    rerender();
    await waitFor(() => expect(names(result.current.rows)).toEqual(['readmitted']));
    expect(result.current.filtering.contextKey).not.toBe(original);
  });

  it('asks the binding again on Retry for a view that was closed: the runtime admits it anew', async () => {
    const snapshot = { collection: [pod('visible')], viewGeneration: 'G0', enumeration: 'exhausted' } as const;
    answer(snapshot);
    const { result, rerender } = read(podDefinition, 'closed-source-retry');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));

    answer({ ...snapshot, source: { state: 'closed' } });
    rerender();
    expect(result.current.rows).toEqual([]);
    const { state } = result.current;
    if (state.kind !== 'failed') throw new Error('Missing closed-source failure');
    await act(async () => state.retry?.());
    expect(refetchCollection).toHaveBeenCalledTimes(1);
    expect(refetchTarget).not.toHaveBeenCalled();
  });

  it('keeps the rows on screen, stale, when the feed gives up reconnecting with its members still held, and Refresh asks that source again instead of admitting it anew', async () => {
    const collection = [pod('visible')];
    answer({ collection, viewGeneration: 'G0', enumeration: 'exhausted' });
    const { result, rerender } = read(podDefinition, 'reconnect-limit');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));
    const initial = result.current;

    // The host replays the members it holds while the feed reopens. At its limit it says RESET_REQUIRED of a source that kept them: a loss of continuity, not a retired binding.
    answer({ collection, viewGeneration: 'replay', enumeration: 'exhausted',
      source: { state: 'failed', error: { code: 'RESET_REQUIRED', title: '', message: 'Source reconnect limit reached.' } } });
    rerender();
    expect(result.current.filtering).toEqual({ contextKey: initial.filtering.contextKey, access: 'stale', received: 'snapshot', enumeration: 'unknown' });
    expect(names(result.current.rows)).toEqual(['visible']);
    expect(result.current.state.kind).toBe('failed');

    await act(async () => result.current.refresh());
    expect(refetchCollection).toHaveBeenCalledTimes(1);
    expect(refetchTarget).not.toHaveBeenCalled();

    // The refetch rejects with the error the source already gave: the rows are not refused for it.
    const gaveUp = { code: 'RESET_REQUIRED', title: '', message: 'Source reconnect limit reached.' };
    answer({ collection, viewGeneration: 'replay', enumeration: 'exhausted', collectionError: gaveUp, source: { state: 'failed', error: gaveUp } });
    rerender();
    expect(result.current.filtering).toEqual({ contextKey: initial.filtering.contextKey, access: 'stale', received: 'snapshot', enumeration: 'unknown' });
    expect(names(result.current.rows)).toEqual(['visible']);

    // The feed opens again under a generation nothing vouches for, then a snapshot completes: the rows never left.
    answer({ collection, viewGeneration: 'reopened', enumeration: 'exhausted', source: { state: 'opening' }, syncing: true });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', contextKey: initial.filtering.contextKey });
    expect(names(result.current.rows)).toEqual(['visible']);

    answer({ collection: [pod('current')], viewGeneration: 'G1', enumeration: 'exhausted', source: { state: 'following' } });
    rerender();
    expect(result.current.filtering).toEqual(initial.filtering);
    expect(names(result.current.rows)).toEqual(['current']);
  });

});

// The early first page (`first: 'page'`, host V3-12): while it reads the snapshot, the host tells the reader the head of the list as `loading`, `stale` and `partial`, and the snapshot replaces it whole.
// A warm list is told the snapshot alone. A denial and a reset that closes the view withdraw the page; the view is reopened by the binding's own refresh.
describe('the early first page of the binding', () => {
  const read = (pluginID: string) => renderHook(() => kindFilterListSource(useKindRows(podDefinition, { pluginID, connectionID: 'kind-a', filterList: true }), 'Pods'));
  const FORBIDDEN = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };

  it('draws the page as soon as the host tells it, as the head of a list that is not complete, and the snapshot replaces it whole', async () => {
    answer({ page: [pod('alpha'), pod('mid')], nextCursor: 'more' });
    const { result, rerender } = read('page-then-snapshot');
    await waitFor(() => expect(result.current.filtering.received).toBe('page'));
    expect(names(result.current.rows)).toEqual(['alpha', 'mid']);
    // The rows are some of the set: nothing says how many there are, and nothing may be counted or acted on.
    expect(result.current).toMatchObject({ complete: false, state: { kind: 'ready' }, filtering: { access: 'readable', received: 'page', enumeration: 'partial' } });
    const { contextKey } = result.current.filtering;

    // The snapshot replaces the page whole: a row that only the page held is let go.
    answer({ collection: [pod('alpha'), pod('beta'), pod('zeta')], live: true, enumeration: 'exhausted' });
    rerender();
    expect(names(result.current.rows)).toEqual(['alpha', 'beta', 'zeta']);
    expect(result.current).toMatchObject({ complete: true, filtering: { contextKey, received: 'snapshot', access: 'readable', enumeration: 'exhausted' } });
  });

  // A following source makes a record of every member it publishes (`shareRecord`: a record that carries another receipt is another object though it says the same), so the records of the snapshot are not those of the page, whatever the rows they make.
  // The host's list keeps what a person is doing to a row by the row: it dismisses the menu that is open on a row that is not among the rows it is given, and keeps a selection by what the row's record names (`record`).
  it('keeps the row of a member whose snapshot record is another object that says the same, so that a menu open on it stays open, and makes a new row of what changed or is another object', async () => {
    const incarnate = (record: HostRecord, uid: string, revision?: string): HostRecord => {
      record.record.reference.incarnation = uid;
      if (revision !== undefined) record.record.sourceRevision = revision;
      return record;
    };
    const byName = (rows: ReadonlyArray<{ readonly name: string }>) => new Map(rows.map((row) => [row.name, row]));
    const page = [incarnate(pod('alpha'), 'uid-alpha'), incarnate(pod('mid'), 'uid-mid'), incarnate(pod('crash', 'checkout', 'Running'), 'uid-crash')];
    answer({ page, nextCursor: 'more' });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { pluginID: 'hand-over-identity', connectionID: 'kind-a', filterList: true, allowDelete: true }));
    await waitFor(() => expect(result.current.rows).toHaveLength(3));
    const before = byName(result.current.rows);

    // Every record of the snapshot is a new object. `mid` is another object of the same name (another incarnation), and `crash` changed its phase.
    const snapshot = [
      incarnate(pod('alpha'), 'uid-alpha', 'native:1'),
      incarnate(pod('mid'), 'uid-mid-2', 'native:2'),
      incarnate(pod('crash', 'checkout', 'Failed'), 'uid-crash', 'native:3'),
      incarnate(pod('zeta'), 'uid-zeta', 'native:4'),
    ];
    answer({ collection: snapshot, enumeration: 'exhausted', live: true });
    rerender();
    const after = byName(result.current.rows);
    expect(after.get('alpha')).toBe(before.get('alpha'));
    expect(result.current.record?.(after.get('alpha')!)).toBe(snapshot[0]);
    expect(after.get('mid')).not.toBe(before.get('mid'));
    expect(after.get('crash')).not.toBe(before.get('crash'));
    // What the selection is kept by: the same address and incarnation, read off the record of the row that stands for it now.
    const selected = result.current.record?.(after.get('crash')!);
    expect(selected).toBe(snapshot[2]);
    expect([selected?.addressKey, selected?.record.reference.incarnation]).toEqual([page[2]!.addressKey, page[2]!.record.reference.incarnation]);
    // A row that another object took the place of stands for no record: it is not what the host holds under that name now.
    expect(result.current.record?.(before.get('mid')!)).toBeUndefined();

    // The rows stay the same objects while the source changes the members around them.
    answer({ collection: [...snapshot, incarnate(pod('omega'), 'uid-omega', 'native:5')], enumeration: 'exhausted', live: true });
    rerender();
    expect(byName(result.current.rows).get('alpha')).toBe(before.get('alpha'));
    expect(byName(result.current.rows).get('crash')).toBe(after.get('crash'));
  });

  // What the filters and a row's extension facts read is the record the row was made from (`model.record`), and a row that is kept keeps it: a member whose record changed in what the row does not say (its labels) is another row, which reads its own.
  it('makes a new row of a member whose record changed in what the row does not say, so that what reads the row\'s record reads the record it was made from', async () => {
    const labelled = (name: string, labels: Record<string, string>, revision?: string): HostRecord => {
      const made = hostRecord({ apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace: 'checkout', uid: `uid-${name}`, labels }, status: { phase: 'Running' } }, `row:checkout/${name}`);
      made.route = target.route;
      made.record.reference.address.authority = target.authority;
      made.record.reference.incarnation = `uid-${name}`;
      if (revision !== undefined) made.record.sourceRevision = revision;
      return made;
    };
    answer({ page: [labelled('alpha', { app: 'one' }), labelled('beta', { app: 'one' })], nextCursor: 'more' });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { pluginID: 'hand-over-evidence', connectionID: 'kind-a', filterList: true }));
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    const before = new Map(result.current.rows.map((row) => [row.name, row]));

    const snapshot = [labelled('alpha', { app: 'two' }, 'native:2'), labelled('beta', { app: 'one' }, 'native:3')];
    answer({ collection: snapshot, enumeration: 'exhausted', live: true });
    rerender();
    const after = new Map(result.current.rows.map((row) => [row.name, row]));

    // `beta` says the same in its row and in its record. `alpha` says the same in its row, and its record says other labels.
    expect(after.get('beta')).toBe(before.get('beta'));
    expect(after.get('alpha')).not.toBe(before.get('alpha'));
    expect(podDefinition.model.record?.(after.get('alpha')!)).toBe(snapshot[0]);
  });

  // The host can tell a state that is `ready` and a change in one frame, which is a new array of records and no snapshot: it names no publication then.
  it('does not read a status and a change that arrive together after a failure as a new snapshot', async () => {
    const members = [pod('visible')];
    const held = { collection: members, viewGeneration: 'confirmed-once', enumeration: 'exhausted', live: true } as const;
    answer(held);
    const { result, rerender } = renderHook(() => kindFilterListSource(useKindRows(podDefinition, { pluginID: 'status-and-change-together', connectionID: 'kind-a', filterList: true }), 'Pods'));
    await waitFor(() => expect(names(result.current.rows)).toEqual(['visible']));

    // The source cannot be reached, over the rows it held.
    answer({ ...held, collectionError: { code: 'UNAVAILABLE', title: '', message: 'The cluster stopped responding.' } });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });

    // The host says `ready` and tells a change in one frame.
    answer({ ...held, collection: [...members, pod('added')], publication: null });
    rerender();
    expect(result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });
    expect(result.current.complete).toBe(false);
  });

  // The host adds other plugins' items to a row's menu from the point and the facts `rowOutlet` gives the row, without asking the page whether it can be acted on: the rows of the early first page are not rows to offer them for.
  const located = (name: string): HostRecord => {
    const made = hostRecord({
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name, namespace: 'checkout', uid: `uid-${name}` },
      spec: { nodeName: 'node-a', containers: [{ name: 'web' }] },
      status: { phase: 'Running' },
    }, `row:checkout/${name}`);
    made.route = target.route;
    made.record.reference.address.authority = target.authority;
    made.record.reference.incarnation = `uid-${name}`;
    return made;
  };

  it('withholds the extension point of a row\'s menu from the rows of the early first page, and gives it for the rows of the snapshot', async () => {
    const { rowOutlet } = listDefinition(podDefinition, detailTarget);
    answer({ page: [located('alpha')], nextCursor: 'more' });
    const { result, rerender } = renderHook(() => useKindRows(podDefinition, { pluginID: 'outlet-gate', connectionID: 'kind-a', filterList: true }));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    const [row] = result.current.rows;
    expect(rowOutlet?.(row)).toBeUndefined();

    answer({ collection: [located('alpha')], enumeration: 'exhausted', live: true });
    rerender();
    // The row that stood for the page's is the snapshot's row: it is not withheld any longer.
    expect(result.current.rows[0]).toBe(row);
    expect(rowOutlet?.(row)).toMatchObject({ point: expect.any(String) });
  });

  // Readers of one binding share the rows of its records, so what is withheld of a row is withheld for as long as any reader holds it as a page row: a reader that goes gives up its own hold and no other's.
  it('keeps the extension point withheld from the rows of the page while another reader of the binding holds them, and gives it once none does', async () => {
    const { rowOutlet } = listDefinition(podDefinition, detailTarget);
    answer({ page: [located('alpha')], nextCursor: 'more' });
    const open = () => renderHook(() => useKindRows(podDefinition, { pluginID: 'outlet-readers', connectionID: 'kind-a', filterList: true }));
    const first = open();
    const second = open();
    await waitFor(() => {
      expect(first.result.current.rows).toHaveLength(1);
      expect(second.result.current.rows).toHaveLength(1);
    });
    const [row] = second.result.current.rows;
    expect(first.result.current.rows[0]).toBe(row);
    expect(rowOutlet?.(row)).toBeUndefined();

    first.unmount();
    expect(rowOutlet?.(row)).toBeUndefined();

    answer({ collection: [located('alpha')], enumeration: 'exhausted', live: true });
    second.rerender();
    expect(rowOutlet?.(second.result.current.rows[0]!)).toMatchObject({ point: expect.any(String) });
  });

  it('is told the snapshot alone when the host already holds it, or commits it first: the rows arrive complete and never as a page', () => {
    const frames = new Set<string>();
    answer({ collection: [pod('a'), pod('b')], live: true, enumeration: 'exhausted' });

    renderHook(() => {
      const view = useKindRows(podDefinition, { connectionID: 'kind-a' });
      frames.add(`${String(view.complete)}:${String(view.loaded)}`);
      return view;
    });

    expect(frames).toEqual(new Set(['true:2']));
    // It asks for the page all the same: whether the host has one to tell is the host's word, and there is no second read for it.
    expect(bindings).toHaveBeenCalledWith(binding);
  });

  it('withdraws the page with a denial: no row stays on screen and nothing is said of how many there were', async () => {
    answer({ page: [pod('a'), pod('b')], nextCursor: 'more' });
    const { result, rerender } = read('page-denied');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['a', 'b']));

    answer({ page: [pod('a'), pod('b')], pageError: FORBIDDEN });
    rerender();
    expect(result.current.rows).toEqual([]);
    expect(result.current.complete).toBe(false);
    expect(result.current.filtering).toMatchObject({ access: 'denied', received: 'none', enumeration: 'unknown' });
    // A refusal is the page's body and offers no Retry: asking again cannot change it.
    expect(result.current.state).toMatchObject({ kind: 'failed' });
    expect(result.current.state).not.toHaveProperty('retry');
  });

  it('clears the page on a reset that closes the view, and reads again on Retry: the view reopens, and the page and then the snapshot follow', async () => {
    answer({ page: [pod('a'), pod('b')], nextCursor: 'more' });
    const { result, rerender } = read('page-closed-reset');
    await waitFor(() => expect(names(result.current.rows)).toEqual(['a', 'b']));

    answer({ page: [pod('a'), pod('b')], source: { state: 'closed' } });
    rerender();
    expect(result.current.rows).toEqual([]);
    expect(result.current.filtering.received).toBe('none');
    const { state } = result.current;
    if (state.kind !== 'failed') throw new Error('Missing closed-view failure');
    await act(async () => state.retry?.());
    expect(refetchCollection).toHaveBeenCalledTimes(1);
    expect(refetchTarget).not.toHaveBeenCalled();

    // The host reopens it: the page is told again, and the snapshot replaces it.
    answer({ page: [pod('a'), pod('b')], nextCursor: 'more' });
    rerender();
    await waitFor(() => expect(result.current.filtering).toMatchObject({ received: 'page', access: 'readable' }));
    expect(names(result.current.rows)).toEqual(['a', 'b']);
    answer({ collection: [pod('a'), pod('b'), pod('c')], live: true, enumeration: 'exhausted', viewGeneration: '2026-12-20T10:00:05.000Z' });
    rerender();
    expect(names(result.current.rows)).toEqual(['a', 'b', 'c']);
    expect(result.current).toMatchObject({ complete: true, filtering: { received: 'snapshot', access: 'readable' } });
  });

  it('keeps a page that a reset left in place a page: its rows are not the whole set, and the count is not exact until the snapshot is ready', () => {
    answer({ page: [pod('a'), pod('b')], nextCursor: 'more' });
    const { result, rerender } = render();
    expect(result.current).toMatchObject({ complete: false, count: { kind: 'unknown', loaded: '2' } });

    // A reset tells `loading` with unknown coverage over the rows the view holds, which is what a snapshot that is read again says too.
    answer({ page: [pod('a'), pod('b')], syncing: true });
    rerender({});
    expect(result.current).toMatchObject({ loaded: 2, complete: false, refreshing: false, count: { kind: 'unknown', loaded: '2' } });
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

// What the sidebar draws for a kind whose list is open is what the list knows (Q2): the number of its rows once the whole set is here. The early first page says no count: its rows are some of the set, never how many there are.
describe('the count of the early first page', () => {
  it('is never said as exact: the footer says how many rows are loaded while only the page is held, and the exact count comes with the snapshot', () => {
    answer({ page: [pod('a'), pod('b')], nextCursor: 'more' });
    const { result, rerender } = render();

    expect(result.current).toMatchObject({ complete: false, count: { kind: 'unknown', loaded: '2' } });

    answer({ collection: [pod('a'), pod('b'), pod('c')] });
    rerender({});

    expect(result.current).toMatchObject({ complete: true, count: { kind: 'exact', value: '3' } });
  });

  it('is nothing for a connection that is not connected, whatever the hooks still hold: an old page never speaks for a connection the runtime has replaced', () => {
    answer({ phase: 'disconnected', page: [pod('a')] });

    expect(render().result.current).toMatchObject({ rows: [], complete: false, count: { kind: 'unknown', loaded: '0' } });
  });
});

// Only a snapshot that the host vouches for now, and says is the whole of what the binding names, is the whole set: `ready` and coverage `complete` (docs/views/MIGRATING.md). A list that holds more rows than a page is not therefore one that holds
// them all, and what it says of its total, its count and what it sorts is said of the rows it has.
describe('what a list says of the whole set', () => {
  const unavailable = { code: 'UNAVAILABLE', title: '', message: 'The cluster stopped responding.' };

  it('says the set is whole for a snapshot that the host vouches for and says is the whole of it, with an exact count', () => {
    answer({ collection: [pod('a'), pod('b')], enumeration: 'exhausted', live: true });

    const { result } = render();

    expect(result.current).toMatchObject({ complete: true, loaded: 2, refreshing: false, count: { kind: 'exact', value: '2' } });
  });

  it.each(['partial', 'unknown'] as const)('says no total for a ready snapshot whose enumeration is %s: the rows are the rows that arrived, never the count of the set', (enumeration) => {
    answer({ collection: [pod('a'), pod('b')], enumeration, live: true });

    const { result } = render();

    expect(result.current).toMatchObject({ complete: false, loaded: 2, state: { kind: 'loaded' }, count: { kind: 'unknown', loaded: '2' } });
  });

  it('says no total for a snapshot that is read again or whose read failed: the last rows are not a count of what the set is now', () => {
    const held = { collection: [pod('a'), pod('b')], enumeration: 'exhausted', viewGeneration: 'G0' } as const;
    answer({ ...held, syncing: true });
    const { result, rerender } = render();
    // Read again over rows: a refresh, which says so.
    expect(result.current).toMatchObject({ complete: false, refreshing: true, loaded: 2, count: { kind: 'unknown', loaded: '2' } });

    answer({ ...held, collectionError: unavailable });
    rerender({});
    expect(result.current).toMatchObject({ complete: false, refreshing: false, loaded: 2, count: { kind: 'unknown', loaded: '2' }, failure: { kind: 'unreachable' } });

    answer(held);
    rerender({});
    expect(result.current).toMatchObject({ complete: true, count: { kind: 'exact', value: '2' } });
  });

  it('is empty, not on its way, for a ready snapshot with no rows whatever its enumeration says: nothing is counted of it', () => {
    answer({ collection: [], enumeration: 'unknown' });

    const { result } = render();

    expect(result.current).toMatchObject({ state: { kind: 'empty' }, complete: false, loaded: 0, count: { kind: 'unknown', loaded: '0' } });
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

    // A denial withdraws what the view held, as the host does; a source that cannot be reached leaves the rows beside the failure.
    cleanup();
    answer({ collectionError: forbidden, collection: [pod('a'), pod('b')] });
    expect(render().result.current).toMatchObject({ state: { kind: 'denied' }, rows: [] });

    cleanup();
    answer({ collectionError: { type: 'omniview:connection/failed', title: 'x', status: 503, detail: 'The cluster did not answer.', code: 'UNAVAILABLE' }, collection: [pod('a'), pod('b')] });
    expect(render().result.current).toMatchObject({ state: { kind: 'loaded' }, loaded: 2, failure: { kind: 'unreachable' } });
  });

  it('files a catalog that fails, and a cluster that does not serve Pods', () => {
    answer({ catalogError: { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'y' }, target: false });
    expect(render().result.current.state).toMatchObject({ kind: 'denied' });

    cleanup();
    answer({ types: [{ type: 'k8s:apps/deployments' }], target: false });
    expect(render().result.current.state).toEqual({ kind: 'unsupported' });
  });

  it('reports a live source, and a refresh that is running on a complete set', () => {
    answer({ collection: [pod('a')], live: true });
    expect(render().result.current).toMatchObject({ live: true, refreshing: false });

    cleanup();
    answer({ collection: [pod('a')], live: true, syncing: true });
    expect(render().result.current).toMatchObject({ live: false, refreshing: true });
  });

  it('is not refreshing while the early first page is held: the snapshot is the first read, not a read again', () => {
    answer({ page: [pod('a')] });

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

  it('refresh refreshes the collection', async () => {
    answer({ collection: [pod('a')] });
    const { result } = render();

    await act(async () => result.current.refresh());

    expect(refetchCollection).toHaveBeenCalledTimes(1);
  });

  // A refresh that the host could not take is in no state of the binding, so the page is told by the promise: it says the refresh did not finish, and does not announce an update.
  it('refresh rejects when the host could not take the request, for the page to say that it did not finish', async () => {
    refetchCollection.mockRejectedValueOnce(new Error('the host could not take the request'));
    answer({ collection: [pod('a')], enumeration: 'exhausted' });
    const { result } = render();

    await expect(result.current.refresh()).rejects.toThrow('the host could not take the request');
    expect(refetchCollection).toHaveBeenCalledTimes(1);
  });

  it('retry, which no page waits on, does not reject', async () => {
    refetchCollection.mockRejectedValueOnce(new Error('the host could not take the request'));
    answer({ collection: [pod('a')], enumeration: 'exhausted' });
    const { result } = render();

    await expect(result.current.retry()).resolves.toBeUndefined();
    expect(refetchCollection).toHaveBeenCalledTimes(1);
  });
});

// The data-layer items of docs/ui-next/optimisations.md that this hook touches (2.1, 11.2). Each is a guard the inventory asks for.
describe('must not regress: the data layer (optimisations.md MNR-D1, D3, D5, D6)', () => {
  it('MNR-D1: one source view, the collection; the early first page is the head of its snapshot, never a second read or a second view', () => {
    answer({ page: [pod('a')] });

    render();

    expect(new Set(bindings.mock.calls.map(([asked]) => JSON.stringify(asked)))).toEqual(new Set([JSON.stringify(binding)]));
  });

  it('keeps the default order without comparing unchanged ties on a status update', () => {
    const last = pod('api', 'z');
    const first = pod('api', 'a');
    answer({ collection: [last, first] });
    const { result, rerender } = render();
    const before = result.current.rows;
    expect(before.map((row) => row.namespace)).toEqual(['a', 'z']);

    answer({ collection: [pod('api', 'z', 'Pending'), first] });
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      rerender({});
      expect(result.current.rows[0]).toBe(before[0]);
      expect(result.current.rows[1]?.status?.word).toBe('Pending');
      expect(compare.mock.calls.filter(([other]) => other === before[1]?.key || other === before[0]?.key)).toHaveLength(0);
    } finally {
      compare.mockRestore();
    }

    answer({ collection: [pod('api', 'z'), pod('zulu', 'a')] });
    rerender({});
    expect(names(result.current.rows)).toEqual(['api', 'zulu']);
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

    it('says no count of the early first page: it holds rows of every namespace, which are not the rows it keeps', () => {
      answer({ page: [chosenPod('a'), elsewhere('x'), elsewhere('y')] });

      const { result } = renderIn(oneOf(...above));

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

  // optimisations.md MNR-D1 / T-22: a page reads through the old table's arguments with ONE collection observer, and a choice of namespaces does not add a source to it: a few namespaces are one source that follows them, and above the cap one source of every namespace.
  it.each<[string, NamespaceScope]>([
    ['every namespace', ALL_NAMESPACES],
    ['a few namespaces', oneOf('ns-1', 'ns-2')],
    ['more namespaces than the cap', oneOf(...named(MAX_NAMESPACE_READS + 1))],
  ])('keeps one binding for the page, however the namespaces are chosen, when %s are chosen', (_name, scope) => {
    answer({ page: [pod('a', 'ns-1')] });

    renderIn(scope);

    const asked = bindings.mock.calls.map(([requested]) => requested).filter((requested) => requested !== undefined);
    expect(new Set(asked.map((requested) => JSON.stringify(requested))).size).toBe(1);
    expect(asked[0]).toMatchObject({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:/pods', first: 'page' });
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
