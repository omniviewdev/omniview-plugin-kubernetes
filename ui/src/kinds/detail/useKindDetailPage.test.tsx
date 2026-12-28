import type { ContextV1, DetailPageViewV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { podSpecOf } from '../../podspec/object';
import type { TemplateSubject } from '../../podspec/subject';
import type { KindDetail, KindSessionInput, KindSessions } from '../definition';
import { jobDefinition } from '../jobs/definition';
import { jobOverview } from '../jobs/detail';
import { connectionState } from '../state';
import { identityOf, rowModel } from '../rows';
import { hostRecord } from '../testing';

import type { KindOverview } from './overview';
import { detailState, useKindDetailPage, type DetailedKind } from './useKindDetailPage';
import * as read from './useKindObject';

// The read is its own seam, tested in ./useKindObject: here `useKindObject` answers a view, and the runtime answers the list of connections. What is under test is what the page hands the host: which object it
// reads and in which connection, the lane it declares, the state of the page and the view it keeps beside a failure, and the one connection it starts.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { useFakeBinding } = await import('../../history/fakeBinding');
  return { ...actual, useConnections: vi.fn(), useBinding: useFakeBinding };
});
vi.mock('./useKindObject', () => ({ useKindObject: vi.fn() }));

const connections = vi.mocked(runtime.useConnections);
const useKindObject = vi.mocked(read.useKindObject);
const connect = vi.fn(async () => undefined);
const retry = vi.fn(async () => undefined);
const refresh = vi.fn(async () => undefined);

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
const EMPTY: KindOverview = { state: { word: 'Available', role: 'healthy' }, createdAt: NOW - 6 * 86_400_000, details: [], conditions: [], labels: [], annotations: [] };

const kindOf = (kind: string, identity: KindDetail['identity']): DetailedKind => ({
  kind,
  type: `k8s:apps/${kind.toLowerCase()}s`,
  nouns: { one: kind, other: `${kind}s` },
  tile: { icon: 'rocket', tone: 'blue' },
  page: `${kind.toLowerCase()}s`,
  detail: { page: kind.toLowerCase(), identity, overview: () => EMPTY, hostDelete: true },
  model: rowModel((host) => identityOf(host, { metadata: { name: 'cart-api', namespace: 'checkout' } }, false), () => []),
}) as DetailedKind;

const DEPLOYMENT = kindOf('Deployment', ['namespace', 'name']);
const NODE = kindOf('Node', ['name']);

const RECORD = hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout' } });
const idOf = (name: string) => `${name}-54c660ecd1`;
const know = (...names: readonly string[]) => {
  const data = names.map((name) => ({ id: idOf(name), name, labels: { 'kubeconfig.path': '~/.kube/config' }, data: { context: name } }));
  connections.mockReturnValue({ connections: { data, isPending: false } } as never);
};

function view(over: Partial<read.KindObjectView> = {}): read.KindObjectView {
  return {
    state: { kind: 'loaded' },
    failure: undefined,
    record: RECORD,
    currentRecord: RECORD,
    deleted: false,
    unfollowed: false,
    live: true,
    refreshing: false,
    connect,
    retry,
    refresh,
    ...over,
  };
}

const resolve = () => undefined;

/** What the host tells the page: the plugin it is installed under and the route: the connection the hash names and the object's identity. */
const context = (over: { readonly connection?: string; readonly page?: string; readonly params?: Record<string, string>; readonly plugin?: string } = {}): ContextV1 => ({
  plugin: over.plugin ?? 'kubernetes',
  route: { page: over.page ?? 'deployment', connection: over.connection, params: over.params ?? { namespace: 'checkout', name: 'cart-api' } },
});

const mount = (over: Parameters<typeof context>[0] = {}, kind: DetailedKind = DEPLOYMENT) => renderHook((props: ContextV1) => useKindDetailPage(kind, props, resolve), { initialProps: context(over) });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  know('kind-a');
  useKindObject.mockReturnValue(view());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useKindDetailPage: an object that is being deleted', () => {
  const leaving = (deletionTimestamp: string) => hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout', deletionTimestamp } });
  const stateOf = (deletionTimestamp: string) => {
    const record = leaving(deletionTimestamp);
    useKindObject.mockReturnValue(view({ record, currentRecord: record }));
    return mount().result.current.source.view?.state;
  };

  it('says Deleting in the header over the state of its overview, with for how long', () => {
    expect(stateOf(new Date(NOW - 2 * 60_000).toISOString())).toEqual({ role: 'info', label: 'Deleting for 2m' });
  });

  it('is a warning once it has taken long', () => {
    expect(stateOf(new Date(NOW - 11 * 60_000).toISOString())).toEqual({ role: 'attention', label: 'Deleting for 11m' });
  });
});

describe('useKindDetailPage: which object it reads, and where', () => {
  it('reads the object the route names, in the connection the route names when the plugin knows it, through the kind\'s own type', () => {
    know('kind-a', 'kind-b');
    mount({ connection: idOf('kind-b'), params: { namespace: 'monitoring', name: 'alertmanager' } });
    expect(useKindObject).toHaveBeenCalledWith(DEPLOYMENT, { pluginID: 'kubernetes', connectionID: idOf('kind-b'), namespace: 'monitoring', name: 'alertmanager' });
  });

  it('reads an object of a kind that lives in no namespace by its name alone: no namespace is asked for', () => {
    mount({ params: { name: 'kind-control-plane' } }, NODE);
    expect(useKindObject).toHaveBeenCalledWith(NODE, { pluginID: 'kubernetes', connectionID: idOf('kind-a'), namespace: undefined, name: 'kind-control-plane' });
  });

  it('does not read another connection if an explicitly named connection is gone', () => {
    know('kind-a', 'kind-b');
    const { result } = mount({ connection: 'kind-gone' });
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source).toMatchObject({ state: { kind: 'not-found', title: 'This connection is not in the kubeconfig any more. Choose another connection.' }, view: undefined });
  });

  it('reads the plugin it is installed under: the id the host tells it', () => {
    mount({ plugin: 'kubernetes-qa' });
    expect(connections).toHaveBeenCalledWith({ plugin: 'kubernetes-qa' });
    expect(useKindObject).toHaveBeenCalledWith(DEPLOYMENT, expect.objectContaining({ pluginID: 'kubernetes-qa' }));
  });

  it('reads nothing while the list of connections is on their way, or when the plugin has none', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    mount();
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ connectionID: undefined }));
    cleanup();
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    mount();
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ connectionID: undefined }));
  });

  it('reads another object when the route changes to it', () => {
    const { rerender } = mount();
    rerender(context({ params: { namespace: 'checkout', name: 'payment-gateway' } }));
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ name: 'payment-gateway' }));
  });

  it('offers the displayed resource for actions only on the exact, unambiguous route', () => {
    const record = hostRecord({ metadata: { name: 'cart-api', namespace: 'checkout' } }, 'deployment:cart-api', DEPLOYMENT.type);
    record.route.connection = idOf('kind-a');
    record.record.reference.incarnation = 'deployment:current';
    useKindObject.mockReturnValue(view({ record, displayedRecord: () => record }));
    const { result, rerender } = mount();
    expect(result.current.record?.()).toBe(record);
    expect(result.current.deleteTarget?.()).toBeUndefined();

    know('kind-a', 'kind-b');
    rerender(context());
    expect(result.current.source.state).toMatchObject({ kind: 'not-found', title: 'Choose a connection.' });
    expect(result.current.record?.()).toBeUndefined();

    rerender(context({ connection: idOf('kind-a'), params: { name: 'cart-api', namespace: 'checkout', connection: idOf('kind-b') } }));
    expect(result.current.source.state.kind).toBe('ready');
    expect(result.current.record?.()).toBeUndefined();
  });
});

describe('useKindDetailPage: the scope lane is there from the first render', () => {
  const lane = (scope: DetailPageViewV1['scope']) => scope?.map((face) => `${face.label}: ${face.text}`);

  it('has the connection and the namespace of an object that lives in one', () => {
    expect(lane(mount({ connection: idOf('kind-a') }).result.current.scope)).toEqual(['Connection: kind-a', 'Namespaces: checkout']);
  });

  it('has the connection alone for an object that lives in no namespace: there is no namespace to say', () => {
    expect(lane(mount({ params: { name: 'kind-control-plane' } }, NODE).result.current.scope)).toEqual(['Connection: kind-a']);
  });

  it('says the namespace of the object as plain text whatever the person chose of the namespaces: it names no dimension to pick from, and the choice moves the page to no other object (SC1)', () => {
    const { result } = renderHook((props: ContextV1) => useKindDetailPage(DEPLOYMENT, props, resolve), {
      initialProps: { ...context(), scope: [{ dimension: 'namespace', match: 'oneOf', values: ['elsewhere'] }] },
    });

    expect(result.current.scope?.[1]).toEqual({ label: 'Namespaces', icon: 'folder-tree', text: 'checkout' });
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ namespace: 'checkout', name: 'cart-api' }));
  });

  it('has a word for the connection while the connections are on their way, and when there are none, and never the id', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    const { result } = mount({ connection: idOf('kind-a') });
    expect(lane(result.current.scope)).toEqual(['Connection: Loading…', 'Namespaces: checkout']);
    expect(JSON.stringify(result.current.scope)).not.toContain('54c660ecd1');
    cleanup();
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    expect(lane(mount().result.current.scope)).toEqual(['Connection: None', 'Namespaces: checkout']);
  });

  it('marks the Connection face as the connection (role), whether the connection is known, on its way or absent', () => {
    expect(mount({ connection: idOf('kind-a') }).result.current.scope?.map((face) => face.role)).toEqual(['connection', undefined]);
    cleanup();
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    expect(mount().result.current.scope?.[0]?.role).toBe('connection');
    cleanup();
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    expect(mount().result.current.scope?.[0]?.role).toBe('connection');
  });

  it('has the same faces whatever state the page is in: a page never gains or loses its lane', () => {
    const faces = (state: read.KindObjectView) => {
      useKindObject.mockReturnValue(state);
      const { result } = mount();
      const text = lane(result.current.scope);
      cleanup();
      return text;
    };
    const expected = ['Connection: kind-a', 'Namespaces: checkout'];
    expect(faces(view({ state: { kind: 'loading' }, record: undefined }))).toEqual(expected);
    expect(faces(view({ state: { kind: 'empty' }, record: undefined }))).toEqual(expected);
    expect(faces(view({ state: { kind: 'denied' }, record: undefined }))).toEqual(expected);
    expect(faces(view())).toEqual(expected);
  });
});

describe('useKindDetailPage: the connection it starts', () => {
  it('starts the one it finds stopped, once, and none that is not', () => {
    useKindObject.mockReturnValue(view({ state: { kind: 'disconnected' }, record: undefined }));
    mount();
    expect(connect).toHaveBeenCalledTimes(1);
    cleanup();
    connect.mockClear();

    useKindObject.mockReturnValue(view());
    mount();
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('detailState: the object\'s page, in the words of the object', () => {
  const words = { kind: 'Deployment', plural: 'Deployments', name: 'cart-api', namespace: 'checkout' };
  const state = (over: Partial<read.KindObjectView>, who = words) => detailState(view(over), who);

  it('keeps a read trace after the object was shown and on a refusal', () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    expect(state({ failure: { kind: 'failed', traceId } })).toMatchObject({ kind: 'failed', traceId, retry: expect.any(Function) });
    const denied = state({ state: { kind: 'denied', traceId }, record: undefined });
    expect(denied).toMatchObject({ kind: 'denied', traceId });
    expect(denied).not.toHaveProperty('retry');
  });

  it('is loading while the connection or the read is on its way, and a stopped connection is a wait too', () => {
    for (const kind of ['connecting', 'disconnected', 'loading'] as const) {
      expect(state({ state: { kind }, record: undefined })).toEqual({ kind: 'loading' });
    }
  });

  it('is ready when the object is there, and the page keeps it', () => {
    expect(state({})).toEqual({ kind: 'ready' });
  });

  it('is not found when the object\'s own complete snapshot has no such object and the page never had it: two sentences, the first names the kind and the name', () => {
    expect(state({ state: { kind: 'empty' }, record: undefined })).toEqual({
      kind: 'not-found',
      message: 'Deployment cart-api doesn\'t exist in namespace checkout. It may have been deleted.',
    });
  });

  it('says it was deleted when the page had the object and its source has since said it is gone: the title says "<name> was deleted" and the message where it no longer exists, as the mock does, with no sentence that says the opposite', () => {
    const gone = state({ state: { kind: 'empty' }, record: undefined, deleted: true });
    expect(gone).toEqual({ kind: 'not-found', title: 'cart-api was deleted', message: 'It no longer exists in namespace checkout.' });
    expect(JSON.stringify(gone)).not.toContain('not found');
  });

  it('gives no title for an object the page never had: the page\'s own, "<name> was not found", is the one that is true', () => {
    expect(state({ state: { kind: 'empty' }, record: undefined })).not.toHaveProperty('title');
  });

  it('says this cluster, and not a namespace, for a kind that lives in no namespace, in both', () => {
    const node = { kind: 'Node', plural: 'Nodes', name: 'kind-control-plane', namespace: undefined };
    expect(state({ state: { kind: 'empty' }, record: undefined }, node)).toEqual({
      kind: 'not-found',
      message: 'Node kind-control-plane doesn\'t exist in this cluster. It may have been deleted.',
    });
    expect(state({ state: { kind: 'empty' }, record: undefined, deleted: true }, node)).toEqual({
      kind: 'not-found',
      title: 'kind-control-plane was deleted',
      message: 'It no longer exists in this cluster.',
    });
  });

  it('is FORBIDDEN when the user may not read the object: the plugin\'s own sentence, whatever words the runtime sent, and no Retry', () => {
    const forbidden = state({ state: { kind: 'denied', message: 'the runtime\'s fixed sentence' }, record: undefined });
    expect(forbidden).toEqual({ kind: 'denied', message: 'You do not have permission to read Deployment cart-api in namespace checkout.' });
    expect(forbidden).not.toHaveProperty('retry');
    expect(JSON.stringify(forbidden)).not.toContain('fixed sentence');
  });

  it('says this cluster in the refusal for a kind that lives in no namespace', () => {
    expect(state({ state: { kind: 'denied' }, record: undefined }, { kind: 'Node', plural: 'Nodes', name: 'kind-control-plane', namespace: undefined })).toEqual({
      kind: 'denied',
      message: 'You do not have permission to read Node kind-control-plane in this cluster.',
    });
  });

  it('keeps the object beside a refusal that came after it, and offers no Retry: asking again cannot change a refusal', () => {
    const after = state({ failure: { kind: 'denied', message: 'no' } });
    expect(after).toEqual({ kind: 'failed', message: 'You do not have permission to read Deployment cart-api in namespace checkout.' });
    expect(after).not.toHaveProperty('retry');
  });

  it('says the cause itself for a failure the data layer classified, and offers a Retry that asks the read again', () => {
    for (const [kind, message] of [
      ['needs-sign-in', 'The connection needs you to sign in.'],
    ] as const) {
      const failed = state({ state: { kind, message: 'raw detail' }, record: undefined });
      expect(failed).toEqual({ kind: 'failed', message, retry: expect.any(Function) });
      if (failed.kind === 'failed') {
        failed.retry?.();
      }
    }

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('uses the runtime\'s words only for a failure it could not classify', () => {
    expect(state({ state: { kind: 'failed', message: 'source down' }, record: undefined })).toEqual({ kind: 'failed', message: 'source down', retry: expect.any(Function) });
    expect(state({ state: { kind: 'failed' }, record: undefined })).toEqual({ kind: 'failed', message: 'The Deployment could not be read.', retry: expect.any(Function) });
  });

  it('offers no Retry where asking again cannot help: a cluster that does not serve the kind, and a connection that is gone', () => {
    expect(state({ state: { kind: 'unsupported' }, record: undefined })).toEqual({ kind: 'failed', message: 'This cluster does not serve Deployments.' });
    expect(state({ state: { kind: 'not-found' }, record: undefined })).toEqual({ kind: 'failed', message: 'This connection no longer exists.' });
  });

  it('keeps the object beside a failure that came after it', () => {
    const after = state({ failure: { kind: 'unreachable' } });
    expect(after).toEqual({ kind: 'failed', message: 'The cluster did not answer.', retry: expect.any(Function) });
  });

  it('says why a connection did not start, with a Retry', () => {
    const failed = connectionState('error', 'kubelogin not found.');
    if (failed === undefined) {
      throw new Error('a state expected');
    }

    expect(state({ state: failed, record: undefined })).toEqual({ kind: 'failed', message: 'kubelogin not found.', retry: expect.any(Function) });
  });

  it('says of a silent server what the list says: the runtime\'s sentence, which names it and says since when', () => {
    const message = 'dead-east does not answer since 14:05.';
    const said = { kind: 'failed', message, retry: expect.any(Function) };
    expect(state({ state: { kind: 'unreachable', message }, record: undefined })).toEqual(said);
    expect(state({ failure: { kind: 'unreachable', message } })).toEqual(said);
  });
});

describe('useKindDetailPage: what it hands the host', () => {
  it('shows the object and its facts, without offering Delete when the host has no delete control', () => {
    const { source } = mount().result.current;
    expect(source.state).toEqual({ kind: 'ready' });
    expect(source.view?.state).toEqual({ role: 'healthy', label: 'Available' });
    expect(source.view?.facts).toEqual([{ text: 'Deployment' }, { text: 'checkout' }, { text: '6d' }]);
    expect(source.view?.commands?.danger).toBeUndefined();
  });

  it('says no namespace in the identity line of an object that lives in none', () => {
    const { source } = mount({ params: { name: 'kind-control-plane' } }, NODE).result.current;
    expect(source.view?.facts).toEqual([{ text: 'Node' }, { text: '6d' }]);
  });

  it('keeps the object on screen while it is refreshed, and after a failure that follows it: a failure does not take away what was shown', () => {
    useKindObject.mockReturnValue(view({ failure: { kind: 'unreachable', message: 'raw' }, refreshing: true }));
    const { source } = mount().result.current;
    expect(source.state.kind).toBe('failed');
    expect(source.view).toBeDefined();
    expect(source.refreshing).toBe(true);
  });

  it('reports Delete evidence from a finished snapshot only on its exact cluster-scoped route', () => {
    const record = hostRecord({ metadata: { name: 'kind-worker' } }, 'node:kind-worker', NODE.type);
    record.route.connection = idOf('kind-a');
    record.record.reference.address.scope = [];
    record.record.reference.incarnation = 'node-original';
    record.record.sourceRevision = 'native:9';
    const target = { reference: record.record.reference, kind: 'Node', name: 'kind-worker', expectedRevision: 'native:9' };
    const snapshot = view({ record, currentRecord: undefined, live: false, deleteTarget: () => target, deleteGeneration: 'node-publication' });
    useKindObject.mockReturnValue(snapshot);

    // No mutation callback or live action record is needed to read the displayed evidence.
    const route = { page: 'node', params: { name: 'kind-worker' } };
    const { result, rerender } = mount(route, NODE);
    expect(result.current.source.state.kind).toBe('ready');
    expect(result.current.deleteTarget?.()).toMatchObject(target);
    expect(result.current.deleteGeneration).toBe('node-publication');
    expect(result.current.record?.()).toBeUndefined();

    useKindObject.mockReturnValue({ ...snapshot, refreshing: true });
    rerender(context(route));
    expect(result.current.source.view).toBeDefined();
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(result.current.deleteGeneration).toBeUndefined();

    useKindObject.mockReturnValue(snapshot);
    for (const wrongRoute of [
      { ...route, page: 'deployment' },
      { ...route, params: { ...route.params, namespace: 'checkout' } },
      { ...route, params: { ...route.params, connection: idOf('kind-a') } },
    ]) {
      rerender(context(wrongRoute));
      expect(result.current.source.view).toBeDefined();
      expect(result.current.deleteTarget?.()).toBeUndefined();
      expect(result.current.deleteGeneration).toBeUndefined();
    }

    know('kind-a', 'kind-b');
    rerender(context(route));
    expect(result.current.source.view).toBeUndefined();
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(result.current.deleteGeneration).toBeUndefined();
  });

  it('deletes from the one verified restored connection and shows native deletion progress until the resource disappears', () => {
    const record = hostRecord({ kind: 'Node', metadata: { name: 'kind-worker' } }, 'row:node', NODE.type);
    record.route.connection = idOf('kind-a');
    record.record.reference.address.scope = [];
    record.record.reference.incarnation = 'node-original';
    const deleteResources = vi.fn<NonNullable<ContextV1['deleteResources']>>();
    const target = { reference: record.record.reference, kind: 'Node', name: 'kind-worker' };
    const active = { ...context({ page: 'node', params: { name: 'kind-worker' } }), deleteResources };
    useKindObject.mockReturnValue(view({ record, deleteTarget: () => target }));
    const { result, rerender } = renderHook((props: ContextV1) => useKindDetailPage(NODE, props, resolve), { initialProps: active });
    const command = () => result.current.source.view?.commands?.danger;

    rerender({ ...active, route: { ...active.route, connection: 'other' } });
    expect(result.current.source.view).toBeUndefined();
    expect(deleteResources).not.toHaveBeenCalled();

    know('kind-a', 'kind-b');
    rerender(active);
    expect(result.current.source.state).toMatchObject({ kind: 'not-found', title: 'Choose a connection.' });
    expect(command()).toBeUndefined();
    expect(deleteResources).not.toHaveBeenCalled();

    know('kind-a');

    rerender(active);
    expect(command()?.disabledReason).toBeUndefined();
    command()?.onSelect();
    expect(deleteResources).toHaveBeenCalledExactlyOnceWith([target]);

    const terminating = { ...record, record: { ...record.record, body: { metadata: { deletionTimestamp: '2026-11-21T12:00:00Z' } } } };
    useKindObject.mockReturnValue(view({ record: terminating }));
    rerender(active);
    expect(result.current.source.state.kind).toBe('ready');
    expect(result.current.source.view?.operation).toMatchObject({ state: 'running', progress: 'indeterminate' });
    expect(result.current.resourceReference).toBe(record.record.reference);
    expect(command()?.disabledReason).toBeDefined();
    command()?.onSelect();
    expect(deleteResources).toHaveBeenCalledTimes(1);

    useKindObject.mockReturnValue(view({ state: { kind: 'empty' }, record: undefined, deleted: true }));
    rerender(active);
    expect(result.current.source.state).toEqual({ kind: 'not-found', title: 'kind-worker was deleted', message: 'It no longer exists in this cluster.' });
    expect(result.current.source.view).toBeUndefined();
    expect(result.current.resourceReference).toBeUndefined();
  });

  it.each(['Failed', 'Complete'])('says Deleting over the %s result of a Job while native deletion is in progress', (outcome) => {
    const kind = { ...DEPLOYMENT, kind: 'Job', model: jobDefinition.model, detail: { ...DEPLOYMENT.detail, overview: jobOverview } };
    const record = hostRecord({
      metadata: { name: 'cart-api', namespace: 'checkout', deletionTimestamp: '2026-11-21T12:00:00Z' },
      spec: { completions: 1 },
      status: { conditions: [{ type: outcome, status: 'True', reason: 'BackoffLimitExceeded' }] },
    }, 'row:job', 'k8s:batch/jobs');
    useKindObject.mockReturnValue(view({ record }));
    const { source } = mount({}, kind).result.current;
    expect(source.view?.state?.label).toBe('Deleting for 0s');
    expect(source.view?.operation).toMatchObject({ state: 'running', progress: 'indeterminate' });
  });

  it('draws no object while it has none: loading, not found, refused', () => {
    for (const state of [{ kind: 'loading' }, { kind: 'empty' }, { kind: 'denied' }] as const) {
      useKindObject.mockReturnValue(view({ state, record: undefined }));
      expect(mount().result.current.source.view, state.kind).toBeUndefined();
      cleanup();
    }
  });

  it('is not found, and reads nothing, for a route that names no object: no name, or no namespace for a kind that lives in one', () => {
    useKindObject.mockReturnValue(view({ state: { kind: 'loading' }, record: undefined }));
    expect(mount({ params: { namespace: 'checkout' } }).result.current.source.state).toMatchObject({ kind: 'not-found' });
    cleanup();
    expect(mount({ params: { name: 'cart-api' } }).result.current.source.state).toMatchObject({ kind: 'not-found' });
    cleanup();
    expect(mount({ params: {} }, NODE).result.current.source.state).toMatchObject({ kind: 'not-found' });
  });

  it('hands the host the object\'s own Refresh', async () => {
    const { source } = mount().result.current;
    await source.refresh();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('useKindDetailPage: session record eligibility', () => {
  const useSessions = vi.fn<(input: KindSessionInput) => KindSessions>(() => ({}));
  const kind = { ...NODE, detail: { ...NODE.detail, useSessions } };
  const here = { connection: idOf('kind-a'), page: 'node', params: { name: 'kind-worker' } };

  it.each([
    ['the object is read again', { refreshing: true }, here],
    ['a failure follows the object', { failure: { kind: 'unreachable', message: 'raw' } as const }, here],
    ['the route names no connection', {}, { ...here, connection: undefined }],
    ['the route names a connection the page does not read', {}, { ...here, connection: idOf('kind-b') }],
    ['a parameter of the route is called connection', {}, { ...here, params: { name: 'kind-worker', connection: 'kind-a' } }],
    ['the route is another page\'s', {}, { ...here, page: 'nodes' }],
  ])('gives it no record while %s: the page acts on nothing that is not current', (_, over, route) => {
    useKindObject.mockReturnValue(view(over));
    mount(route, kind);
    expect(useSessions).toHaveBeenLastCalledWith(expect.objectContaining({ record: undefined }));
  });
});

describe('useKindDetailPage: the Containers tab', () => {
  const template: TemplateSubject = { mode: 'template', spec: podSpecOf({ initContainers: [{ name: 'setup' }], containers: [{ name: 'app' }, { name: 'sidecar' }] }), labels: {}, annotations: {}, namespace: 'checkout', addressKey: undefined, selector: undefined };
  const readTemplate = vi.fn(() => template);
  const WITH = { ...DEPLOYMENT, detail: { ...DEPLOYMENT.detail, podTemplate: readTemplate } } as DetailedKind;

  it('is given to a kind that reads a Pod template, with the number of the containers of the template, read from the record the page shows', () => {
    const { result } = mount({}, WITH);
    const shown = result.current.source.view;
    expect(shown?.counts).toEqual({ containers: 3 });
    expect(shown?.tabs.containers?.kind).toBe('custom');
    expect(readTemplate).toHaveBeenCalledWith(RECORD);
  });

  it('is given to no other kind: it has neither the tab nor a count', () => {
    const shown = mount({}, DEPLOYMENT).result.current.source.view;
    expect(shown?.tabs).not.toHaveProperty('containers');
    expect(shown?.counts).toBeUndefined();
  });

  it('stays while a failure follows the object, as the Overview does, and is not there while the object is not', () => {
    useKindObject.mockReturnValue(view({ failure: { kind: 'unreachable', message: 'raw' } }));
    expect(Object.keys(mount({}, WITH).result.current.source.view?.tabs ?? {})).toEqual(['overview', 'containers', 'events']);
    cleanup();
    useKindObject.mockReturnValue(view({ state: { kind: 'loading' }, record: undefined, currentRecord: undefined }));
    expect(mount({}, WITH).result.current.source.view).toBeUndefined();
  });
});

describe('useKindDetailPage: sections a kind adds from its backend', () => {
  const section = { kind: 'kv', id: 'access', title: 'Access', rows: [{ id: 'row', label: 'Bindings', cell: { kind: 'text', text: '2' } }] } as const;
  const useSections = vi.fn<NonNullable<KindDetail['useSections']>>(() => ({ sections: [section] }));
  const WITH = { ...DEPLOYMENT, detail: { ...DEPLOYMENT.detail, useSections } } as DetailedKind;
  const target = { targetId: 'target' } as never;

  it('draws them after the kind\'s own sections, in the Overview', () => {
    useKindObject.mockReturnValue(view({ readableRecord: RECORD, readableTarget: target }));
    const overview = mount({}, WITH).result.current.source.view?.tabs.overview;
    expect(overview?.kind === 'overview' && overview.sections.map(({ id }) => id)).toEqual(['access']);
    expect(useSections).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', shown: RECORD, record: RECORD, target, resolve, onRefresh: expect.any(Function) });
  });

  it('draws a section of an id the kind\'s own page has in that section\'s place, once', () => {
    const overview = () => ({ ...EMPTY, sections: [{ ...section, title: 'As read' }, { ...section, id: 'last' }] });
    useKindObject.mockReturnValue(view({ readableRecord: RECORD, readableTarget: target }));
    const drawn = mount({}, { ...WITH, detail: { ...WITH.detail, overview } } as DetailedKind).result.current.source.view?.tabs.overview;

    expect(drawn?.kind === 'overview' && drawn.sections.map(({ id, title }) => `${id} ${title}`)).toEqual(['access Access', 'last Access']);
  });

  it('lets the hook hear the person\'s Refresh, before the object is read again: a read that nothing follows is read again with it, and nothing hears it once it has let go', async () => {
    useKindObject.mockReturnValue(view({ readableRecord: RECORD, readableTarget: target }));
    const { source } = mount({}, WITH).result.current;
    const order: string[] = [];
    refresh.mockImplementationOnce(async () => { order.push('object'); });
    const stop = useSections.mock.lastCall?.[0].onRefresh?.(() => { order.push('section'); });
    await source.refresh();
    expect(order).toEqual(['section', 'object']);

    stop?.();
    await source.refresh();
    expect(order).toEqual(['section', 'object']);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('gives the hook no record until the page can name the object\'s version, and still runs it', () => {
    useKindObject.mockReturnValue(view({ readableRecord: undefined, readableTarget: undefined }));
    mount({}, WITH);
    expect(useSections).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', shown: RECORD, record: undefined, target: undefined, resolve, onRefresh: expect.any(Function) });
    cleanup();
    useKindObject.mockReturnValue(view({ readableRecord: RECORD, readableTarget: target }));
    mount({ params: { namespace: 'checkout', name: 'cart-api', connection: 'kind-a' } }, WITH);
    expect(useSections).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', shown: RECORD, record: undefined, target: undefined, resolve, onRefresh: expect.any(Function) });
  });

  it('adds nothing for a kind that has none', () => {
    useKindObject.mockReturnValue(view({ readableRecord: RECORD, readableTarget: target }));
    const overview = mount().result.current.source.view?.tabs.overview;
    expect(overview?.kind === 'overview' && overview.sections.some(({ id }) => id === 'access')).toBe(false);
  });
});

describe('useKindDetailPage: an object that is read and not followed', () => {
  // The header's operation slot: it stands in the same place on every tab.
  const said = (over: Partial<read.KindObjectView>) => {
    useKindObject.mockReturnValue(view({ unfollowed: true, live: false, ...over }));
    return mount().result.current.source.view?.operation;
  };

  // The header draws the text alone, cut to its room: it starts with the fact. The reason is the slot's name.
  it('says in the header that the object is not followed and what reads it again, and why in the name of the slot', () => {
    expect(said({})).toEqual({ title: 'No list access: Deployments in checkout', state: 'paused', text: 'Not followed. Refresh to read again.' });
  });

  it('says it once, and on no tab of its own', () => {
    said({});
    const overview = mount().result.current.source.view?.tabs.overview;
    expect(overview?.kind === 'overview' && overview.sections.map(({ id }) => id)).not.toContain('unfollowed');
  });

  it('says that it is reading, while it does', () => {
    expect(said({ refreshing: true })).toMatchObject({ state: 'running', text: 'Refreshing…' });
  });

  it('says that nothing was read by a Refresh the host did not read for', () => {
    expect(said({ unread: true })).toMatchObject({ text: 'Not read yet. Try again in a few seconds.' });
  });

  it('leaves the slot to a read that failed', () => {
    expect(said({ failure: { kind: 'unreachable' } })).toBeUndefined();
  });

  it('says nothing of it for an object that is followed', () => {
    expect(said({ unfollowed: false, live: true })).toBeUndefined();
  });
});

describe('useKindDetailPage: a route that names a connection which is not in the kubeconfig any more', () => {
  it('reads nothing and says which one is gone, not that the object is', () => {
    know('dev', 'kind-a');
    const { result } = mount({ connection: 'prod-0123456789' });
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'not-found', title: 'prod is not in the kubeconfig any more. Choose another connection.', message: 'Nothing was read.' });
  });
});

describe('useKindDetailPage: a route that names no connection, where there are several', () => {
  it('reads none and asks for one', () => {
    know('dev', 'kind-a');
    const { result } = mount();
    expect(useKindObject).toHaveBeenLastCalledWith(DEPLOYMENT, expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'not-found', title: 'Choose a connection.', message: 'Nothing was read.' });
  });
});
