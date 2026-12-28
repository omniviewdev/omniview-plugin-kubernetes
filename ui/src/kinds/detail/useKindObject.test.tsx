import type { DataPhase, HostRecord, ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../../certs/testing';
import type { KindDetail } from '../definition';
import { hostRecord } from '../testing';

import { useKindObject, useKindObjectSource, type KindObjectView } from './useKindObject';

// `useKindObject` is the read of the page of one object, for every kind (the Pod page's `usePod`, which it generalises): the page names the object by an `object` binding, and the host answers the one record or none.
// The binding is followed by the host when the plugin can follow the collection that holds the object (`updates: ifSupported`), and what it says of that is its `freshness`. What is under test is what the page asks, which
// record it holds, what it says when the object is not there, and that nothing the host took back is drawn again without a new delivery.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    extensionRootOf: vi.fn(),
    useBinding: vi.fn(),
    useConnectionReadiness: vi.fn(),
    useResourceTypes: vi.fn(),
    useResolvedResourceTarget: vi.fn(),
  };
});

const binding = vi.mocked(runtime.useBinding);
const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
const extensionRoot = vi.mocked(runtime.extensionRootOf);

const DEPLOYMENTS = { kind: 'Deployment', type: 'k8s:apps/deployments', detail: { page: 'deployment', identity: ['namespace', 'name'] } satisfies KindDetail } as const;
const NODES = { kind: 'Node', type: 'k8s:/nodes', detail: { page: 'node', identity: ['name'] } satisfies KindDetail } as const;

const namespaced = (namespace: string, name: string) => [
  { dimension: 'namespace', match: 'oneOf', values: [namespace] },
  { dimension: 'name', match: 'oneOf', values: [name] },
];
const clusterScoped = (name: string) => [{ dimension: 'name', match: 'oneOf', values: [name] }];

const target = (type: string, scope: unknown) => {
  const group = type.slice('k8s:'.length, type.indexOf('/'));
  return { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type, scope, representation: `kubernetes.object.v1/${group ? `${group}/v1` : 'v1'}` };
};

// A record's address is under the authority of the target that reads it.
const underTarget = (record: HostRecord) => {
  record.record.reference.address.authority = 'local:a';
  return record;
};
const deployment = (name: string, namespace = 'checkout') => underTarget(hostRecord({ metadata: { name, namespace }, spec: { replicas: 3 } }, `row:${namespace}/${name}`, DEPLOYMENTS.type));
const node = (name: string) => {
  const record = underTarget(hostRecord({ metadata: { name } }, `row:${name}`, NODES.type));
  // A record of a kind that lives in no namespace has no namespace in its address.
  return { ...record, record: { ...record.record, reference: { ...record.record.reference, address: { ...record.record.reference.address, scope: [] } } } } as HostRecord;
};

const connect = vi.fn(async () => undefined);
const retryConnection = vi.fn(async () => undefined);
const refreshObject = vi.fn(async () => undefined);
/** The Refresh of the followed binding while another one is read beside it. */
const refreshFollowed = vi.fn(async () => undefined);
const refetchCatalog = vi.fn(async () => undefined);
const refetchTarget = vi.fn(async () => undefined);

type Answer = {
  readonly phase?: string;
  readonly message?: string;
  readonly types?: ReadonlyArray<{ readonly type: string; readonly operations?: readonly string[] }>;
  readonly catalogError?: unknown;
  readonly target?: { readonly type: string; readonly scope: unknown; readonly authority?: string } | false;
  readonly targetError?: unknown;
  /** The record the binding holds. */
  readonly object?: HostRecord;
  /** What the host says of the binding: `ready` with an object and `loading` without one, unless a test says otherwise. */
  readonly read?: DataPhase;
  readonly error?: { readonly code: string; readonly message: string };
  /** The host keeps the answer current. */
  readonly live?: boolean;
  /** The catalog keeps its last answer beside the error of a read again (`catalogError`). */
  readonly catalogKept?: boolean;
  /** The delivery the data came from. Each answer is a new delivery unless a test says which one. */
  readonly generation?: number;
  /** What the binding that does not follow (`updates: none`) answers, when the answer above is of the binding that does. */
  readonly once?: { readonly object?: HostRecord; readonly read?: DataPhase; readonly error?: { readonly code: string; readonly message: string } };
};

const BOTH = [
  { type: DEPLOYMENTS.type, operations: ['enumerate', 'sourceUpdates'] },
  { type: NODES.type, operations: ['enumerate', 'sourceUpdates'] },
];

let deliveries = 0;

function answer({
  phase = 'connected',
  message,
  types = BOTH,
  catalogError = null,
  catalogKept = false,
  target: ready,
  targetError = null,
  object,
  read = object === undefined ? 'loading' : 'ready',
  error,
  live = false,
  generation,
  once,
}: Answer = {}) {
  deliveries += 1;
  readiness.mockReturnValue({ phase, message, connect, retry: retryConnection } as never);
  resourceTypes.mockReturnValue({
    resourceTypes: {
      data: catalogError === null || catalogKept ? types.map(({ type, operations = [] }) => ({ type, capabilities: operations.map((operation) => ({ operation, scope: [] })) })) : undefined,
      error: catalogError,
      refetch: refetchCatalog,
    },
  } as never);
  // The id the resolution issued is not the label of the view the host opened (the records' `targetId`, which `hostRecord` gives 'target-1'): the host issues a fresh one for each resolution.
  resolvedTarget.mockReturnValue({ data: ready === false ? undefined : { targetId: 'resolved-uuid', target: { ...target(ready?.type ?? DEPLOYMENTS.type, ready?.scope ?? namespaced('checkout', 'cart-api')), ...(ready?.authority === undefined ? {} : { authority: ready.authority }) } }, error: targetError, refetch: refetchTarget } as never);
  binding.mockImplementation(((asked: ResourcesBinding | undefined) => {
    const unfollowed = asked?.updates === 'none';
    // Unless a test says otherwise, the read that follows nothing answers what the followed one does.
    const other = unfollowed ? once : undefined;
    const held = other === undefined ? object : other.object;
    const said = other === undefined ? read : other.read ?? (other.object === undefined ? 'loading' : 'ready');
    const failed = other === undefined ? error : other.error;
    return {
      data: asked === undefined ? undefined : held === undefined ? [] : [held],
      state: asked === undefined ? dataState('idle') : dataState(said, { freshness: live && !unfollowed ? 'live' : 'stale', ...(failed === undefined ? {} : { error: failed }) }),
      generation: generation ?? deliveries,
      refresh: !unfollowed && once !== undefined ? refreshFollowed : refreshObject,
    };
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  extensionRoot.mockReset();
  deliveries = 0;
});

afterEach(() => {
  cleanup();
});

type Props = { readonly kind?: typeof DEPLOYMENTS | typeof NODES; readonly namespace?: string | undefined; readonly name?: string; readonly connectionID?: string | undefined };

const render = (props: Props = {}) =>
  renderHook<KindObjectView, Props>(
    (current) =>
      useKindObject(current.kind ?? DEPLOYMENTS, {
        connectionID: 'connectionID' in current ? current.connectionID : 'kind-a',
        namespace: 'namespace' in current ? current.namespace : 'checkout',
        name: current.name ?? 'cart-api',
      }),
    { initialProps: props },
  );

// The object is named by the collection of that one name, as the old read narrowed it: a `name` selector that the host hands to the provider, which has the API server do the narrowing. An `object` binding cannot say it: the host
// admits the whole collection that holds an object (`objectScope`), so it is no read for a person who may get one object and not list.
const resourcesBinding = (type: string, scope: unknown): ResourcesBinding => ({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type, scope } as ResourcesBinding);

const FORBIDDEN = { code: 'FORBIDDEN', class: 'denied' as const, message: 'no access' };
const UNAVAILABLE = { code: 'UNAVAILABLE', class: 'offline' as const, message: 'the cluster did not answer' };
const BROKEN = { code: 'PROVIDER_ERROR', class: 'internal' as const, message: 'source down' };

describe('the read chain: the catalog, the resolved target of the object, then the binding of the object', () => {
  it('for a kind that lives in a namespace: resolves the type narrowed to the object\'s namespace and name, and names the object by its address', () => {
    answer({ target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'cart-api') } });

    render();

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: DEPLOYMENTS.type, scope: namespaced('checkout', 'cart-api'), enabled: true });
    expect(binding).toHaveBeenLastCalledWith(resourcesBinding(DEPLOYMENTS.type, namespaced('checkout', 'cart-api')));
  });

  it('for a kind that lives in no namespace: resolves the type narrowed to the name alone, and puts no namespace in the scope or the address', () => {
    answer({ target: { type: NODES.type, scope: clusterScoped('kind-control-plane') } });

    render({ kind: NODES, namespace: undefined, name: 'kind-control-plane' });

    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: NODES.type, scope: clusterScoped('kind-control-plane'), enabled: true });
    expect(binding).toHaveBeenLastCalledWith(resourcesBinding(NODES.type, clusterScoped('kind-control-plane')));
  });

  it('ignores a namespace it is given for a kind that lives in none', () => {
    answer();

    render({ kind: NODES, namespace: 'checkout', name: 'kind-control-plane' });

    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ scope: clusterScoped('kind-control-plane') }));
    expect(binding).toHaveBeenLastCalledWith(resourcesBinding(NODES.type, clusterScoped('kind-control-plane')));
  });

  it('opens one binding, which names the object by its name and its namespace and no other, with no projection and no early page', () => {
    answer();

    render();

    const calls = binding.mock.calls.filter(([one]) => one !== undefined);
    expect(calls).toHaveLength(1);
    const [asked, ...rest] = calls[0] as [ResourcesBinding, ...unknown[]];
    expect(asked.scope).toEqual(namespaced('checkout', 'cart-api'));
    expect(asked).not.toHaveProperty('first');
    expect(rest).toEqual([]);
  });

  it('never names a binding that leaves the name out, so the provider is asked for the one object and never lists the namespace', () => {
    answer();

    render({ namespace: 'bulk', name: 'bulk-0300' });
    render({ kind: NODES, namespace: undefined, name: 'kind-worker' });

    for (const [asked] of binding.mock.calls) {
      if (asked === undefined || asked.source !== 'resources') continue;
      expect(asked.scope?.some((constraint) => constraint.dimension === 'name' && constraint.match === 'oneOf')).toBe(true);
    }
  });

  it('says whether the host follows it by the binding\'s freshness, and does not claim it for a binding that is not kept current', () => {
    answer({ object: deployment('cart-api'), live: false });
    expect(render().result.current.live).toBe(false);
    cleanup();

    answer({ object: deployment('cart-api'), live: true });
    expect(render().result.current.live).toBe(true);
  });

  it('names the same binding again for the same object, and another for another: the name, and the namespace, are part of what is read', () => {
    answer();
    const { rerender } = render({ namespace: 'checkout', name: 'cart-api' });
    const first = binding.mock.lastCall?.[0];
    rerender({ namespace: 'checkout', name: 'cart-api' });
    expect(binding.mock.lastCall?.[0]).toBe(first);

    rerender({ namespace: 'checkout', name: 'payment-gateway' });
    expect(resolvedTarget).toHaveBeenLastCalledWith(expect.objectContaining({ scope: namespaced('checkout', 'payment-gateway') }));
    expect(binding).toHaveBeenLastCalledWith(resourcesBinding(DEPLOYMENTS.type, namespaced('checkout', 'payment-gateway')));
    rerender({ namespace: 'monitoring', name: 'alertmanager' });
    expect(binding).toHaveBeenLastCalledWith(resourcesBinding(DEPLOYMENTS.type, namespaced('monitoring', 'alertmanager')));
  });

  it('never asks for the namespace\'s other objects: no scope of the read leaves the name out', () => {
    answer();

    render({ namespace: 'bulk', name: 'bulk-0300' });

    for (const [options] of resolvedTarget.mock.calls) {
      expect(options.scope).toEqual(namespaced('bulk', 'bulk-0300'));
    }
  });

  it('does not resolve a target until the catalog lists the type, and names no object before the target answers', () => {
    answer({ types: [{ type: 'k8s:/pods', operations: ['enumerate'] }], target: false });

    render();

    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ type: DEPLOYMENTS.type, enabled: false }));
    expect(binding).toHaveBeenLastCalledWith(undefined);
  });

  it('reads through the plugin id it is given: the id the host installed the plugin under', () => {
    answer();

    renderHook(() => useKindObject(DEPLOYMENTS, { pluginID: 'kubernetes-qa', connectionID: 'kind-a', namespace: 'checkout', name: 'cart-api' }));

    for (const hook of [readiness, resourceTypes, resolvedTarget]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
  });

  it('reads nothing while there is no connection to read, or no identity to look for: no name, or no namespace for a kind that lives in one', () => {
    answer({ phase: 'checking', types: [], target: false });

    render({ connectionID: undefined });
    expect(readiness).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: '', enabled: false });
    expect(resourceTypes).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    expect(binding).toHaveBeenLastCalledWith(undefined);
    cleanup();

    render({ name: '' });
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    cleanup();

    render({ namespace: '' });
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    cleanup();

    render({ namespace: undefined });
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('reads a kind that lives in no namespace without one, and nothing without a name', () => {
    answer();
    render({ kind: NODES, namespace: undefined, name: 'kind-control-plane' });
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    cleanup();

    render({ kind: NODES, namespace: undefined, name: '' });
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });
});

describe('the original record that may establish a placement or resource operation', () => {
  it('requires a followed, ready binding at its exact native target, not just a displayable object', () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true };
    answer(baseline);
    const mounted = render();
    expect(mounted.result.current.currentRecord).toBe(wanted);
    // The label of the view the host opened (the record's `targetId`) is not the id of the resolution (`resolved-uuid`): the host issues a fresh one for each, so the evidence is of the label the host delivered.
    expect(wanted.targetId).not.toBe('resolved-uuid');
    expect(mounted.result.current.currentTarget?.targetId).toBe(wanted.targetId);
    expect(mounted.result.current.readableTarget?.targetId).toBe(wanted.targetId);
    for (const changed of [
      { live: false },
      { read: 'loading' },
      { read: 'failed', error: BROKEN },
      { read: 'unavailable', error: UNAVAILABLE },
      { phase: 'forbidden' },
      { target: false },
      { target: { type: 'k8s:/services', scope: namespaced('checkout', 'cart-api') } },
    ] satisfies Answer[]) {
      answer({ ...baseline, ...changed });
      mounted.rerender({});
      expect(mounted.result.current.currentRecord).toBeUndefined();
      expect(mounted.result.current.currentTarget).toBeUndefined();
    }
    for (const change of [
      (r: HostRecord) => {
        r.route.connection = 'kind-b';
      },
      (r: HostRecord) => {
        r.record.reference.address.authority = 'local:b';
      },
      (r: HostRecord) => {
        r.record.reference.address.provider = 'foreign';
      },
      (r: HostRecord) => {
        r.record.reference.address.type = 'k8s:/services';
      },
    ]) {
      const other = structuredClone(wanted);
      change(other);
      answer({ ...baseline, object: other });
      mounted.rerender({});
      expect(mounted.result.current.currentRecord).toBeUndefined();
    }
  });

  it('offers action evidence only for the live, versioned object occupying this route', () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    wanted.record.reference.incarnation = 'deployment:current';
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockImplementation((host) => host === wanted ? root : undefined);
    const baseline: Answer = {
      types: [{ type: DEPLOYMENTS.type, operations: ['enumerate', 'sourceUpdates', 'action'] }],
      object: wanted,
      live: true,
    };
    answer(baseline);
    const mounted = render();
    const displayedRecord = mounted.result.current.displayedRecord;
    expect(displayedRecord?.()).toBe(wanted);
    extensionRoot.mockReturnValue(undefined);
    expect(displayedRecord?.()).toBeUndefined();
    expect(mounted.result.current.record).toBe(wanted);

    extensionRoot.mockReturnValue(root);
    for (const change of [
      { read: 'loading' },
      { live: false },
    ] satisfies Answer[]) {
      answer({ ...baseline, ...change });
      mounted.rerender({});
      expect(mounted.result.current.record).toBe(wanted);
      expect(mounted.result.current.displayedRecord?.()).toBeUndefined();
    }

    const unversioned = structuredClone(wanted);
    delete unversioned.record.reference.incarnation;
    const wrongScope = structuredClone(wanted);
    wrongScope.record.reference.address.scope = [
      ...wrongScope.record.reference.address.scope,
      { dimension: 'namespace', value: 'elsewhere' },
    ];
    const wrongRepresentation = structuredClone(wanted);
    wrongRepresentation.record.representation.id = 'kubernetes.object.v1/v1';
    for (const record of [unversioned, wrongScope, wrongRepresentation]) {
      answer({ ...baseline, object: record });
      mounted.rerender({});
      expect(mounted.result.current.displayedRecord?.()).toBeUndefined();
    }
  });

  it('requires the live witness for Delete of a kind the host follows, whatever the freshness says: a watch degraded by the host\'s budget is not a finished snapshot', () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    wanted.record.reference.incarnation = 'deployment:original';
    wanted.record.sourceRevision = 'native:7';
    const baseline: Answer = { types: [{ type: DEPLOYMENTS.type, operations: ['enumerate', 'sourceUpdates', 'delete'] }], object: wanted, live: false };
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockReturnValue(undefined);
    answer(baseline);
    const { result, rerender } = render();
    // Ready and not followed, with no witness: the member is not known to be there.
    expect(result.current.deleteTarget).toBeUndefined();

    extensionRoot.mockImplementation((host) => host === wanted ? root : undefined);
    answer({ ...baseline, generation: 9 });
    rerender({});
    expect(result.current.deleteTarget?.()?.expectedRevision).toBe('native:7');
    extensionRoot.mockReturnValue(undefined);
    expect(result.current.deleteTarget?.()).toBeUndefined();
  });

  it('accepts a binding that is ready and not followed for Delete without treating it as a live launch witness', () => {
    const wanted = node('kind-control-plane');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    wanted.record.reference.incarnation = 'node:original';
    wanted.record.sourceRevision = 'native:9';
    const baseline: Answer = {
      types: [{ type: NODES.type, operations: ['enumerate', 'delete'] }],
      target: { type: NODES.type, scope: clusterScoped('kind-control-plane') },
      object: wanted,
      generation: 7,
    };
    const props = { kind: NODES, namespace: undefined, name: 'kind-control-plane' };
    answer(baseline);
    const { result, rerender } = render(props);
    expect(result.current.readableRecord).toBe(wanted);
    expect(result.current.currentRecord).toBeUndefined();
    expect(result.current.displayedRecord?.()).toBeUndefined();
    const target = { reference: wanted.record.reference, name: 'kind-control-plane', kind: 'Node', expectedRevision: 'native:9' };
    expect(result.current.deleteTarget?.()).toMatchObject(target);
    // The delivery the evidence came from.
    expect(result.current.deleteGeneration).toBe('7');

    rerender(props);
    expect(result.current.deleteGeneration).toBe('7');

    for (const change of [
      { read: 'loading' },
      { read: 'failed', error: BROKEN },
      { read: 'unavailable', error: UNAVAILABLE },
    ] satisfies Answer[]) {
      answer({ ...baseline, ...change });
      rerender(props);
      expect(result.current.record).toBe(wanted);
      expect(result.current.readableRecord).toBeUndefined();
      expect(result.current.deleteTarget).toBeUndefined();
      expect(result.current.deleteGeneration).toBeUndefined();
    }

    answer({ ...baseline, types: [{ type: NODES.type, operations: ['enumerate'] }] });
    rerender(props);
    expect(result.current.readableRecord).toBe(wanted);
    expect(result.current.deleteGeneration).toBeUndefined();

    answer({ ...baseline, generation: 8 });
    rerender(props);
    expect(result.current.deleteTarget?.()).toMatchObject(target);
    expect(result.current.deleteGeneration).toBe('8');
    expect(result.current.displayedRecord?.()).toBeUndefined();
  });

  it('does not leave a Refresh armed when the host rejects it: a later reset on the same delivery is not the page\'s', async () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true, generation: 3 };
    answer(baseline);
    const { result, rerender } = render();
    refreshObject.mockRejectedValueOnce(new Error('too soon'));
    await result.current.refresh();

    answer({ ...baseline, read: 'loading' });
    rerender({});
    expect(result.current.readableRecord).toBeUndefined();
  });

  it('does not take a reset for the page\'s own Refresh when the host answered the Refresh without reading (it throttles a read of the same upstream): nothing was seen to leave `ready` for it', async () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true, generation: 3 };
    answer(baseline);
    const { result, rerender } = render();
    await act(async () => { await result.current.refresh(); });
    expect(refreshObject).toHaveBeenCalledTimes(1);
    expect(result.current.readableRecord).toBe(wanted);

    // A reset the page did not ask for, on the same delivery.
    answer({ ...baseline, read: 'loading' });
    rerender({});
    expect(result.current.readableRecord).toBeUndefined();
    expect(result.current.currentRecord).toBeUndefined();
  });

  it('takes the `loading` seen after the Refresh was asked for the page\'s own, whether or not the host has answered the Refresh yet', async () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true, generation: 3 };
    answer(baseline);
    const { result, rerender } = render();
    const taken = Promise.withResolvers<undefined>();
    refreshObject.mockReturnValueOnce(taken.promise);
    const asked = result.current.refresh();

    answer({ ...baseline, read: 'loading' });
    rerender({});
    expect(result.current.readableRecord).toBe(wanted);

    await act(async () => { taken.resolve(undefined); await asked; });
    expect(result.current.readableRecord).toBe(wanted);
  });

  it('holds the Refresh to the binding it was made for: the route that moves to another object starts unarmed', async () => {
    const first = deployment('cart-api');
    first.route.connection = 'kind-a';
    first.record.reference.address.authority = 'local:a';
    answer({ object: first, live: true, generation: 3 });
    const { result, rerender } = render();
    await result.current.refresh();

    const other = deployment('other');
    other.route.connection = 'kind-a';
    other.record.reference.address.authority = 'local:a';
    answer({ object: other, live: true, generation: 3, target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'other') } });
    rerender({ name: 'other' });
    answer({ object: other, live: true, generation: 3, read: 'loading', target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'other') } });
    rerender({ name: 'other' });
    expect(result.current.readableRecord).toBeUndefined();
  });

  it('keeps the record readable while the host reads again for the page\'s own Refresh, and not for a `loading` the page did not ask for', async () => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true, generation: 3 };
    answer(baseline);
    const { result, rerender } = render();
    expect(result.current.readableRecord).toBe(wanted);

    // A reset or a resynchronisation tells `loading` too: the state alone cannot say the record is the last the host vouched for.
    answer({ ...baseline, read: 'loading' });
    rerender({});
    expect(result.current.readableRecord).toBeUndefined();
    expect(result.current.currentRecord).toBeUndefined();

    answer(baseline);
    rerender({});
    // The host tells `loading` while it reads, and answers the Refresh when it has: the page's own is what it saw leave `ready` after it asked.
    const taken = Promise.withResolvers<undefined>();
    refreshObject.mockReturnValueOnce(taken.promise);
    const asked = result.current.refresh();
    answer({ ...baseline, read: 'loading' });
    rerender({});
    await act(async () => { taken.resolve(undefined); await asked; });
    expect(result.current.readableRecord).toBe(wanted);
    // A live outlet or a launch waits for the host to vouch for the object again.
    expect(result.current.currentRecord).toBeUndefined();
    expect(result.current.deleteTarget).toBeUndefined();
    expect(result.current.refreshing).toBe(true);

    answer(baseline);
    rerender({});
    expect(result.current.currentRecord).toBe(wanted);
    // The ask is spent: a later `loading` on the same delivery is not the page's.
    answer({ ...baseline, read: 'loading' });
    rerender({});
    expect(result.current.readableRecord).toBeUndefined();
  });

  it.each([
    { description: 'an action-backed reader', operations: ['enumerate', 'sourceUpdates', 'delete', 'action'], canFollowNewRoot: true },
    { description: 'a Delete-only reader', operations: ['enumerate', 'sourceUpdates', 'delete'], canFollowNewRoot: false },
  ])('rechecks the live root for $description without a rerender', ({ operations, canFollowNewRoot }) => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    wanted.record.reference.incarnation = 'deployment:original';
    wanted.record.sourceRevision = 'native:7';
    answer({ types: [{ type: DEPLOYMENTS.type, operations }], object: wanted, live: true, generation: 3 });
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    extensionRoot.mockImplementation((host) => host === wanted ? root : undefined);
    const { result, rerender } = render();
    const resolve = result.current.deleteTarget;
    expect(resolve?.()?.reference).toBe(wanted.record.reference);
    expect(result.current.deleteGeneration).toBe('3');
    expect(result.current.displayedRecord?.()).toBe(canFollowNewRoot ? wanted : undefined);

    extensionRoot.mockReturnValue(undefined);
    expect(result.current.live).toBe(true);
    expect(result.current.record).toBe(wanted);
    expect(resolve?.()).toBeUndefined();

    extensionRoot.mockReturnValue(Object.freeze({}) as runtime.ExtensionRootV1);
    expect(resolve?.()?.expectedRevision).toBe(canFollowNewRoot ? 'native:7' : undefined);

    // Retire the root without a new delivery; the live fixture and record remain unchanged.
    extensionRoot.mockReturnValue(undefined);
    rerender({});
    expect(result.current.live).toBe(true);
    expect(result.current.record).toBe(wanted);
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(result.current.deleteGeneration).toBeUndefined();
  });
});

describe('which record is the object: the one whose address says so, whatever else the binding holds', () => {
  it('holds the record the host tells', () => {
    const wanted = deployment('cart-api');
    answer({ object: wanted });

    const { result } = render();

    expect(result.current.record).toBe(wanted);
    expect(result.current.state).toEqual({ kind: 'loaded' });
  });

  it('does not take an object of the same name in another namespace for it', () => {
    answer({ object: deployment('cart-api', 'staging') });

    const { result } = render();

    expect(result.current.record).toBeUndefined();
    expect(result.current.state).not.toEqual({ kind: 'loaded' });
  });

  it('holds a kind that lives in no namespace by its name alone', () => {
    const wanted = node('kind-control-plane');
    answer({ object: wanted, target: { type: NODES.type, scope: clusterScoped('kind-control-plane') } });

    const { result } = render({ kind: NODES, namespace: undefined, name: 'kind-control-plane' });

    expect(result.current.record).toBe(wanted);
  });

  it('hands over the same record object while the host holds it, so a page that reads again decodes nothing again', () => {
    const record = deployment('cart-api');
    answer({ object: record });
    const { result, rerender } = render();
    const first = result.current.record;

    answer({ object: record });
    rerender({});

    expect(result.current.record).toBe(first);
  });
});

describe('when the object is not there', () => {
  it('says empty, which is not found, when the host\'s complete read has no such object', () => {
    answer({ read: 'ready' });

    const { result } = render();

    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.failure).toBeUndefined();
    // The page never had it: it is not found, and not deleted.
    expect(result.current.deleted).toBe(false);
  });

  it('says loading while the host has not answered: an object that is not there yet is not missing', () => {
    answer({ read: 'loading' });

    const { result } = render();

    expect(result.current.state).toEqual({ kind: 'loading' });
    expect(result.current.record).toBeUndefined();
  });

  it('follows an object deleted while its page is open: the delivery that has it, then the one that says it is gone', () => {
    answer({ object: deployment('cart-api'), live: true });
    const { result, rerender } = render();
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.live).toBe(true);
    expect(result.current.deleted).toBe(false);

    // The runtime keeps the data through the status that says the object is gone.
    // The object leaves the snapshot the host follows.
    answer({ read: 'ready', live: true });
    rerender({});

    expect(result.current.record).toBeUndefined();
    expect(result.current.state).toEqual({ kind: 'empty' });
    // The page had the object and the host has since said it is gone: it was deleted.
    expect(result.current.deleted).toBe(true);
  });

  it('finds the object again when it is created again, from the delivery that follows the withdrawal', () => {
    answer({ read: 'ready' });
    const { result, rerender } = render();
    expect(result.current.state).toEqual({ kind: 'empty' });

    answer({ object: deployment('cart-api') });
    rerender({});

    expect(result.current.record).toBeDefined();
    expect(result.current.deleted).toBe(false);
  });

  it('does not say another object was deleted when the route moves to one the page never had, though it showed this one', () => {
    answer({ object: deployment('cart-api') });
    const { result, rerender } = render();
    expect(result.current.record).toBeDefined();

    answer({ read: 'ready', target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'other') } });
    rerender({ name: 'other' });

    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(false);
  });

  it('does not say an object was deleted that this visit never showed: the route moves from an object it had to one that is absent, and back to the first while it is still absent', () => {
    answer({ object: deployment('cart-api') });
    const { result, rerender } = render();
    expect(result.current.record).toBeDefined();

    answer({ read: 'ready', target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'other') } });
    rerender({ name: 'other' });
    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(false);

    answer({ read: 'ready' });
    rerender({ name: 'cart-api' });
    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(false);
  });

  it('says it for an object that lives in no namespace too', () => {
    const props = { kind: NODES, name: 'kind-control-plane', namespace: undefined };
    answer({ object: node('kind-control-plane'), target: { type: NODES.type, scope: clusterScoped('kind-control-plane') } });
    const { result, rerender } = render(props);
    expect(result.current.record).toBeDefined();
    expect(result.current.deleted).toBe(false);

    answer({ read: 'ready', target: { type: NODES.type, scope: clusterScoped('kind-control-plane') } });
    rerender(props);

    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(true);
  });

  it('does not say deleted while the connection is down or the read is on its way again: only the host\'s word that the object is gone says it', () => {
    answer({ object: deployment('cart-api') });
    const { result, rerender } = render();
    expect(result.current.record).toBeDefined();

    answer({ phase: 'disconnected' });
    rerender({});

    expect(result.current.state.kind).toBe('disconnected');
    expect(result.current.deleted).toBe(false);
  });
});

describe('what the host took back is never drawn again without a new delivery', () => {
  it.each([
    ['denied', FORBIDDEN, 'denied'],
    ['not-found', undefined, 'empty'],
  ] as const)('draws nothing of the object when the host says %s, though the runtime keeps its data, until a delivery follows', async (read, error, state) => {
    const wanted = deployment('cart-api');
    answer({ object: wanted, generation: 1 });
    const { result, rerender } = render();
    expect(result.current.record).toBe(wanted);

    answer({ object: wanted, read, ...(error === undefined ? {} : { error }), generation: 1 });
    rerender({});
    expect(result.current.record).toBeUndefined();
    expect(result.current.readableRecord).toBeUndefined();
    expect(result.current.currentRecord).toBeUndefined();
    expect(result.current.deleteTarget).toBeUndefined();
    expect(result.current.state.kind).toBe(state);

    // The host says ready again over data that is the very same object, on the same delivery: that is no answer.
    answer({ object: wanted, generation: 1 });
    rerender({});
    expect(result.current.record).toBeUndefined();
    expect(result.current.state).toEqual({ kind: 'loading' });

    // The host answers a Refresh it throttled without reading: a resolved request is no delivery.
    await act(async () => { await result.current.refresh(); });
    expect(result.current.record).toBeUndefined();
    expect(result.current.state).toEqual({ kind: 'loading' });

    // A transient failure, or a re-read, after the withdrawal releases nothing either.
    answer({ object: wanted, read: 'unavailable', error: UNAVAILABLE, generation: 1 });
    rerender({});
    expect(result.current.record).toBeUndefined();

    answer({ object: wanted, generation: 2 });
    rerender({});
    expect(result.current.record).toBe(wanted);
    expect(result.current.state).toEqual({ kind: 'loaded' });
  });

  it('draws an equal object that is a new delivery after a withdrawal', () => {
    const wanted = deployment('cart-api');
    answer({ object: wanted, read: 'denied', error: FORBIDDEN, generation: 4 });
    const { result, rerender } = render();
    expect(result.current.record).toBeUndefined();

    answer({ object: wanted, generation: 5 });
    rerender({});
    expect(result.current.record).toBe(wanted);
  });

  it('keeps the object beside a failure that is only a failed read', () => {
    const wanted = deployment('cart-api');
    answer({ object: wanted, generation: 1 });
    const { result, rerender } = render();

    answer({ object: wanted, read: 'unavailable', error: UNAVAILABLE, generation: 1 });
    rerender({});

    expect(result.current.record).toBe(wanted);
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.failure).toEqual({ kind: 'unreachable', message: expect.any(String) });
  });

  it('does not carry a withdrawal to another object: the route that moves starts clean', () => {
    const other = deployment('other');
    answer({ read: 'denied', error: FORBIDDEN, generation: 4, object: deployment('cart-api') });
    const { result, rerender } = render();
    expect(result.current.record).toBeUndefined();

    answer({ object: other, generation: 4, target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'other') } });
    rerender({ name: 'other' });
    expect(result.current.record).toBe(other);
  });
});

describe('a denial anywhere in the admission chain withdraws the object', () => {
  const FORBIDDEN_ENVELOPE = { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'no access', code: 'FORBIDDEN' };

  it.each(['catalog', 'target'] as const)('withdraws the record when the %s is refused while the runtime keeps its last answer and the binding stays ready, until the binding delivers again', (where) => {
    const wanted = deployment('cart-api');
    wanted.route.connection = 'kind-a';
    wanted.record.reference.address.authority = 'local:a';
    const baseline: Answer = { object: wanted, live: true, generation: 3 };
    answer(baseline);
    const { result, rerender } = render();
    expect(result.current.record).toBe(wanted);

    answer({ ...baseline, ...(where === 'catalog' ? { catalogError: FORBIDDEN_ENVELOPE, catalogKept: true } : { targetError: FORBIDDEN_ENVELOPE }) });
    rerender({});
    expect(result.current.record).toBeUndefined();
    expect(result.current.readableRecord).toBeUndefined();
    expect(result.current.currentRecord).toBeUndefined();
    expect(result.current.deleteTarget).toBeUndefined();
    expect(result.current.withdrawn).toBe(true);
    expect(result.current.state.kind).toBe('denied');

    // The chain recovers with a delivery of the binding that follows: nothing more is asked of the host.
    answer({ ...baseline, generation: 4 });
    rerender({});
    expect(result.current.record).toBe(wanted);
    expect(result.current.withdrawn).toBe(false);
    expect(refreshObject).not.toHaveBeenCalled();
  });

  // The binding stays `ready` at the same delivery beside a refusal of the catalog or of the target, and an equal answer delivers nothing while it is steadily `ready`. The withdrawal ends on a delivery of the binding and on nothing else: when
  // the chain recovers the page asks the host to read again, which tells `loading` and then a fresh answer, equal or not. An answer to the request alone (the host throttles a read of an upstream it read a moment ago, and answers without reading)
  // ends nothing: the page then says it is stalled, and Retry asks again.
  describe('when the catalog or the target recovers and the binding delivers nothing new', () => {
    const FORBIDDEN_REPLY = { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'no access', code: 'FORBIDDEN' };
    const wantedRecord = () => {
      const wanted = deployment('cart-api');
      wanted.route.connection = 'kind-a';
      wanted.record.reference.address.authority = 'local:a';
      return wanted;
    };
    const refused = (where: 'catalog' | 'target'): Partial<Answer> => (where === 'catalog' ? { catalogError: FORBIDDEN_REPLY, catalogKept: true } : { targetError: FORBIDDEN_REPLY });

    it.each(['catalog', 'target'] as const)('reads the object again when the %s recovers, and draws it on the delivery of that read', async (where) => {
      const wanted = wantedRecord();
      const baseline: Answer = { object: wanted, live: true, generation: 3 };
      answer(baseline);
      const { result, rerender } = render();
      answer({ ...baseline, ...refused(where) });
      rerender({});
      expect(result.current.record).toBeUndefined();
      expect(refreshObject).not.toHaveBeenCalled();

      const taken = Promise.withResolvers<undefined>();
      refreshObject.mockReturnValueOnce(taken.promise);
      answer(baseline);
      await act(async () => { rerender({}); });
      expect(refreshObject).toHaveBeenCalledTimes(1);
      expect(result.current.record).toBeUndefined();

      // The host reads, tells `loading`, answers the request, and delivers: an equal answer is fresh after a `loading`.
      answer({ ...baseline, read: 'loading' });
      rerender({});
      await act(async () => { taken.resolve(undefined); await taken.promise; });
      expect(result.current.record).toBeUndefined();
      expect(result.current.withdrawn).toBe(true);
      expect(result.current.state.kind).not.toBe('failed');

      answer({ ...baseline, generation: 4 });
      rerender({});
      expect(result.current.record).toBe(wanted);
      expect(result.current.withdrawn).toBe(false);
    });

    it.each(['catalog', 'target'] as const)('stays withdrawn, and says it is stalled, when the host answers the read after the %s recovered without reading it (it throttles one): a resolved request releases nothing, and Retry asks again', async (where) => {
      const wanted = wantedRecord();
      const baseline: Answer = { object: wanted, live: true, generation: 3 };
      answer(baseline);
      const { result, rerender } = render();
      answer({ ...baseline, ...refused(where) });
      rerender({});

      // Resolved, and the binding never left `ready`: nothing was read.
      answer(baseline);
      await act(async () => { rerender({}); });
      expect(refreshObject).toHaveBeenCalledTimes(1);
      expect(result.current.record).toBeUndefined();
      expect(result.current.readableRecord).toBeUndefined();
      expect(result.current.withdrawn).toBe(true);
      expect(result.current.state.kind).toBe('failed');

      await act(async () => { await result.current.retry(); });
      expect(refreshObject).toHaveBeenCalledTimes(2);
      expect(result.current.record).toBeUndefined();
      expect(result.current.state.kind).toBe('failed');

      // The host reads this time.
      const taken = Promise.withResolvers<undefined>();
      refreshObject.mockReturnValueOnce(taken.promise);
      const retried = result.current.retry();
      answer({ ...baseline, read: 'loading' });
      rerender({});
      await act(async () => { taken.resolve(undefined); await retried; });
      answer({ ...baseline, generation: 4 });
      rerender({});
      expect(result.current.record).toBe(wanted);
      expect(result.current.state.kind).toBe('loaded');
    });

    it.each(['catalog', 'target'] as const)('keeps the object withdrawn, and says why, when the read after the %s recovered is rejected, and reads again when the person retries', async (where) => {
      const wanted = wantedRecord();
      const baseline: Answer = { object: wanted, live: true, generation: 3 };
      answer(baseline);
      const { result, rerender } = render();
      answer({ ...baseline, ...refused(where) });
      rerender({});

      refreshObject.mockRejectedValueOnce(new Error('rejected'));
      answer(baseline);
      await act(async () => { rerender({}); });
      expect(result.current.record).toBeUndefined();
      expect(result.current.withdrawn).toBe(true);
      expect(result.current.state.kind).toBe('failed');

      const taken = Promise.withResolvers<undefined>();
      refreshObject.mockReturnValueOnce(taken.promise);
      const retried = result.current.retry();
      answer({ ...baseline, read: 'loading' });
      rerender({});
      await act(async () => { taken.resolve(undefined); await retried; });
      answer({ ...baseline, generation: 4 });
      rerender({});
      expect(refreshObject).toHaveBeenCalledTimes(2);
      expect(result.current.record).toBe(wanted);
      expect(result.current.state.kind).toBe('loaded');
    });

    it('does not take the read that began before a second refusal for the end of that refusal', async () => {
      const wanted = wantedRecord();
      const baseline: Answer = { object: wanted, live: true, generation: 3 };
      answer(baseline);
      const { result, rerender } = render();
      answer({ ...baseline, ...refused('catalog') });
      rerender({});

      const taken = Promise.withResolvers<undefined>();
      refreshObject.mockReturnValueOnce(taken.promise);
      answer(baseline);
      await act(async () => { rerender({}); });
      expect(refreshObject).toHaveBeenCalledTimes(1);

      answer({ ...baseline, ...refused('target') });
      rerender({});
      await act(async () => { taken.resolve(undefined); await taken.promise; });
      expect(result.current.record).toBeUndefined();
      expect(result.current.withdrawn).toBe(true);

      // The delivery that follows the recovery of the second refusal is what ends it.
      answer({ ...baseline, generation: 4 });
      rerender({});
      expect(result.current.record).toBe(wanted);
    });
  });

  it('says it is withdrawn for a denial, an object that is gone and one made again, and not for a failure that is only a failed read', () => {
    const wanted = deployment('cart-api');
    answer({ object: wanted, generation: 1 });
    const { result, rerender } = render();
    expect(result.current.withdrawn).toBe(false);

    answer({ object: wanted, read: 'unavailable', error: UNAVAILABLE, generation: 1 });
    rerender({});
    expect(result.current.withdrawn).toBe(false);

    answer({ object: wanted, read: 'denied', error: FORBIDDEN, generation: 1 });
    rerender({});
    expect(result.current.withdrawn).toBe(true);
  });
});

describe('the connection and the read, as the lists word them', () => {
  it('maps each phase of the connection to its state, and reads no object before it is connected', () => {
    for (const [phase, kind] of [
      ['checking', 'connecting'],
      ['connecting', 'connecting'],
      ['disconnected', 'disconnected'],
      ['unauthorized', 'needs-sign-in'],
      ['forbidden', 'denied'],
      ['not-found', 'not-found'],
      ['error', 'unreachable'],
    ] as const) {
      answer({ phase, message: 'words', object: deployment('cart-api') });
      const { result } = render();
      expect(result.current.state.kind, phase).toBe(kind);
      expect(result.current.record, phase).toBeUndefined();
      cleanup();
    }
  });

  it('says the cluster does not serve the kind when the catalog has no such type', () => {
    answer({ types: [{ type: 'k8s:/pods' }], target: false });

    expect(render().result.current.state).toEqual({ kind: 'unsupported' });
  });

  it('files a refusal of the read as denied, and shows no object beside it: the host took it back', () => {
    answer({ read: 'denied', error: FORBIDDEN });
    expect(render().result.current.state).toEqual({ kind: 'denied', message: expect.any(String) });
    cleanup();

    answer({ object: deployment('cart-api'), read: 'denied', error: FORBIDDEN });
    const { result } = render();
    expect(result.current.state).toEqual({ kind: 'denied', message: expect.any(String) });
    expect(result.current.record).toBeUndefined();
  });

  it('says a read that failed, in words that are not the error\'s', () => {
    answer({ read: 'failed', error: BROKEN });
    const { state } = render().result.current;
    expect(state).toEqual({ kind: 'failed', message: expect.any(String) });
    expect(JSON.stringify(state)).not.toContain(BROKEN.message);
    cleanup();

    answer({ object: deployment('cart-api'), read: 'failed', error: BROKEN });
    expect(render().result.current.failure).toEqual({ kind: 'failed', message: expect.any(String) });
  });
});

describe('what the page can ask of it', () => {
  it('starts the connection through the readiness it reads, and nothing reads it by itself', () => {
    answer({ phase: 'disconnected' });

    const { result } = render();
    void result.current.connect();

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('retries what failed, from the first step down: the connection, the catalog, the target, then the object', async () => {
    answer({ phase: 'error' });
    await render().result.current.retry();
    expect(retryConnection).toHaveBeenCalledTimes(1);
    cleanup();

    answer({ catalogError: BROKEN });
    await render().result.current.retry();
    expect(refetchCatalog).toHaveBeenCalledTimes(1);
    cleanup();

    answer({ targetError: BROKEN });
    await render().result.current.retry();
    expect(refetchTarget).toHaveBeenCalledTimes(1);
    cleanup();

    answer({ read: 'failed', error: BROKEN });
    await render().result.current.retry();
    expect(refreshObject).toHaveBeenCalledTimes(1);
  });

  it('refreshes the object, and never throws a failure into the caller: the failure is the state', async () => {
    answer({ object: deployment('cart-api') });
    refreshObject.mockRejectedValueOnce(new Error('boom'));

    const { result } = render();

    await expect(result.current.refresh()).resolves.toBeUndefined();
    expect(refreshObject).toHaveBeenCalledTimes(1);
  });

  it('is refreshing only on an object that is shown: the host reads it again', () => {
    answer({ object: deployment('cart-api'), read: 'loading' });
    expect(render().result.current.refreshing).toBe(true);
    cleanup();

    answer({ read: 'loading' });
    expect(render().result.current.refreshing).toBe(false);
    cleanup();

    answer({ object: deployment('cart-api') });
    expect(render().result.current.refreshing).toBe(false);
  });
});

describe('useKindObjectSource: the read chain on its own', () => {
  it('asks the runtime the same questions as the page of one object does, and never connects', () => {
    answer({ target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'cart-api') }, live: true });
    render();
    const pageCalls = [readiness.mock.calls, resourceTypes.mock.calls, resolvedTarget.mock.calls, binding.mock.calls];
    vi.clearAllMocks();

    const { result } = renderHook(() => useKindObjectSource(DEPLOYMENTS, { connectionID: 'kind-a', namespace: 'checkout', name: 'cart-api' }));

    expect([readiness.mock.calls, resourceTypes.mock.calls, resolvedTarget.mock.calls, binding.mock.calls]).toEqual(pageCalls);
    expect(result.current.admission?.targetId).toBe('resolved-uuid');
    expect(connect).not.toHaveBeenCalled();
  });
});

// A role may allow `get` on an object and no `list` of its kind: the followed binding is then refused, and `kubectl get` still reads the object.
describe('when the person may not list the kind: the one object is read, and not followed', () => {
  const refused = { read: 'denied', error: FORBIDDEN } as const;
  const unfollowed = { ...resourcesBinding(DEPLOYMENTS.type, namespaced('checkout', 'cart-api')), updates: 'none' };
  const asked = () => binding.mock.calls.map(([one]) => one).filter((one) => one !== undefined);
  const withActions = [{ type: DEPLOYMENTS.type, operations: ['enumerate', 'sourceUpdates', 'action'] }];

  it('asks for the object without following it, and shows what that read answers', () => {
    const record = deployment('cart-api');
    record.route.connection = 'kind-a';
    record.record.reference.incarnation = 'deployment:current';
    answer({ ...refused, types: withActions, once: { object: record } });

    const { result } = render();

    expect(asked()).toContainEqual(unfollowed);
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.record).toBe(record);
    expect(result.current.unfollowed).toBe(true);
    expect(result.current.live).toBe(false);
    expect(result.current.withdrawn).toBe(false);
    // It can be edited and acted on: the host reads the stored object again before it writes. No witness is published for a read that follows nothing.
    expect(result.current.currentRecord).toBe(record);
    expect(result.current.displayedRecord?.()).toBe(record);
  });

  it('refreshes that read when the person asks', async () => {
    answer({ ...refused, once: { object: deployment('cart-api') } });
    const { result } = render();

    await act(() => result.current.refresh());

    expect(refreshObject).toHaveBeenCalledTimes(1);
  });

  it('says there is no permission only when that read is refused too', () => {
    answer({ ...refused, once: refused });

    const { result } = render();

    expect(asked()).toContainEqual(unfollowed);
    expect(result.current.state).toMatchObject({ kind: 'denied' });
    expect(result.current.record).toBeUndefined();
  });

  it('says it is loading while that read is on its way, and not that it was refused', () => {
    answer({ ...refused, once: { read: 'loading' } });

    const { result } = render();

    expect(result.current.state).toEqual({ kind: 'loading' });
  });

  it('asks a person who must sign in to sign in, and reads nothing another way', () => {
    answer({ read: 'denied', error: { code: 'UNAUTHORIZED', message: 'expired' }, once: { object: deployment('cart-api') } });

    const { result } = render();

    expect(asked().every((one) => !('updates' in one!))).toBe(true);
    expect(result.current.state).toMatchObject({ kind: 'needs-sign-in' });
  });

  it('keeps the object that read gave while the followed binding is asked again, and follows it again once that one answers', () => {
    const record = deployment('cart-api');
    answer({ ...refused, once: { object: record } });
    const { result, rerender } = render();

    answer({ read: 'loading', once: { object: record } });
    rerender({});
    expect(result.current.record).toBe(record);
    expect(result.current.unfollowed).toBe(true);

    answer({ object: record, live: true });
    rerender({});
    expect(result.current.unfollowed).toBe(false);
    expect(result.current.live).toBe(true);
  });

  it('asks the followed binding first for another object', () => {
    answer({ ...refused, once: { object: deployment('cart-api') } });
    const { result, rerender } = render();

    answer({ object: deployment('payments'), target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'payments') }, live: true });
    rerender({ name: 'payments' });

    expect(asked().at(-1)).toEqual(resourcesBinding(DEPLOYMENTS.type, namespaced('checkout', 'payments')));
    expect(result.current.unfollowed).toBe(false);
  });
});

// The host reads one source at most once in a few seconds, and answers a Refresh in between as if it had read. A page that follows nothing has only Refresh.
describe('a Refresh of an object that is not followed', () => {
  const refused = { read: 'denied', error: FORBIDDEN } as const;
  const shown = () => {
    const record = deployment('cart-api');
    answer({ ...refused, once: { object: record }, generation: 1 });
    return { record, ...render() };
  };

  // The host's events may come a moment after its answer: nothing is said before that moment is over.
  const aMoment = () => act(() => vi.advanceTimersByTimeAsync(1_000));
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says nothing was read when the host answers and delivers nothing, until a delivery comes', async () => {
    const { record, result, rerender } = shown();
    expect(result.current.unread).toBe(false);

    await act(() => result.current.refresh());
    expect(result.current.unread).toBe(false);
    await aMoment();
    expect(result.current.unread).toBe(true);

    answer({ ...refused, once: { object: record }, generation: 2 });
    rerender({});
    expect(result.current.unread).toBe(false);
  });

  it('does not say it, not even for a moment, of a read that begins just after the answer', async () => {
    const { record, result, rerender } = shown();
    await act(() => result.current.refresh());
    const said = [result.current.unread];

    answer({ ...refused, once: { object: record, read: 'loading' }, generation: 1 });
    rerender({});
    said.push(result.current.unread);
    expect(result.current.refreshing).toBe(true);
    await aMoment();
    said.push(result.current.unread);

    expect(said).toEqual([false, false, false]);
  });

  it('tries the followed read again, and follows the object once that one is let', async () => {
    const { record, result, rerender } = shown();

    await act(() => result.current.refresh());

    expect(refreshFollowed).toHaveBeenCalledTimes(1);
    expect(refreshObject).toHaveBeenCalledTimes(1);
    answer({ object: record, live: true, generation: 3 });
    rerender({});
    expect(result.current.unfollowed).toBe(false);
    expect(result.current.live).toBe(true);
  });
});

// Another cluster may stand behind a connection once it is started again. The host then issues another authority, and what the page showed of the one before says nothing of this one.
describe('an object shown under another authority was not deleted here', () => {
  it('says it was not found, and not that it was deleted', () => {
    answer({ object: deployment('cart-api') });
    const { result, rerender } = render();

    answer({ read: 'ready', target: { type: DEPLOYMENTS.type, scope: namespaced('checkout', 'cart-api'), authority: 'local:b' } });
    rerender({});

    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(false);
  });
});
