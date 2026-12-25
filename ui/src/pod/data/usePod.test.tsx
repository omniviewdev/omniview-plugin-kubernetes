import type { DataPhase, HostRecord, ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../../certs/testing';
import { hostRecord } from '../../kinds/testing';

import { usePod, type PodView } from './usePod';

// `usePod` is the seam of the Pod page (see its file): it reads the Pod by its namespace and its name through the object binding of `useKindObject`. What is under test is what the page asks the runtime, which record it holds
// and reads as a Pod, and what it says when the Pod is not there or the host took it back.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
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

const podScope = (namespace: string, name: string) => [
  { dimension: 'namespace', match: 'oneOf', values: [namespace] },
  { dimension: 'name', match: 'oneOf', values: [name] },
];
const target = { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type: 'k8s:/pods', scope: podScope('checkout', 'cart-api'), representation: 'kubernetes.object.v1/v1' };

const pod = (name: string, namespace = 'checkout', phase = 'Running') => {
  const record = hostRecord({ metadata: { name, namespace }, status: { phase } }, `row:${namespace}/${name}`);
  // A record's address is under the authority of the target that reads it.
  record.record.reference.address.authority = target.authority;
  return record;
};

const connect = vi.fn(async () => undefined);
const retryConnection = vi.fn(async () => undefined);
const refreshObject = vi.fn(async () => undefined);
const refetchCatalog = vi.fn(async () => undefined);
const refetchTarget = vi.fn(async () => undefined);

type Answer = {
  readonly phase?: string;
  readonly message?: string;
  readonly types?: ReadonlyArray<{ readonly type: string; readonly operations?: readonly string[] }>;
  readonly catalogError?: unknown;
  readonly target?: boolean;
  readonly targetError?: unknown;
  /** The record the binding holds, and what the host says of it: `ready` with one, `loading` without, unless a test says otherwise. */
  readonly object?: HostRecord;
  readonly read?: DataPhase;
  readonly error?: { readonly code: string; readonly message: string };
  readonly live?: boolean;
  readonly generation?: number;
};

const podType = { type: 'k8s:/pods', operations: ['enumerate', 'sourceUpdates'] };
let deliveries = 0;

function answer({ phase = 'connected', message, types = [podType], catalogError = null, target: targetReady = true, targetError = null, object, read = object === undefined ? 'loading' : 'ready', error, live = false, generation }: Answer = {}) {
  deliveries += 1;
  readiness.mockReturnValue({ phase, message, connect, retry: retryConnection } as never);
  resourceTypes.mockReturnValue({
    resourceTypes: {
      data: catalogError === null ? types.map(({ type, operations = [] }) => ({ type, capabilities: operations.map((operation) => ({ operation, scope: [] })) })) : undefined,
      error: catalogError,
      refetch: refetchCatalog,
    },
  } as never);
  resolvedTarget.mockReturnValue({ data: targetReady ? { targetId: 'resolved-uuid', target } : undefined, error: targetError, refetch: refetchTarget } as never);
  binding.mockImplementation(((asked: unknown) => ({
    data: asked === undefined ? undefined : object === undefined ? [] : [object],
    state: asked === undefined ? dataState('idle') : dataState(read, { freshness: live ? 'live' : 'stale', ...(error === undefined ? {} : { error }) }),
    generation: generation ?? deliveries,
    refresh: refreshObject,
  })) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  deliveries = 0;
});

afterEach(() => {
  cleanup();
});

/** `connectionID: undefined` is a page with no connection to read, which is not the same as one that did not say. */
type Props = { readonly namespace?: string; readonly name?: string; readonly connectionID?: string | undefined };

const render = (props: Props = {}) =>
  renderHook<PodView, Props>((current) => usePod({ connectionID: 'connectionID' in current ? current.connectionID : 'kind-a', namespace: current.namespace ?? 'checkout', name: current.name ?? 'cart-api' }), {
    initialProps: props,
  });

const FORBIDDEN = { code: 'FORBIDDEN', class: 'denied' as const, message: 'no access' };
const UNAVAILABLE = { code: 'UNAVAILABLE', class: 'offline' as const, message: 'the cluster did not answer' };
const BROKEN = { code: 'PROVIDER_ERROR', class: 'internal' as const, message: 'source down' };

describe('the read chain: the catalog, the resolved target of the Pod, then the binding of the Pod', () => {
  it('asks the catalog, resolves the Pod type narrowed to the Pod\'s namespace and name, and names the Pod by its address', () => {
    answer();

    render();

    expect(readiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(resourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(resolvedTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: 'k8s:/pods', scope: podScope('checkout', 'cart-api'), enabled: true });
    const expected: ResourcesBinding = { source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: 'k8s:/pods', scope: podScope('checkout', 'cart-api') } as ResourcesBinding;
    expect(binding).toHaveBeenLastCalledWith(expected);
    expect(binding.mock.calls.filter(([one]) => one !== undefined)).toHaveLength(1);
  });

  it('says whether the host follows the Pod by the binding\'s freshness', () => {
    answer({ object: pod('cart-api'), live: false });
    expect(render().result.current.live).toBe(false);
    cleanup();

    answer({ object: pod('cart-api'), live: true });
    expect(render().result.current.live).toBe(true);
  });

  it('reads the other Pod when the route moves to another Pod: the namespace and the name are part of what is read', () => {
    answer();
    const { rerender } = render({ namespace: 'checkout' });

    rerender({ namespace: 'monitoring', name: 'alertmanager' });
    expect(resolvedTarget).toHaveBeenLastCalledWith(expect.objectContaining({ scope: podScope('monitoring', 'alertmanager') }));
    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({ scope: podScope('monitoring', 'alertmanager') }));

    rerender({ namespace: 'checkout', name: 'payment-gateway' });
    expect(resolvedTarget).toHaveBeenLastCalledWith(expect.objectContaining({ scope: podScope('checkout', 'payment-gateway') }));
  });

  it('never asks for the namespace\'s other Pods: no scope of the read leaves the name out', () => {
    answer();

    render({ namespace: 'bulk', name: 'bulk-0300' });

    for (const [options] of resolvedTarget.mock.calls) {
      expect(options.scope).toEqual(podScope('bulk', 'bulk-0300'));
    }
  });

  it('does not resolve a target until the catalog lists the Pod type, and names nothing before the target answers', () => {
    answer({ types: [{ type: 'k8s:apps/deployments', operations: ['enumerate'] }], target: false });

    render();

    expect(resolvedTarget).toHaveBeenCalledWith(expect.objectContaining({ type: 'k8s:/pods', enabled: false }));
    expect(binding).toHaveBeenLastCalledWith(undefined);
  });

  it('reads through the plugin id it is given: the id the host installed the plugin under', () => {
    answer();

    renderHook(() => usePod({ pluginID: 'kubernetes-qa', connectionID: 'kind-a', namespace: 'checkout', name: 'cart-api' }));

    for (const hook of [readiness, resourceTypes, resolvedTarget]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }));
  });

  it('reads nothing while there is no connection to read, or no identity to look for', () => {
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
  });
});

describe('which record is the Pod: the one whose address says so', () => {
  it('holds the record the host tells, and reads it as a Pod', () => {
    answer({ object: pod('cart-api', 'checkout', 'Pending') });

    const { result } = render();

    expect(result.current.pod?.metadata.name).toBe('cart-api');
    expect(result.current.pod?.status.phase).toBe('Pending');
    expect(result.current.state).toEqual({ kind: 'loaded' });
  });

  it('does not take a Pod of the same name in another namespace for it', () => {
    answer({ object: pod('cart-api', 'staging') });

    const { result } = render();

    expect(result.current.pod).toBeUndefined();
    expect(result.current.record).toBeUndefined();
  });

  it('reads the same record object as the same Pod, so a live update decodes only the Pod that changed', () => {
    const record = pod('cart-api');
    answer({ object: record });

    const { result, rerender } = render();
    const first = result.current.pod;
    answer({ object: record });
    rerender({});

    expect(result.current.pod).toBe(first);
  });

  it('hands over the record the Pod was decoded from, as the host holds it: the Logs command opens its stream from the record\'s body, its reference and the route it was admitted for', () => {
    const record = pod('cart-api');
    answer({ object: record });

    expect(render().result.current.record).toBe(record);
  });
});

describe('when the Pod is not there', () => {
  it('says empty, which is not found, when the host\'s complete read has no such Pod', () => {
    answer({ read: 'ready' });

    const { result } = render();

    expect(result.current.state).toEqual({ kind: 'empty' });
    // The page never had it: it is not found, and not deleted.
    expect(result.current.deleted).toBe(false);
  });

  it('says loading while the host has not answered: a Pod that is not there yet is not missing', () => {
    answer({ read: 'loading' });

    const { result } = render();

    expect(result.current.state).toEqual({ kind: 'loading' });
    expect(result.current.pod).toBeUndefined();
  });

  it('follows a Pod deleted while its page is open: the delivery that has it, then the one that says it is gone', () => {
    answer({ object: pod('cart-api'), live: true });
    const { result, rerender } = render();
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.live).toBe(true);
    expect(result.current.deleted).toBe(false);

    // The Pod leaves the snapshot the host follows.
    answer({ read: 'ready', live: true });
    rerender({});

    expect(result.current.pod).toBeUndefined();
    expect(result.current.state).toEqual({ kind: 'empty' });
    // The page had the Pod and the host has since said it is gone: it was deleted.
    expect(result.current.deleted).toBe(true);
  });

  it('does not say another Pod was deleted when the route moves to one the page never had, and does not say it while the connection is down', () => {
    answer({ object: pod('cart-api') });
    const { result, rerender } = render();
    expect(result.current.pod).toBeDefined();

    answer({ phase: 'disconnected' });
    rerender({});
    expect(result.current.state.kind).toBe('disconnected');
    expect(result.current.deleted).toBe(false);

    answer({ read: 'ready' });
    rerender({ name: 'other' });
    expect(result.current.state).toEqual({ kind: 'empty' });
    expect(result.current.deleted).toBe(false);
  });

  it('finds the Pod again when it is created again', () => {
    answer({ read: 'ready' });
    const { result, rerender } = render();
    expect(result.current.state).toEqual({ kind: 'empty' });

    answer({ object: pod('cart-api', 'checkout', 'Pending') });
    rerender({});

    expect(result.current.pod?.status.phase).toBe('Pending');
    expect(result.current.deleted).toBe(false);
  });

  it('draws nothing of a Pod the host took back, though the runtime keeps its record, until a delivery follows', () => {
    const record = pod('cart-api');
    answer({ object: record, generation: 1 });
    const { result, rerender } = render();
    expect(result.current.pod).toBeDefined();

    answer({ object: record, read: 'denied', error: FORBIDDEN, generation: 1 });
    rerender({});
    expect(result.current.pod).toBeUndefined();
    expect(result.current.state).toEqual({ kind: 'denied', message: expect.any(String) });

    answer({ object: record, generation: 1 });
    rerender({});
    expect(result.current.pod).toBeUndefined();

    answer({ object: record, generation: 2 });
    rerender({});
    expect(result.current.pod).toBeDefined();
  });
});

describe('the connection and the read, as the Pods list words them', () => {
  it('maps each phase of the connection to its state, and reads no Pod before it is connected', () => {
    for (const [phase, kind] of [
      ['checking', 'connecting'],
      ['connecting', 'connecting'],
      ['disconnected', 'disconnected'],
      ['unauthorized', 'needs-sign-in'],
      ['forbidden', 'denied'],
      ['not-found', 'not-found'],
      ['error', 'unreachable'],
    ] as const) {
      answer({ phase, message: 'words', object: pod('cart-api') });
      const { result } = render();
      expect(result.current.state.kind, phase).toBe(kind);
      expect(result.current.pod, phase).toBeUndefined();
      cleanup();
    }
  });

  it('says the cluster does not serve Pods when the catalog has no Pod type', () => {
    answer({ types: [{ type: 'k8s:apps/deployments' }], target: false });

    expect(render().result.current.state).toEqual({ kind: 'unsupported' });
  });

  it('files a refusal of the read as the state, and keeps the Pod beside a failure that is only a failed read', () => {
    answer({ read: 'denied', error: FORBIDDEN });
    expect(render().result.current.state).toEqual({ kind: 'denied', message: expect.any(String) });
    cleanup();

    answer({ object: pod('cart-api'), read: 'unavailable', error: UNAVAILABLE });
    const { result } = render();
    expect(result.current.state).toEqual({ kind: 'loaded' });
    expect(result.current.failure).toEqual({ kind: 'unreachable', message: expect.any(String) });
    expect(result.current.pod?.metadata.name).toBe('cart-api');
  });

  it('offers safe recovery guidance instead of forwarding the read error', () => {
    answer({ object: pod('cart-api'), read: 'failed', error: BROKEN });

    const { failure } = render().result.current;
    expect(failure).toEqual({ kind: 'failed', message: expect.any(String) });
    expect(failure?.message).not.toContain(BROKEN.message);
  });
});

describe('what the page can ask of it', () => {
  it('starts the connection through the readiness it reads, and nothing reads it by itself', () => {
    answer({ phase: 'disconnected' });

    const { result } = render();
    void result.current.connect();

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('retries what failed, from the first step down: the connection, the catalog, the target, then the Pod', async () => {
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

  it('refreshes the Pod, and never throws a failure into the caller: the failure is the state', async () => {
    answer({ object: pod('cart-api') });
    refreshObject.mockRejectedValueOnce(new Error('boom'));

    const { result } = render();

    await expect(result.current.refresh()).resolves.toBeUndefined();
    expect(refreshObject).toHaveBeenCalledTimes(1);
  });

  it('is refreshing only on a Pod that is shown: the host reads it again', () => {
    answer({ object: pod('cart-api'), read: 'loading' });
    expect(render().result.current.refreshing).toBe(true);
    cleanup();

    answer({ read: 'loading' });
    expect(render().result.current.refreshing).toBe(false);
    cleanup();

    answer({ object: pod('cart-api') });
    expect(render().result.current.refreshing).toBe(false);
  });
});
