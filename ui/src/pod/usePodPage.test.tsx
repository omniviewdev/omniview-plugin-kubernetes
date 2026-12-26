import { MenuHost, PageHeader } from '@omniviewdev/kit';
import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import type { ContextV1, DetailPageViewV1, PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { podFacts } from '../extensions/pod';
import { startForward } from '../forward/forward.testing';
import { detailTarget } from '../kinds';
import { listDefinition } from '../kinds/list';
import { podDefinition } from '../kinds/pods/definition';
import { hostRecord } from '../kinds/testing';

import { podDetail } from './data/object';
import * as read from './data/usePod';
import { podLogTargetId } from './logs/target';
import { detailState, usePodPage } from './usePodPage';

import { podPage, podPageDefinition } from './index';

// The read is its own seam, tested in ./data: here `usePod` answers a view, and the runtime answers the list of connections. What is under test is what the page hands the host: which
// Pod it reads and in which connection, the lane it declares, the state of the page and the view it keeps beside a failure, the one connection it starts, and the Logs command it gives the header.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { useFakeBinding } = await import('../history/fakeBinding');
  return {
    ...actual,
    useBinding: useFakeBinding,
    useConnections: vi.fn(),
    useConnectionMetadata: vi.fn(),
    openLogSession: vi.fn(),
    openLogStream: vi.fn(() => {
      throw new Error('the plugin opens no log stream of the earlier contract');
    }),
    extensionRootOf: vi.fn(),
  };
});
vi.mock('./data/usePod', () => ({ usePod: vi.fn() }));

const connections = vi.mocked(runtime.useConnections);
const openLogSession = vi.mocked(runtime.openLogSession);
const openLogStream = vi.mocked(runtime.openLogStream);
const usePod = vi.mocked(read.usePod);
const connect = vi.fn(async () => undefined);
const retry = vi.fn(async () => undefined);
const refresh = vi.fn(async () => undefined);

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const object = { metadata: { name: 'cart-api', namespace: 'checkout', creationTimestamp: new Date(NOW - 8 * 60_000).toISOString() }, spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'busybox:1' }] }, status: { phase: 'Running' } };
/** The id the plugin derives for a connection: the context's name and ten hex digits, so no id is a name. */
function idOf(name: string): string {
  return `${name}-54c660ecd1`;
}

const RECORD = { ...hostRecord(object), route: { connection: idOf('kind-a') } };
const POD = podDetail(RECORD);

function view(over: Partial<read.PodView> = {}): read.PodView {
  return {
    state: { kind: 'loaded' },
    failure: undefined,
    pod: POD,
    record: RECORD,
    currentRecord: RECORD,
    deleted: false,
    live: true,
    refreshing: false,
    connect,
    retry,
    refresh,
    ...over,
  };
}

/** The plugin knows these connections: each has a derived id, the context name for its name, and the kubeconfig it came from. */
const know = (...names: readonly string[]) => {
  const data = names.map((name) => ({ id: idOf(name), name, labels: { 'kubeconfig.path': '~/.kube/config' }, data: { context: name } }));
  connections.mockReturnValue({ connections: { data, isPending: false } } as never);
};

/** What the host tells the page: the plugin it is installed under, the route (the connection the hash names, and the Pod's identity) and, on a host that has it, the panel handle. */
const context = (over: { readonly connection?: string; readonly params?: Record<string, string>; readonly plugin?: string; readonly panel?: PanelHostV1; readonly deleteResources?: ContextV1['deleteResources'] } = {}): ContextV1 => ({
  plugin: over.plugin ?? 'kubernetes',
  route: { page: 'pod', connection: over.connection, params: over.params ?? { namespace: 'checkout', name: 'cart-api' } },
  ...(over.panel === undefined ? {} : { panel: over.panel }),
  deleteResources: over.deleteResources,
});

const mount = (over: Parameters<typeof context>[0] = {}) => renderHook((props: ContextV1) => usePodPage(props), { initialProps: context(over) });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  know('kind-a');
  // What the connection serves is not known: the facts of the Pod points have no capabilities unless a test says so.
  vi.mocked(runtime.useConnectionMetadata).mockReturnValue({ supported: false, transportAvailable: false, isLoading: false, error: undefined, snapshot: undefined, refresh: vi.fn() } as never);
  usePod.mockReturnValue(view());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('usePodPage: which Pod it reads, and where', () => {
  it('reads the Pod the route names, in the connection the route names when the plugin knows it', () => {
    know('kind-a', 'kind-b');
    mount({ connection: idOf('kind-b'), params: { namespace: 'monitoring', name: 'alertmanager' } });
    expect(usePod).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: idOf('kind-b'), namespace: 'monitoring', name: 'alertmanager' });
  });

  it('does not read another connection if an explicitly named connection is gone', () => {
    know('kind-a', 'kind-b');
    const { result } = mount({ connection: 'kind-gone' });
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source).toMatchObject({ state: { kind: 'not-found', title: 'This connection is not in the kubeconfig any more. Choose another connection.' }, view: undefined });
  });

  it('reads the plugin it is installed under: the id the host tells it', () => {
    mount({ plugin: 'kubernetes-qa' });
    expect(connections).toHaveBeenCalledWith({ plugin: 'kubernetes-qa' });
    expect(usePod).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
  });

  it('reads nothing while the list of connections is on its way, or when the plugin has none', () => {
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    mount();
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ connectionID: undefined }));
    cleanup();
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    mount();
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ connectionID: undefined }));
  });

  it('reads another Pod when the route changes to it', () => {
    const { rerender } = mount();
    rerender(context({ params: { namespace: 'checkout', name: 'payment-gateway' } }));
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'payment-gateway' }));
  });

  it('keeps displaying a refreshing Pod without offering its live record for actions', () => {
    const record = structuredClone(RECORD);
    record.record.reference.incarnation = 'pod:current';
    const ready = view({ record, displayedRecord: () => record });
    usePod.mockReturnValue(ready);
    const route = context({ connection: idOf('kind-a') });
    const { result, rerender } = mount({ connection: idOf('kind-a') });
    expect(result.current.record?.()).toBe(record);

    usePod.mockReturnValue({ ...ready, refreshing: true });
    rerender(route);
    expect(result.current.source.view).toBeDefined();
    expect(result.current.source.refreshing).toBe(true);
    expect(result.current.record?.()).toBeUndefined();
  });
});

describe('usePodPage: the scope lane is there from the first render', () => {
  const lane = (scope: DetailPageViewV1['scope']) => scope?.map((face) => `${face.label}: ${face.text}`);

  it('has the connection and the namespace of the Pod', () => {
    expect(lane(mount({ connection: idOf('kind-a') }).result.current.scope)).toEqual(['Connection: kind-a', 'Namespaces: checkout']);
  });

  it('says the namespace of the Pod as plain text whatever the person chose of the namespaces: it names no dimension to pick from, and the choice moves the page to no other Pod (SC1)', () => {
    const { result } = renderHook((props: ContextV1) => usePodPage(props), {
      initialProps: { ...context(), scope: [{ dimension: 'namespace', match: 'oneOf', values: ['elsewhere'] }] },
    });

    expect(result.current.scope?.[1]).toEqual({ label: 'Namespaces', icon: 'folder-tree', text: 'checkout' });
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ namespace: 'checkout', name: 'cart-api' }));
  });

  it('has the connection the page reads when the route names none, and a word for it while the connections are on their way, and when there are none', () => {
    know('kind-a');
    expect(lane(mount().result.current.scope)).toEqual(['Connection: kind-a', 'Namespaces: checkout']);
    cleanup();
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    expect(lane(mount().result.current.scope)).toEqual(['Connection: Loading…', 'Namespaces: checkout']);
    cleanup();
    connections.mockReturnValue({ connections: { data: [], isPending: false } } as never);
    expect(lane(mount().result.current.scope)).toEqual(['Connection: None', 'Namespaces: checkout']);
  });

  it('names the connection by its name and never by its id, for a route that holds an id, a stale one, or one the connections have not answered for yet', () => {
    know('kind-a', 'kind-b');
    expect(lane(mount({ connection: idOf('kind-b') }).result.current.scope)).toEqual(['Connection: kind-b', 'Namespaces: checkout']);
    cleanup();
    expect(lane(mount({ connection: 'kind-b' }).result.current.scope)).toEqual(['Connection: Choose connection', 'Namespaces: checkout']);
    cleanup();
    connections.mockReturnValue({ connections: { data: undefined, isPending: true } } as never);
    const { result } = mount({ connection: idOf('kind-b') });
    expect(lane(result.current.scope)).toEqual(['Connection: Loading…', 'Namespaces: checkout']);
    expect(JSON.stringify(result.current.scope)).not.toContain('54c660ecd1');
  });

  it('has the same two faces whatever state the page is in: a page never gains or loses its lane', () => {
    for (const state of [{ kind: 'loading' }, { kind: 'loaded' }, { kind: 'empty' }, { kind: 'failed' }, { kind: 'denied' }] as const) {
      usePod.mockReturnValue(view({ state, pod: state.kind === 'loaded' ? POD : undefined }));
      expect(mount().result.current.scope?.map((face) => face.label), state.kind).toEqual(['Connection', 'Namespaces']);
      cleanup();
    }
  });

  it('marks the Connection face as the connection (role) in every state, and no other face', () => {
    for (const state of [{ kind: 'loading' }, { kind: 'loaded' }, { kind: 'empty' }, { kind: 'failed' }, { kind: 'denied' }] as const) {
      usePod.mockReturnValue(view({ state, pod: state.kind === 'loaded' ? POD : undefined }));
      expect(mount().result.current.scope?.map((face) => face.role), state.kind).toEqual(['connection', undefined]);
      cleanup();
    }
  });

  it('says the namespace is unknown when the route has none, and does not read a Pod for it', () => {
    const { result } = mount({ params: { name: 'cart-api' } });
    expect(lane(result.current.scope)).toEqual(['Connection: kind-a', 'Namespaces: Unknown']);
    expect(result.current.source.state.kind).toBe('not-found');
    expect(result.current.source.view).toBeUndefined();
  });
});

describe('usePodPage: the state of the page', () => {
  const stateOf = (over: Partial<read.PodView>) => {
    usePod.mockReturnValue(view(over));
    const { result } = mount();
    return result.current.source;
  };

  it('is ready, with the view of the Pod, when the Pod is there', () => {
    const source = stateOf({});
    expect(source.state).toEqual({ kind: 'ready' });
    expect(source.view?.state).toEqual({ role: 'running', label: 'Running' });
    expect(source.refreshing).toBe(false);
  });

  it('is loading, with no view, while the connection is checked, started or stopped, or the namespace is read: a stopped connection is a wait, the page starts it', () => {
    for (const kind of ['connecting', 'disconnected', 'loading'] as const) {
      const source = stateOf({ state: { kind }, pod: undefined });
      expect(source.state, kind).toEqual({ kind: 'loading' });
      expect(source.view, kind).toBeUndefined();
    }
  });

  it('says the Pod is not found, with its namespace, when the namespace was read whole, it is not in it and the page never had it, and gives no title: the page\'s own, "<name> was not found", is the true one', () => {
    const source = stateOf({ state: { kind: 'empty' }, pod: undefined });
    expect(source.state).toEqual({ kind: 'not-found', message: 'Pod cart-api doesn\'t exist in namespace checkout. It may have been deleted.' });
    expect(source.state).not.toHaveProperty('title');
    expect(source.view).toBeUndefined();
  });

  it('says the Pod was deleted when the page had it and its source has since said it is gone: the title says "<name> was deleted" and the message where it no longer exists, as the mock does, and nothing that says the opposite', () => {
    const { state } = stateOf({ state: { kind: 'empty' }, pod: undefined, deleted: true });
    expect(state).toEqual({ kind: 'not-found', title: 'cart-api was deleted', message: 'It no longer exists in namespace checkout.' });
    expect(JSON.stringify(state)).not.toContain('not found');
  });

  it('says access is denied in its own words: the runtime\'s text for a denial is the host\'s fixed sentence, which says nothing', () => {
    for (const message of ['The operation could not be completed.', 'pods is forbidden', undefined]) {
      expect(stateOf({ state: { kind: 'denied', message }, pod: undefined }).state).toEqual({ kind: 'denied', message: 'You do not have access to read this Pod.' });
    }
  });

  it('says a failure with a Retry when asking again can help, and without one when it cannot', () => {
    // The runtime sends its fixed generic text for a classified cause (and a connection's raw detail for a connection that failed): the page says the cause itself.
    for (const [kind, message] of [
      ['needs-sign-in', 'The connection needs you to sign in.'],
      ['unreachable', 'The cluster did not answer.'],
      ['failed', 'The Pod could not be read.'],
    ] as const) {
      const { state } = stateOf({ state: { kind }, pod: undefined });
      expect(state).toMatchObject({ kind: 'failed', message });
      if (state.kind === 'failed') {
        state.retry?.();
      }
    }

    expect(retry).toHaveBeenCalledTimes(3);
    expect(stateOf({ state: { kind: 'unsupported' }, pod: undefined }).state).toEqual({ kind: 'failed', message: 'This cluster does not serve Pods.' });
    expect(stateOf({ state: { kind: 'not-found' }, pod: undefined }).state).toEqual({ kind: 'failed', message: 'This connection no longer exists.' });
  });

  it('does not show the runtime\'s text for a cause the data layer classified: it is fixed and generic, or the raw detail of a connection', () => {
    expect(stateOf({ state: { kind: 'unreachable', message: 'dead-east does not answer since 14:05.' }, pod: undefined }).state).toMatchObject({ kind: 'failed', message: 'dead-east does not answer since 14:05.' });
    expect(stateOf({ state: { kind: 'needs-sign-in', message: 'dial tcp 10.0.0.1:443: i/o timeout' }, pod: undefined }).state).toMatchObject({ kind: 'failed', message: 'The connection needs you to sign in.' });
  });

  it('says a failure the data layer could not classify in the runtime\'s words when it sent some', () => {
    expect(stateOf({ state: { kind: 'failed', message: 'the source stream broke' }, pod: undefined }).state).toMatchObject({ kind: 'failed', message: 'the source stream broke' });
  });

  it('keeps the view of the Pod beside a failure that came after it, and says the cause', () => {
    const source = stateOf({ state: { kind: 'loaded' }, failure: { kind: 'unreachable', message: 'dead-east does not answer since 14:05.' } });
    expect(source.state).toMatchObject({ kind: 'failed', message: 'dead-east does not answer since 14:05.' });
    expect(source.view).toBeDefined();
    const unclassified = stateOf({ state: { kind: 'loaded' }, failure: { kind: 'failed', message: 'the watch broke' } });
    expect(unclassified.state).toMatchObject({ kind: 'failed', message: 'the watch broke' });
  });

  it('keeps no view for a failure that left no Pod to show', () => {
    expect(stateOf({ state: { kind: 'failed' }, pod: undefined }).view).toBeUndefined();
  });

  it('hands over the read\'s refresh and whether one is running', () => {
    const source = stateOf({ refreshing: true });
    expect(source.refreshing).toBe(true);
    void source.refresh();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('reports the displayed Pod in a finished snapshot without a host delete command or live action record', () => {
    const record = structuredClone(RECORD);
    record.record.reference.incarnation = 'pod-original';
    record.record.sourceRevision = 'revision:927';
    const target = { reference: record.record.reference, kind: 'Pod', name: 'cart-api', scope: 'checkout', expectedRevision: 'revision:927' };
    usePod.mockReturnValue(view({ record, pod: podDetail(record), currentRecord: undefined, live: false, deleteTarget: () => target, deleteGeneration: 'pod-publication' }));

    const { result, rerender } = mount({ connection: idOf('kind-a') });
    expect(result.current.source.state.kind).toBe('ready');
    expect(result.current.record?.()).toBeUndefined();
    expect(result.current.deleteTarget?.()).toMatchObject(target);
    expect(result.current.deleteGeneration).toBe('pod-publication');

    rerender(context({ connection: idOf('kind-a'), params: { name: 'cart-api' } }));
    expect(result.current.source.state.kind).toBe('not-found');
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(result.current.deleteGeneration).toBeUndefined();

    const active = context({ connection: idOf('kind-a') });
    rerender({ ...active, route: { ...active.route, page: 'deployment' } });
    expect(result.current.source.view).toBeDefined();
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(result.current.deleteGeneration).toBeUndefined();
  });

  it('requests deletion of this exact Pod and keeps the page until its source says it is gone', () => {
    const record = structuredClone(RECORD);
    record.record.reference.incarnation = 'pod-original';
    record.record.sourceRevision = 'revision:927';
    const target = { reference: record.record.reference, kind: 'Pod', name: 'cart-api', scope: 'checkout', expectedRevision: 'revision:927' };
    const deleteResources = vi.fn<NonNullable<ContextV1['deleteResources']>>();
    const active = context({ deleteResources });
    const deleteTarget = vi.fn<NonNullable<read.PodView['deleteTarget']>>(() => target);
    usePod.mockReturnValue(view({ record, pod: podDetail(record), deleteTarget }));
    const { result, rerender } = renderHook((props: ContextV1) => usePodPage(props), { initialProps: active });
    const command = () => result.current.source.view?.commands?.danger;
    know('kind-a', 'kind-b');
    rerender(active);
    expect(result.current.source.state).toMatchObject({ kind: 'not-found', title: 'Choose a connection.' });
    expect(command()).toBeUndefined();
    expect(result.current.deleteTarget?.()).toBeUndefined();
    expect(deleteResources).not.toHaveBeenCalled();

    know('kind-a');
    rerender(active);
    expect(command()?.disabledReason).toBeUndefined();
    act(() => command()?.onSelect());
    expect(deleteResources).toHaveBeenCalledExactlyOnceWith([target]);
    expect(result.current.source.state).toEqual({ kind: 'ready' });
    expect(result.current.resourceReference).toBe(record.record.reference);

    const readDisplayed = result.current.deleteTarget;
    expect(readDisplayed?.()).toMatchObject(target);
    deleteTarget.mockReturnValue(undefined);
    expect(readDisplayed?.()).toBeUndefined();
    act(() => command()?.onSelect());
    expect(deleteResources).toHaveBeenCalledTimes(1);

    deleteTarget.mockReturnValue(target);
    usePod.mockReturnValue(view({ record, pod: podDetail(record), refreshing: true, deleteTarget }));
    rerender(active);
    expect(result.current.resourceReference).toBe(record.record.reference);
    expect(result.current.deleteTarget?.()).toBeUndefined();
    act(() => command()?.onSelect());
    expect(deleteResources).toHaveBeenCalledTimes(1);

    usePod.mockReturnValue(view({ state: { kind: 'empty' }, record: undefined, pod: undefined, deleted: true }));
    rerender(active);
    expect(result.current.source.state).toMatchObject({ kind: 'not-found', title: 'cart-api was deleted' });
    expect(result.current.resourceReference).toBeUndefined();
    expect(result.current.scope?.map((face) => face.text)).toEqual(['kind-a', 'checkout']);

    const replacement = structuredClone(record);
    replacement.record.reference.incarnation = 'pod-replacement';
    usePod.mockReturnValue(view({ record: replacement, pod: podDetail(replacement) }));
    rerender(active);
    expect(result.current.source.state.kind).toBe('ready');
    expect(result.current.resourceReference?.incarnation).toBe('pod-replacement');
  });
});

describe('detailState: the Pods data layer\'s words for the connection and the read, in the detail page\'s', () => {
  it('has a state for every state of the read: none is left to fall through', () => {
    const kinds = ['connecting', 'disconnected', 'needs-sign-in', 'denied', 'unreachable', 'not-found', 'failed', 'unsupported', 'loading', 'empty', 'loaded'] as const;
    for (const kind of kinds) {
      expect(detailState(view({ state: { kind } }), 'checkout', 'cart-api').kind, kind).toMatch(/^(loading|ready|not-found|denied|failed)$/);
    }
  });
});

describe('usePodPage: the age of the Pod in the header, kept by the page\'s one clock', () => {
  it('says how long ago the Pod was created, in one unit', () => {
    const { result } = mount();
    expect(result.current.source.view?.facts).toEqual([{ text: 'checkout' }, { text: 'node-1' }, { text: '8m' }]);
  });
});

describe('usePodPage: the connection it starts (a development shortcut: a read never connects, plan D4)', () => {
  it('starts a connection it finds stopped, once', () => {
    usePod.mockReturnValue(view({ state: { kind: 'disconnected' }, pod: undefined }));
    const { rerender } = mount();
    expect(connect).toHaveBeenCalledTimes(1);
    rerender(context());
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('starts nothing for a connection that is up, connecting, or failed', () => {
    for (const state of [{ kind: 'loaded' }, { kind: 'connecting' }, { kind: 'unreachable' }] as const) {
      usePod.mockReturnValue(view({ state }));
      mount();
      cleanup();
    }

    expect(connect).not.toHaveBeenCalled();
  });
});

describe('usePodPage: the Logs command of the header (P1b-3b)', () => {
  const started = { ...object, status: { phase: 'Running', containerStatuses: [{ name: 'app', state: { running: { startedAt: new Date(NOW - 60_000).toISOString() } } }] } };
  const startedRecord = { ...hostRecord(started), route: { connection: idOf('kind-a') } };
  const session = { id: 'session-1' } as unknown as runtime.LogSession;

  /** A panel handle that records what it is asked, and the one command of the header the page gives for Logs. */
  function pressed(over: Parameters<typeof context>[0] = {}) {
    const open = vi.fn<PanelHostV1['logs']['open']>(() => ({ id: 'session-1', close: vi.fn() }));
    const mounted = mount({ panel: { logs: { open } }, ...over });
    const command = mounted.result.current.source.view?.commands?.primary;
    return { open, command, mounted };
  }

  beforeEach(() => {
    usePod.mockReturnValue(view({ pod: podDetail(startedRecord), record: startedRecord }));
    openLogSession.mockReturnValue(session);
  });

  it('opens a session in the Logs tool through the host\'s panel handle for the Pod the page shows, named by the connection the page reads and keyed by its id', () => {
    const { open, command } = pressed();
    expect(command).toMatchObject({ id: 'logs', label: 'Logs' });
    expect(command?.disabledReason).toBeUndefined();
    command?.onSelect();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        id: podLogTargetId(idOf('kind-a'), 'checkout', 'cart-api'),
        title: 'cart-api',
        scope: 'kind-a',
        // The Pod's record by its address key and type: what the host draws the session's tab and card as.
        resource: {
          label: 'Pod cart-api',
          kind: 'Pod',
          icon: 'box',
          addressKey: startedRecord.addressKey,
          type: { provider: 'kubernetes', type: 'k8s:/pods' },
          route: { page: 'pod', connection: undefined, params: { namespace: 'checkout', name: 'cart-api' } },
        },
      }),
    );
    const handed = open.mock.calls[0]?.[0];
    expect(handed?.id).toBe('pod/kind-a-54c660ecd1/checkout/cart-api');
    expect(handed?.scope).not.toContain('54c660ecd1');
  });

  it('names the connection as the scope lane does: the one the page reads, when the route names none', () => {
    know('kind-a');
    const { open, command } = pressed();
    command?.onSelect();
    expect(open.mock.calls[0]?.[0].scope).toBe('kind-a');
    expect(open.mock.calls[0]?.[0].scope).toBe(mount().result.current.scope?.[0]?.text);
  });

  it('hands the Logs session the name of the connection the route asks for, and two connections of one name stay two targets by their ids', () => {
    know('kind-a', 'kind-b');
    const second = { ...hostRecord(started), route: { connection: idOf('kind-b') } };
    usePod.mockReturnValue(view({ pod: podDetail(second), record: second }));
    const { open, command } = pressed({ connection: idOf('kind-b') });
    command?.onSelect();
    expect(open.mock.calls[0]?.[0].scope).toBe('kind-b');
    expect(open.mock.calls[0]?.[0].id).toBe(podLogTargetId(idOf('kind-b'), 'checkout', 'cart-api'));

    const twin = [
      { id: 'prod-aaaaaaaaaa', name: 'prod', labels: { 'kubeconfig.path': '~/.kube/config' }, data: { context: 'prod' } },
      { id: 'prod-bbbbbbbbbb', name: 'prod', labels: { 'kubeconfig.path': '~/work/other' }, data: { context: 'prod' } },
    ];
    connections.mockReturnValue({ connections: { data: twin, isPending: false } } as never);
    const targets = ['prod-aaaaaaaaaa', 'prod-bbbbbbbbbb'].map((id) => {
      const record = { ...hostRecord(started), route: { connection: id } };
      usePod.mockReturnValue(view({ pod: podDetail(record), record }));
      const twinOpen = pressed({ connection: id });
      twinOpen.command?.onSelect();
      cleanup();
      return twinOpen.open.mock.calls[0]?.[0];
    });
    expect(targets.map((target) => target?.scope)).toEqual(['prod · config', 'prod · other']);
    expect(new Set(targets.map((target) => target?.id)).size).toBe(2);
  });

  it('opens the session of the Pod\'s own record when the host asks for it, through the plugin it is installed under, and never the stream of the earlier contract', () => {
    const { open, command } = pressed({ plugin: 'kubernetes-qa' });
    command?.onSelect();
    expect(openLogSession).not.toHaveBeenCalled();
    const feed = open.mock.calls[0]?.[0].open();
    expect(feed).toBe(session);
    expect(openLogSession).toHaveBeenCalledWith({
      plugin: 'kubernetes-qa',
      connection: idOf('kind-a'),
      origins: [{ resourceKey: 'k8s:/pods', resourceId: 'cart-api', resourceData: runtime.exactBody(startedRecord.record), reference: startedRecord.record.reference, route: startedRecord.route }],
      follow: true,
      tailBudget: 1000,
      sourceVisual: expect.any(Function),
    });
    // A source is drawn as the part of the Pod its container is, the key the backend resolves a container's visual under; a source that is no container has none.
    const sourceVisual = openLogSession.mock.calls[0]?.[0].sourceVisual;
    expect(sourceVisual?.({ id: 'app', label: 'app', labels: { pod: 'cart-api', container: 'app' } })).toEqual({ visual: `res:${startedRecord.addressKey}#container/app` });
    expect(sourceVisual?.({ id: 'pod', label: 'pod', labels: { pod: 'cart-api' } })).toBeUndefined();
    expect(openLogStream).not.toHaveBeenCalled();
  });

  it('says this host cannot show logs when the host gave the page no panel handle', () => {
    const command = mount().result.current.source.view?.commands?.primary;
    expect(command?.disabledReason).toBe('This version of Omniview cannot show logs here.');
  });

  it('says no container has started for a Pod that has none, the Pods\' own words for a Pod that was never run', () => {
    usePod.mockReturnValue(view());
    const { open, command } = pressed();
    expect(command?.disabledReason).toBe('No container of this Pod has started, so it has no logs yet.');
    command?.onSelect();
    expect(open).not.toHaveBeenCalled();
  });

  it('gives the Pod\'s Logs command a reason that follows the Pod: the Pod that starts a container is the next render\'s enabled command', () => {
    usePod.mockReturnValue(view());
    const open = vi.fn<PanelHostV1['logs']['open']>(() => undefined);
    const { result, rerender } = mount({ panel: { logs: { open } } });
    expect(result.current.source.view?.commands?.primary?.disabledReason).toBe('No container of this Pod has started, so it has no logs yet.');
    usePod.mockReturnValue(view({ pod: podDetail(startedRecord), record: startedRecord }));
    rerender(context({ panel: { logs: { open } } }));
    expect(result.current.source.view?.commands?.primary?.disabledReason).toBeUndefined();
  });

  it('offers Logs without a Delete control when the host supplies only Logs', () => {
    const { command, mounted } = pressed();
    expect(command?.disabledReason).toBeUndefined();
    const { commands } = mounted.result.current.source.view ?? {};
    expect(commands?.secondary?.[0]?.disabledReason).toBe('This version of Omniview cannot open a Pod shell.');
    expect(commands?.danger).toBeUndefined();
  });
});

describe('the Shell command of the actual Pod detail page', () => {
  it('launches the verified Pod from its explicit connection, never a retained preview or a connection fallback', () => {
    const { namespace, name } = object.metadata;
    const uid = 'uid-cart';
    const record = hostRecord({
      ...object,
      kind: 'Pod',
      metadata: { ...object.metadata, uid },
      status: {
        phase: 'Running',
        containerStatuses: [
          {
            name: 'app',
            containerID: 'containerd://actual',
            restartCount: 1,
            state: { running: {} },
          },
        ],
      },
    });
    record.route.connection = idOf('kind-a');
    record.record.reference.incarnation = uid;
    const verified = view({ record, pod: podDetail(record), currentRecord: record });
    usePod.mockReturnValue(verified);
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((original) =>
      original === record ? root : undefined,
    );
    const open = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>(async () => undefined);
    const panel = { logs: { open: vi.fn() }, terminal: { open } };
    const active = { panel, connection: record.route.connection };
    const { result, rerender } = mount(active);
    const shell = () => result.current.source.view?.commands?.secondary?.[0];
    expect(shell()?.disabledReason).toBeUndefined();
    act(() => shell()?.onSelect());
    const target = { container: 'app', containerID: 'containerd://actual', containerRestart: '1' };
    expect(open).toHaveBeenCalledWith({
      record,
      route: { page: 'pod', params: { namespace, name, ...target } },
      params: target,
      title: 'cart-api/app',
    });
    for (const props of [
      { panel },
      { ...active, plugin: 'kubernetes-channel' },
      { ...active, params: { namespace, name, connection: 'conflict' } },
    ]) {
      rerender(context(props));
      expect(shell()?.disabledReason).toBeTruthy();
      act(() => shell()?.onSelect());
    }
    rerender(context({ panel, connection: 'gone' }));
    expect(shell()).toBeUndefined();
    for (const stale of [
      { currentRecord: undefined },
      { refreshing: true },
      { failure: { kind: 'failed' as const } },
    ]) {
      usePod.mockReturnValue({ ...verified, ...stale });
      rerender(context(active));
      expect(shell()?.disabledReason).toBeTruthy();
      act(() => shell()?.onSelect());
    }
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('usePodPage: the commands that act on one of the Pod\'s containers', () => {
  const uid = 'uid-cart';
  const instance = (name: string, id: string) => ({ name, containerID: `containerd://${id}`, restartCount: 0, state: { running: {} } });
  const several = {
    ...object,
    kind: 'Pod',
    metadata: { ...object.metadata, uid },
    spec: {
      ...object.spec,
      containers: [{ name: 'app', ports: [{ name: 'http', containerPort: 8080 }] }, { name: 'sidecar', ports: [{ name: 'metrics', containerPort: 9090 }] }],
      initContainers: [{ name: 'migrate' }],
    },
    status: {
      phase: 'Running',
      containerStatuses: [instance('app', 'a'), { ...instance('sidecar', 'b'), state: { waiting: { reason: 'ImagePullBackOff' } } }],
      initContainerStatuses: [{ name: 'migrate', state: { terminated: { reason: 'Completed', exitCode: 0 } } }],
    },
  };

  function mounted() {
    const record = hostRecord(several);
    record.route.connection = idOf('kind-a');
    record.record.reference.incarnation = uid;
    usePod.mockReturnValue(view({ record, pod: podDetail(record), currentRecord: record }));
    const root = Object.freeze({}) as runtime.ExtensionRootV1;
    vi.mocked(runtime.extensionRootOf).mockImplementation((original) => (original === record ? root : undefined));
    const logsOpen = vi.fn<PanelHostV1['logs']['open']>(() => ({ id: 'session-1', close: vi.fn() }));
    const terminalOpen = vi.fn<NonNullable<PanelHostV1['terminal']>['open']>(async () => undefined);
    const forward = vi.fn<NonNullable<PanelHostV1['ports']>['forward']>(() => new Promise(() => undefined));
    const page = mount({ panel: { logs: { open: logsOpen }, terminal: { open: terminalOpen }, ports: { forward } }, connection: record.route.connection });
    const commands = page.result.current.source.view?.commands;
    return { record, logsOpen, terminalOpen, commands };
  }

  it('gives Logs and Shell their containers as the menus of their own buttons, and the overflow menu holds none of them', () => {
    const { commands } = mounted();
    expect(commands?.primary?.menu?.map((item) => item.id)).toEqual(['logs:all', 'logs:separator', 'logs:regular', 'logs:init']);
    expect(commands?.secondary?.[0]?.disabledReason).toBeUndefined();
    expect(commands?.secondary?.[0]?.menu).toEqual([
      {
        kind: 'group',
        id: 'shell:containers',
        label: 'Containers',
        items: [
          { kind: 'action', id: 'shell:app', label: 'app', icon: 'box', visual: { visual: expect.stringMatching(/#container\/app$/) }, metadata: 'Running', onSelect: expect.any(Function) },
          {
            kind: 'action',
            id: 'shell:sidecar',
            label: 'sidecar',
            icon: 'box',
            visual: { visual: expect.stringMatching(/#container\/sidecar$/) },
            metadata: 'ImagePullBackOff',
            disabled: 'A shell needs a running container; this one is waiting (ImagePullBackOff)',
            onSelect: expect.any(Function),
          },
        ],
      },
    ]);
    expect(commands?.menu?.map((item) => item.label)).toEqual(['Forward port']);
  });

  it('opens the logs of the container chosen in a session of its own, and the shell of the container chosen in the Pod\'s own record', () => {
    const { record, logsOpen, terminalOpen, commands } = mounted();
    const logsItems = commands?.primary?.menu?.flatMap((item) => (item.kind === 'group' ? item.items : [item])) ?? [];
    const logsApp = logsItems.find((item) => item.id === 'logs:regular:app');
    if (logsApp?.kind !== 'action') throw new Error('Logs has no app');
    logsApp.onSelect();
    expect(logsOpen).toHaveBeenCalledWith(expect.objectContaining({ id: `pod/${idOf('kind-a')}/checkout/cart-api/app`, title: 'cart-api/app', scope: 'kind-a' }));
    const [group] = commands?.secondary?.[0]?.menu ?? [];
    const shellApp = group?.kind === 'group' ? group.items[0] : undefined;
    if (shellApp?.kind !== 'action') throw new Error('Shell has no app');
    act(() => shellApp.onSelect());
    const target = { container: 'app', containerID: 'containerd://a', containerRestart: '0' };
    expect(terminalOpen).toHaveBeenCalledWith({ record, route: { page: 'pod', params: { namespace: 'checkout', name: 'cart-api', ...target } }, params: target, title: 'cart-api/app' });
  });

  it('is drawn by the kit\'s header as two menu buttons that open the containers, with the reason a container cannot be chosen, and one submenu of the ports in the overflow menu', () => {
    const { commands, logsOpen, terminalOpen } = mounted();
    render(
      <MenuHost>
        <PageHeader title="cart-api" commands={commands} />
      </MenuHost>,
    );
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-haspopup', 'menu');
    expect(screen.getByRole('button', { name: 'Shell' })).toHaveAttribute('aria-haspopup', 'menu');

    fireEvent.click(screen.getByRole('button', { name: 'Shell' }));
    const shell = screen.getByRole('menu');
    const sidecar = within(shell).getByRole('menuitem', { name: 'sidecar' });
    expect(sidecar).toHaveAttribute('aria-disabled', 'true');
    expect(sidecar).toHaveAttribute('aria-description', expect.stringContaining('A shell needs a running container; this one is waiting (ImagePullBackOff)'));
    fireEvent.click(within(shell).getByRole('menuitem', { name: 'app' }));
    expect(terminalOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'migrate' }));
    expect(logsOpen).toHaveBeenCalledWith(expect.objectContaining({ id: `pod/${idOf('kind-a')}/checkout/cart-api/migrate`, title: 'cart-api/migrate' }));

    fireEvent.click(screen.getByRole('button', { name: /more actions/i }));
    const overflow = screen.getByRole('menu');
    expect(within(overflow).getByRole('menuitem', { name: 'Forward port' })).toHaveAttribute('aria-haspopup', 'menu');
    expect(within(overflow).queryByRole('menuitem', { name: /open shell in/i })).toBeNull();
  });
});

describe('usePodPage: the three Pod points', () => {
  const uid = 'uid-cart';
  const manifest = { ...object, apiVersion: 'v1', kind: 'Pod', metadata: { ...object.metadata, uid, labels: { 'app.kubernetes.io/instance': 'guestbook' } } };
  const active = { connection: idOf('kind-a') };
  /** The Pod the way the page finds it: its own record, in the connection the route names, with the incarnation the native record gives it. */
  function located() {
    const record = hostRecord(manifest);
    record.route.connection = active.connection;
    record.record.reference.incarnation = uid;
    return record;
  }
  const readOf = (record: runtime.HostRecord, over: Partial<read.PodView> = {}) => view({ record, pod: podDetail(record), currentRecord: record, ...over });
  const shownBy = (props: Parameters<typeof context>[0]) => mount(props).result.current.source.view;

  it('places the tab strip, the header menu and an Overview card for the located Pod with its facts, and names its uid as the scope key: the key a row of the list names the Pod by', () => {
    const record = located();
    usePod.mockReturnValue(readOf(record));
    const shown = shownBy(active);
    const facts = podFacts(podDetail(record), undefined);
    expect(facts).toBeDefined();
    expect(shown).toMatchObject({
      extensionScopeKey: uid,
      tabOutlet: { point: podTabs.id, context: facts },
      headerMenuOutlet: { point: podActions.id, context: facts },
    });
    // The Overview card is given the very facts of the tab and of the header menu: the same Pod, said the same.
    expect(shown?.tabs.overview).toMatchObject({ kind: 'overview', outlets: [{ point: podOverview.id, context: facts }] });
    expect(listDefinition(podDefinition, detailTarget).rowDetail?.(podDefinition.model.row(record))?.key).toBe(shown?.extensionScopeKey);
  });

  it('tells the contributors what the connection serves once that is known, and nothing before', () => {
    const record = located();
    usePod.mockReturnValue(readOf(record));
    const facts = () => shownBy(active)?.tabOutlet?.context;
    expect(facts()).not.toHaveProperty('clusterCapabilities');
    // The connection's facts are read for a Pod that is on screen and read, and not while the page is still loading it.
    expect(runtime.useConnectionMetadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: active.connection, enabled: true });
    usePod.mockReturnValue(readOf(record, { state: { kind: 'loading' } }));
    shownBy(active);
    expect(runtime.useConnectionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    usePod.mockReturnValue(readOf(record));
    vi.mocked(runtime.useConnectionMetadata).mockReturnValue({
      supported: true,
      transportAvailable: true,
      isLoading: false,
      error: undefined,
      snapshot: { active: true, refreshing: false, entries: { 'kubernetes.capabilities': { state: 'current', value: 'argo,metrics', observedAt: '' } } },
      refresh: vi.fn(),
    } as never);
    expect(facts()).toMatchObject({ clusterCapabilities: ['argo', 'metrics'] });
  });

  it('places nothing while the page is refreshing, has failed, shows a retained Pod, or is not the located Pod of the plugin\'s own connection', () => {
    const record = located();
    const none = (props: Parameters<typeof context>[0]) => {
      const shown = shownBy(props);
      expect(shown).toBeDefined();
      for (const member of ['extensionScopeKey', 'tabOutlet', 'headerMenuOutlet']) {
        expect(shown, member).not.toHaveProperty(member);
      }

      expect(shown?.tabs.overview).not.toHaveProperty('outlets');
    };
    for (const stale of [{ refreshing: true }, { failure: { kind: 'failed' as const, message: undefined } }, { currentRecord: undefined }]) {
      usePod.mockReturnValue(readOf(record, stale));
      none(active);
    }

    usePod.mockReturnValue(readOf(record));
    expect(shownBy({ connection: 'gone' })).toBeUndefined();
    for (const props of [{}, { ...active, plugin: 'kubernetes-qa' }, { ...active, params: { namespace: 'checkout', name: 'cart-api', connection: 'conflict' } }]) {
      none(props);
    }
  });

  it('places the three points for a Pod that has no phase yet too, the Overview card with the facts it has and none made up', () => {
    const record = hostRecord({ ...manifest, status: {} });
    record.route.connection = active.connection;
    record.record.reference.incarnation = uid;
    usePod.mockReturnValue(readOf(record));
    const shown = shownBy(active);
    expect(shown).toMatchObject({ extensionScopeKey: uid, tabOutlet: { point: podTabs.id }, headerMenuOutlet: { point: podActions.id } });
    expect(shown?.tabs.overview).toMatchObject({ kind: 'overview', outlets: [{ point: podOverview.id, context: shown?.tabOutlet?.context }] });
    expect(shown?.tabOutlet?.context).not.toHaveProperty('phase');
  });
});

describe('usePodPage: the Forward port entries of the header (PF3)', () => {
  const serving = { ...object, spec: { ...object.spec, containers: [{ name: 'app', image: 'busybox:1', ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { name: 'metrics', containerPort: 9090, protocol: 'TCP' }] }] } };
  const servingRecord = { ...hostRecord(serving), route: { connection: idOf('kind-a') } };

  /** The page on a panel handle whose `forward` is a recorder that never answers, and the menu of its header. */
  function offered(over: Parameters<typeof context>[0] = {}) {
    const forward = vi.fn<NonNullable<PanelHostV1['ports']>['forward']>(() => new Promise(() => undefined));
    const mounted = mount({ panel: { logs: { open: vi.fn() }, ports: { forward } }, ...over });
    return { forward, mounted };
  }

  beforeEach(() => {
    usePod.mockReturnValue(view({ pod: podDetail(servingRecord), record: servingRecord }));
  });

  it('offers only declared ports in the local overflow and uses the displayed Pod reference', () => {
    const { forward, mounted } = offered();
    const menu = mounted.result.current.source.view?.commands?.menu;
    expect(menu?.map((item) => item.label)).toEqual(['Forward port']);
    const ports = menu?.[0]?.items ?? [];
    expect(ports.map((item) => (item.kind === 'action' ? item.label : item.kind))).toEqual(['Forward port 8080 (http)…', 'Forward port 9090 (metrics)…']);
    const second = ports[1];
    if (second?.kind !== 'action') throw new Error('no second port');
    act(() => {
      second.onSelect();
    });
    startForward(mounted.result.current.source.view?.layer);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith({ resourceId: 'cart-api', resourceKey: 'k8s:/pods', reference: servingRecord.record.reference, remotePort: 9090, protocol: 'TCP' });
  });

  it('says in the header\'s operation slot that it is forwarding once the press has asked, and has no operation before', () => {
    const { mounted } = offered();
    expect(mounted.result.current.source.view).not.toHaveProperty('operation');
    const first = mounted.result.current.source.view?.commands?.menu?.[0]?.items?.[0];
    if (first?.kind !== 'action') throw new Error('no first port');
    act(() => {
      first.onSelect();
    });
    startForward(mounted.result.current.source.view?.layer);
    expect(mounted.result.current.source.view?.operation).toMatchObject({ state: 'running', text: 'Forwarding port 8080 of cart-api' });
  });

  it('offers no port choices without the host forwarder or a declared TCP port', () => {
    const bare = mount({ panel: { logs: { open: vi.fn() } } });
    expect(bare.result.current.source.view?.commands?.menu).toBeUndefined();
    cleanup();
    usePod.mockReturnValue(view());
    const quiet = offered();
    expect(quiet.mounted.result.current.source.view?.commands?.menu).toBeUndefined();
  });
});

describe('podPage: what it contributes', () => {
  it('keeps Overview first, followed by Containers, Permissions and Editor', () => {
    expect(podPage.kind).toBe('detail');
    expect(podPage.usePage).toBe(usePodPage);
    expect(podPage.definition).toBe(podPageDefinition);
    expect(podPage.usePrefetch).toBeTypeOf('function');
    expect(podPageDefinition).toEqual({
      kind: 'Pod',
      tile: { icon: 'box', tone: 'blue', type: 'type:kubernetes/k8s:/pods' },
      identity: { name: 'name', facets: ['namespace'] },
      list: { page: 'pods', label: 'Pods' },
      tabs: [{ id: 'overview', label: 'Overview' }, { id: 'containers', label: 'Containers' }, { id: 'permissions', label: 'Permissions' }, { id: 'events', label: 'Events' }, { id: 'editor', label: 'Editor', icon: 'code' }],
      tabPoints: [podTabs.id],
    });
  });

  it('has a view for every tab it declares: a tab of the definition that the view lacks would show nothing', () => {
    const { view: shown } = mount().result.current.source;
    expect(Object.keys(shown?.tabs ?? {})).toEqual(podPageDefinition.tabs.map((tab) => tab.id));
  });

  it('puts the number of the Pod\'s containers on the Containers tab, and gives it content of the plugin\'s own', () => {
    const { view: shown } = mount().result.current.source;
    expect(shown?.counts).toEqual({ containers: 1 });
    expect(shown?.tabs.containers?.kind).toBe('custom');
  });

  it('keeps the Containers tab while a failure comes after the Pod, as it keeps the Overview', () => {
    usePod.mockReturnValue(view({ state: { kind: 'loaded' }, failure: { kind: 'unreachable' } }));
    const { view: shown } = mount().result.current.source;
    expect(Object.keys(shown?.tabs ?? {})).toEqual(['overview', 'containers', 'permissions', 'events', 'editor']);
  });

  it('does not mount a read-only permission lookup for a retained Pod', () => {
    usePod.mockReturnValue(view({ failure: { kind: 'unreachable' } }));
    const permissions = mount().result.current.source.view?.tabs.permissions;
    if (permissions?.kind !== 'custom') throw new Error('Expected a custom Permissions tab');
    render(permissions.content);
    expect(screen.getByText('Permissions unavailable')).toBeInTheDocument();
  });
});

describe('usePodPage: a route that names a connection which is not in the kubeconfig any more', () => {
  it('reads nothing and says which one is gone, not that the Pod is', () => {
    know('dev', 'kind-a');
    const { result } = mount({ connection: 'prod-0123456789' });
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'not-found', title: 'prod is not in the kubeconfig any more. Choose another connection.', message: 'Nothing was read.' });
  });
});

describe('usePodPage: a route that names no connection, where there are several', () => {
  it('reads none and asks for one', () => {
    know('dev', 'kind-a');
    const { result } = mount();
    expect(usePod).toHaveBeenLastCalledWith(expect.objectContaining({ connectionID: undefined }));
    expect(result.current.source.state).toEqual({ kind: 'not-found', title: 'Choose a connection.', message: 'Nothing was read.' });
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('the crash row of the Pod page', () => {
  it('says the last line the stopped container wrote, as the page of its workload does', () => {
    const crashing = { name: 'app', ready: false, restartCount: 4, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 2 } } };
    const record = { ...hostRecord({ ...object, status: { phase: 'Running', containerStatuses: [crashing] } }), route: { connection: idOf('kind-a') } };
    let lines = ['panic: DATABASE_URL is not set', 'exit status 2'].map((text, seq) => ({ seq, text, source: '', origin: 'current' }));
    openLogSession.mockReturnValue({
      read: () => {
        const taken = lines;
        lines = [];
        return { lines: taken, held: 0 };
      },
      subscribe: () => () => undefined,
      close: async () => undefined,
    } as never);
    usePod.mockReturnValue(view({ pod: podDetail(record), record, currentRecord: record }));

    const page = mount();

    const overview = page.result.current.source.view?.tabs.overview;
    const problem = (overview?.kind === 'overview' ? overview.sections.find((section) => section.id === 'problem') : undefined) as { rows: ReadonlyArray<{ readonly detail?: string }> };
    expect(problem.rows).toMatchObject([{ word: 'CrashLoopBackOff', subject: 'app', detail: 'panic: DATABASE_URL is not set' }]);
    // It waits to start again: the log under its name is that of the run that ended.
    expect(openLogSession.mock.calls.at(-1)![0]).toMatchObject({ follow: false });
    expect(openLogSession.mock.calls.at(-1)![0]).not.toMatchObject({ previous: true });
  });
});
