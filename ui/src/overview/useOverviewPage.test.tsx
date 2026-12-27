import { formatTime, type Cell, type SignalStatus } from '@omniviewdev/kit';
import type { ContextV1, DetailKvSection, DetailListSection, DetailPageViewV1, DetailTableSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, SignalQuery, SignalQueryOptions } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';

import { uncovered } from '../attention/failing';
import { checked, finding, findingsHost, mutedOn, unchecked } from '../attention/testing';
import { KINDS, detailTarget } from '../kinds';
import { cronJobDefinition } from '../kinds/cronjobs/definition';
import { daemonSetDefinition } from '../kinds/daemonsets/definition';
import { deploymentDefinition } from '../kinds/deployments/definition';
import { valueText } from '../kinds/detail/testing';
import { jobDefinition } from '../kinds/jobs/definition';
import { listPage } from '../kinds/list';
import { namespaceDefinition } from '../kinds/namespaces/definition';
import { useNamespaceFailing } from '../kinds/namespaces/useNamespaceFailing';
import { nodeDefinition } from '../kinds/nodes/definition';
import { persistentVolumeClaimDefinition } from '../kinds/persistentvolumeclaims/definition';
import { podDefinition } from '../kinds/pods/definition';
import { statefulSetDefinition } from '../kinds/statefulsets/definition';
import { storageClassDefinition } from '../kinds/storageclasses/definition';
import { hostRecord } from '../kinds/testing';
import { MAX_NAMESPACE_READS } from '../sidebar/scope';
import { fake, hooks, type FakeRead } from '../sidebar/testing';

import { forgetAll } from './held';
import type { WorkloadRow } from './model';
import { useOverviewPage } from './useOverviewPage';

// The overview's one data hook (the contribution contract's `usePage` of an overview page): which connection it reads, the nine kinds it reads and the connection's facts, and the state it hands the host. The runtime is
// a fake that keeps count of the reads it is asked for (`sidebar/testing.ts`): a read starts when a request key appears, is in flight until the test answers it, and is dropped, cancelled if it is in flight, when
// its last observer goes, as the real binding does when its last reader leaves. What is under test is what the page opens and hands the host; what each section says of what it is given is `model.test.ts`, and how it
// draws is `view.test.tsx`. The factory loads the fakes itself: `vi.mock` is hoisted above the imports of this file, which a static import of the fakes could not be seen from.
// What the host's signals answer of a Node, by its name. Nothing by default: the metrics API has no sample of it.
const signals = vi.hoisted(() => ({ off: false, last: false, loading: false, asked: [] as unknown[], events: [] as unknown[], warnings: [] as unknown[], of: (_node: string, _signal: string): { status: string; value?: number } => ({ status: 'missing' }) }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('../sidebar/testing');
  const useSignalQuery = (options: SignalQueryOptions): SignalQuery => {
    signals.asked.push(options);
    return {
      phase: signals.off ? 'idle' : signals.loading ? 'loading' : 'ready',
      error: undefined,
      stale: false,
      off: signals.off,
      refresh: () => undefined,
      // With `last`, what was read of a Node a moment ago is current.
      lastOf: () => (signals.last ? { result: { status: 'ok', message: undefined, truncated: false, series: [{ labels: [], unit: undefined, display: undefined, times: [1], values: [1] }] }, readAt: Date.now(), old: false } : undefined),
      resultOf: (subject, signal) => {
        if (signals.off || signals.loading) {
          return undefined;
        }

        const { status, value } = signals.of(subject.reference.address.id, signal);
        const series = value === undefined ? [] : [{ labels: [], unit: undefined, display: undefined, times: [1], values: [value] }];
        return { status: status as SignalStatus, message: undefined, series, truncated: false };
      },
    };
  };
  const useSignalEvents = (options: unknown) => {
    signals.events.push(options);
    return { phase: 'ready', error: undefined, events: signals.warnings, incomplete: false, refresh: () => undefined };
  };
  return { ...actual, ...fakes, useSignalQuery, useSignalEvents };
});

/** The page as the host mounts it: a component that runs the page's hook. */
function Page({ context }: { readonly context: ContextV1 }) {
  useOverviewPage(context);
  return null;
}

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const MINUTE = 60_000;
const iso = (ago: number) => new Date(NOW - ago).toISOString();

/** The nine kinds the page reads, in the order it reads them, and the types of their reads. */
const READ = [podDefinition, deploymentDefinition, statefulSetDefinition, daemonSetDefinition, jobDefinition, cronJobDefinition, persistentVolumeClaimDefinition, nodeDefinition, namespaceDefinition];
const TYPES = READ.map((kind) => kind.type);

const CONTEXT: ContextV1 = { plugin: 'kubernetes', route: { page: 'overview', connection: 'kind-a', params: {} } };
const mount = (context: ContextV1 = CONTEXT) => renderHook((props: ContextV1) => useOverviewPage(props), { initialProps: context });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  fake.reset(KINDS);
  signals.warnings = [];
  forgetAll();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// --- what a cluster serves ---------------------------------------------------------------------------------------------------------------------------------------------

const records = (type: string, objects: readonly unknown[]): readonly HostRecord[] => objects.map((object, index) => hostRecord(object, `${type}:${index}`, type));

const pod = (name: string, status: Record<string, unknown>, namespace = 'shop') => ({ metadata: { name, namespace, creationTimestamp: iso(60 * MINUTE) }, spec: { containers: [{ name: 'app' }] }, status });
const running = (ready: boolean) => ({ phase: 'Running', containerStatuses: [{ name: 'app', ready, restartCount: 0, state: { running: {} } }] });
const crashing = { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }] };
const deployment = (name: string, replicas: number, ready: number) => ({ metadata: { name, namespace: 'shop' }, spec: { replicas }, status: { readyReplicas: ready, availableReplicas: ready, updatedReplicas: replicas } });
const node = (name: string, ready: 'True' | 'False') => ({ metadata: { name }, status: { conditions: [{ type: 'Ready', status: ready }], nodeInfo: { kubeletVersion: 'v1.35.0' } } });
const claim = (name: string, phase: string, age: number) => ({ metadata: { name, namespace: 'shop', creationTimestamp: iso(age) }, status: { phase } });
const failedJob = { metadata: { name: 'migrate', namespace: 'shop' }, spec: { completions: 1 }, status: { failed: 1, conditions: [{ type: 'Failed', status: 'True' }] } };

/** A cluster with trouble in it: a Pod in CrashLoopBackOff and one that is not ready, a Deployment short of replicas, a Job that failed, a Node that is down and a claim that has waited ten minutes. */
const TROUBLE: Readonly<Record<string, readonly HostRecord[]>> = {
  [podDefinition.type]: records(podDefinition.type, [pod('api-1', crashing), pod('api-2', running(false)), pod('web-1', running(true)), pod('web-2', running(true))]),
  [deploymentDefinition.type]: records(deploymentDefinition.type, [deployment('api', 3, 1), deployment('web', 2, 2)]),
  [jobDefinition.type]: records(jobDefinition.type, [failedJob]),
  [nodeDefinition.type]: records(nodeDefinition.type, [node('node-1', 'True'), node('node-2', 'False'), node('node-3', 'True')]),
  [persistentVolumeClaimDefinition.type]: records(persistentVolumeClaimDefinition.type, [claim('data', 'Pending', 10 * MINUTE), claim('logs', 'Bound', 60 * MINUTE)]),
  [namespaceDefinition.type]: records(namespaceDefinition.type, Array.from({ length: 12 }, (_, index) => ({ metadata: { name: `ns-${index}` }, status: { phase: 'Active' } }))),
};

type Answers = Readonly<Record<string, readonly HostRecord[]>>;

/** Answers the reads in flight: for each type the records the test gives it (none, when it gives none), the whole collections, and with `firsts` the first pages too. */
function answer(answers: Answers = {}, { collections = true, firsts = false }: { readonly collections?: boolean; readonly firsts?: boolean } = {}): void {
  act(() => {
    for (const read of fake.pending()) {
      if ((read.collection && collections) || (!read.collection && firsts)) {
        fake.answer(read, { records: answers[read.type] ?? [] });
      }
    }
  });
}

const FORBIDDEN = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };
const UNAVAILABLE = { type: 'omniview:connection/failed', title: 'x', status: 503, detail: 'The cluster did not answer.', code: 'UNAVAILABLE' };

/** Fails the collection read of a type. */
function fail(type: string, error: unknown): void {
  const read = fake.pending((candidate) => candidate.type === type && candidate.collection)[0];
  if (read === undefined) {
    throw new Error(`no collection of ${type} is in flight`);
  }

  act(() => {
    fake.answer(read, { error });
  });
}

// --- what the page hands the host ---------------------------------------------------------------------------------------------------------------------------------

/** What a cell or a line says, in text: the page's titles and values are cells, and the tests read their words. */
function say(value: Cell | string | undefined): string {
  return value === undefined ? '' : typeof value === 'string' ? value : valueText(value);
}

const overview = ({ source }: DetailPageViewV1) => {
  const tab = source.view?.tabs.overview;
  if (tab?.kind !== 'overview') {
    throw new Error('the page has no Overview tab to draw');
  }

  return tab;
};
const attention = (page: DetailPageViewV1) => overview(page).sections.find((section) => section.id === 'attention') as DetailListSection | undefined;
const workloads = (page: DetailPageViewV1) => overview(page).sections.find((section) => section.id === 'workloads') as DetailTableSection<WorkloadRow> | undefined;
const cluster = (page: DetailPageViewV1) => overview(page).sections.find((section) => section.id === 'cluster') as DetailKvSection;
const clusterRow = (page: DetailPageViewV1, id: string) => say(cluster(page).rows.find((row) => row.id === id)?.cell);
/** The titles of the rows that say something: the section is filled up to its four places with empty lines. */
const titles = (page: DetailPageViewV1) => attention(page)?.rows.filter((row) => !row.id.startsWith('blank-')).map((row) => say(row.title));

const OBSERVED = '2026-11-25T11:56:00.000Z';
const current = (value: unknown) => ({ state: 'current', value, observedAt: OBSERVED });
const FACTS = {
  'kubernetes.server.version': current('v1.31.4-eks-aeac579'),
  'kubernetes.server': current('https://ABC.gr7.eu-west-1.eks.amazonaws.com'),
  'kubernetes.platform': current('eks'),
  'kubernetes.distribution': current('eks'),
};
const snapshot = (entries: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ connectionID: 'kind-a', generation: 'g1', revision: '1', active: true, refreshing: false, entries, ...over });
const facts = (entries: Record<string, unknown> = FACTS, over: Record<string, unknown> = {}) => {
  act(() => {
    fake.set({ metadata: { supported: true, transportAvailable: true, snapshot: snapshot(entries, over), isLoading: false, error: undefined } });
  });
};

describe('the reads the page opens, and when', () => {
  it('reads nothing until it is on screen: a page that is not mounted holds no read and calls no hook', () => {
    expect(fake.reads).toEqual([]);
    for (const hook of Object.values(hooks)) {
      expect(hook).not.toHaveBeenCalled();
    }
  });

  it('opens, on a connected cluster, one binding of the collection of each of the nine kinds it reads, and nothing else: the first rows are told by the same read, never a second one', () => {
    mount();

    expect(fake.reads.map((read) => read.type).sort()).toEqual([...TYPES].sort());
    expect(fake.reads.every((read) => read.collection && read.pageSize === 256 && read.connection === 'kind-a')).toBe(true);
    expect(fake.reads).toHaveLength(9);
    expect(hooks.useBinding).toHaveBeenCalledWith(expect.objectContaining({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a' }), expect.anything());
    expect(fake.counts).toEqual([]);
  });

  it('keeps the nine reads once they have answered: the snapshot replaces the page and no read is dropped', () => {
    mount();
    answer();

    expect(fake.reads.filter((read) => read.observers > 0).map((read) => [read.collection, read.pageSize])).toEqual(Array.from({ length: 9 }, () => [true, 256]));
    expect(fake.cancelled()).toEqual([]);
  });

  it('reads the connection\'s state, the catalog and the facts for the page, not for each kind: the arguments are the same for every kind', () => {
    mount();

    for (const hook of [hooks.useConnectionReadiness, hooks.useResourceTypes]) {
      // A read that is not asked for yet (the StorageClasses, `useMissingClass`) names no connection.
      const calls = hook.mock.calls.map(([options]) => JSON.stringify(options)).filter((options) => options.includes('kind-a'));
      expect(new Set(calls).size, hook.getMockName()).toBe(1);
    }
    expect(hooks.useConnectionReadiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
    expect(hooks.useResourceTypes).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    expect(hooks.useConnectionMetadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
  });

  it('reads through the plugin id the host installed the plugin under', () => {
    mount({ ...CONTEXT, plugin: 'kubernetes-qa' });

    for (const hook of [hooks.useConnectionReadiness, hooks.useResourceTypes, hooks.useResolvedResourceTarget]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
    expect(hooks.useBinding).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes-qa' }), expect.anything());
    expect(hooks.useBinding).not.toHaveBeenCalledWith(expect.objectContaining({ plugin: 'kubernetes' }), expect.anything());
    expect(hooks.useConnectionMetadata).toHaveBeenCalledWith({ pluginID: 'kubernetes-qa', connectionID: 'kind-a', enabled: true });
  });

  it('opens no read for a kind the cluster does not serve', () => {
    fake.serve(KINDS.filter((kind) => kind.type !== jobDefinition.type && kind.type !== cronJobDefinition.type));
    mount();

    expect(new Set(fake.reads.map((read) => read.type))).toEqual(new Set(TYPES.filter((type) => type !== jobDefinition.type && type !== cronJobDefinition.type)));
  });

  it('reads nothing while the connection is not connected: the page starts it and reads what it holds once it is ready', () => {
    fake.set({ phase: 'connecting' });
    mount();

    expect(fake.reads).toEqual([]);
    expect(hooks.useConnectionMetadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: false });
    act(() => {
      fake.set({ phase: 'connected' });
    });
    expect(fake.reads).toHaveLength(9);
    expect(hooks.useConnectionMetadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
  });

  it('reads nothing while the plugin\'s connections are on their way, and nothing when it has none', () => {
    fake.set({ connectionsPending: true });
    mount();
    expect(fake.reads).toEqual([]);
    expect(hooks.useConnectionReadiness).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: '', enabled: false });
    cleanup();

    fake.set({ connectionsPending: false, connections: [] });
    mount();
    expect(fake.reads).toEqual([]);
    expect(hooks.useConnectionMetadata).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: undefined, enabled: false });
  });

  it('reads the connection the route names, and no other when the plugin does not know that one', () => {
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });
    mount({ ...CONTEXT, route: { ...CONTEXT.route, connection: 'kind-b' } });
    expect(new Set(fake.reads.map((read) => read.connection))).toEqual(new Set(['kind-b']));
    cleanup();

    fake.reset(KINDS);
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });
    mount({ ...CONTEXT, route: { ...CONTEXT.route, connection: 'kind-gone' } });
    expect(fake.reads).toEqual([]);
  });

  it('drops every read when the page goes: what is in flight is cancelled, and nothing is left observed', () => {
    const { unmount } = mount();
    expect(fake.pending()).toHaveLength(9);

    unmount();

    expect(fake.reads.every((read) => read.observers === 0)).toBe(true);
    expect(fake.pending()).toEqual([]);
    expect(fake.cancelled()).toHaveLength(9);
  });

  // The host keeps the pages of the tabs that are not shown mounted and hidden, in React's `Activity` (`ui-next/shell/tabs/PageHost.tsx`): a hidden page keeps its state and its effects are stopped, which is what stops its reads.
  it('reads nothing while it is hidden, and reads again when it is shown: a page that is not on screen holds no read', () => {
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Page context={CONTEXT} />
      </Activity>
    );
    const { rerender } = render(page('visible'));
    expect(fake.pending()).toHaveLength(9);

    rerender(page('hidden'));
    expect(fake.pending()).toEqual([]);
    expect(fake.reads.every((read) => read.observers === 0)).toBe(true);

    rerender(page('visible'));
    expect(fake.pending()).toHaveLength(9);
  });
});

describe('the state of the page: the connection\'s, and nothing else', () => {
  const state = (page: DetailPageViewV1) => page.source.state;

  it('is loading while the plugin\'s connections are on their way, with nothing to draw', () => {
    fake.set({ connectionsPending: true });
    const { result } = mount();

    expect(state(result.current)).toEqual({ kind: 'loading' });
    expect(result.current.source.view).toBeUndefined();
  });

  it('says "No connections", with nothing to retry, when the plugin has none: the words the lists say', () => {
    fake.set({ connections: [] });
    const unnamed: ContextV1 = { ...CONTEXT, route: { page: 'overview', params: {} } };
    const { result } = mount(unnamed);
    const list = renderHook(() => listPage(podDefinition, detailTarget).usePage(unnamed)).result.current;

    expect(state(result.current)).toEqual({ kind: 'failed', message: 'No connections' });
    expect(state(result.current)).toEqual(list.source.state);
  });

  it.each(['checking', 'connecting'] as const)('is loading while the connection is %s', (phase) => {
    fake.set({ phase });
    const { result } = mount();

    expect(state(result.current)).toEqual({ kind: 'loading' });
    expect(result.current.source.view).toBeUndefined();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it('is loading while the connection is stopped, and starts it, once: a read never connects, so the page does, as the lists do', () => {
    fake.set({ phase: 'disconnected' });
    const { result, rerender } = mount();

    expect(state(result.current)).toEqual({ kind: 'loading' });
    expect(fake.connect).toHaveBeenCalledTimes(1);
    rerender(CONTEXT);
    rerender(CONTEXT);
    expect(fake.connect).toHaveBeenCalledTimes(1);
  });

  it('does not start a connection that is running, and starts none when there is none', () => {
    mount();
    expect(fake.connect).not.toHaveBeenCalled();
    cleanup();

    fake.set({ phase: 'disconnected', connections: [] });
    mount();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it('is failed with the runtime\'s words and a Retry that asks the connection again, when the connection needs sign-in or did not answer', () => {
    fake.set({ phase: 'unauthorized', message: 'The provider requires authentication.' });
    const { result } = mount();
    const failed = state(result.current);

    expect(failed).toMatchObject({ kind: 'failed', message: 'The provider requires authentication.' });
    if (failed.kind !== 'failed') {
      throw new Error('failed expected');
    }

    failed.retry?.();
    expect(fake.connectionRetry).toHaveBeenCalledTimes(1);
    expect(result.current.source.view).toBeUndefined();
  });

  it('says what the Pods list says for each state of the connection', () => {
    for (const [phase, message] of [['unauthorized', undefined], ['error', 'resource operation failed'], ['not-found', undefined], ['connecting', undefined], ['disconnected', undefined]] as const) {
      fake.reset(KINDS);
      fake.set({ phase, message });
      const page = mount().result.current.source.state;
      const list = renderHook(() => listPage(podDefinition, detailTarget).usePage(CONTEXT)).result.current.source.state;
      cleanup();

      expect(page.kind, phase).toBe(list.kind);
      expect(page, phase).toMatchObject(list.kind === 'failed' ? { message: list.message } : {});
      expect('retry' in page && page.retry !== undefined, phase).toBe(list.kind === 'failed' && list.retry !== undefined);
    }
  });

  it('is failed with nothing to retry for a connection that is gone, and denied for one the user may not use', () => {
    fake.set({ phase: 'not-found' });
    expect(state(mount().result.current)).toEqual({ kind: 'failed', message: 'This connection no longer exists.' });
    cleanup();

    fake.set({ phase: 'forbidden' });
    expect(state(mount().result.current)).toEqual({ kind: 'denied' });
  });

  it('is ready as soon as the connection is, whatever the reads have said: a kind that is on its way says Loading in its own row', () => {
    const { result } = mount();

    expect(state(result.current)).toEqual({ kind: 'ready' });
    expect(workloads(result.current)?.rows.map((row) => [row.id, row.status.label])).toEqual(
      ['pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs'].map((id) => [id, 'Loading']),
    );
  });

  it('is ready with its view when the connection is connected, and its lane says the connection by its name', () => {
    fake.set({ connections: [{ id: 'kind-a', name: 'prod' }] });
    const { result } = mount();

    expect(result.current.source.state).toEqual({ kind: 'ready' });
    expect(result.current.scope).toEqual([{ label: 'Connection', icon: 'server', text: 'prod', role: 'connection' }]);
  });

  it('declares its lane from the first render, whatever it does not know yet: the connection\'s face says Loading while the connections are on their way', () => {
    fake.set({ connectionsPending: true });

    expect(mount().result.current.scope).toEqual([{ label: 'Connection', icon: 'server', text: 'Loading…', role: 'connection' }]);
  });
});

describe('what the page says of a cluster', () => {
  it('has the header of a connected connection: the chip, and who the cluster is, from its facts', () => {
    const { result } = mount();
    facts();

    expect(result.current.source.view?.state).toEqual({ role: 'healthy', label: 'Connected' });
    expect(result.current.source.view?.facts).toEqual([{ text: 'EKS' }, { text: 'v1.31.4' }]);
    expect(result.current.source.view?.commands).toBeUndefined();
  });

  // A deletion warns after five minutes, and nothing in the cluster changes when they pass.
  // The Pod reads "Completed" for seconds at each restart, so that it does not fail while its StatefulSet does.
  it('gives no row to a workload whose muted Pod does not fail just now, on both pages', () => {
    const set = { metadata: { name: 'redis', namespace: 'shop' }, spec: { replicas: 1 }, status: { readyReplicas: 0, availableReplicas: 0, updatedReplicas: 1 } };
    const done = { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 3, state: { terminated: { reason: 'Completed', exitCode: 0 } } }] };
    const completed = { ...pod('redis-0', done), metadata: { name: 'redis-0', namespace: 'shop', ownerReferences: [{ kind: 'StatefulSet', name: 'redis', controller: true }] } };
    const answers = { [statefulSetDefinition.type]: records(statefulSetDefinition.type, [set]), [podDefinition.type]: records(podDefinition.type, [completed]) };
    const muted = findingsHost(() => checked({ mutedTargets: [mutedOn('redis-0')] }));
    const page = mount({ ...CONTEXT, findings: muted.host });
    const namespace = renderHook(() => useNamespaceFailing('kubernetes', 'kind-a', 'shop'));
    facts();
    answer(answers);

    expect(titles(page.result.current)).toEqual(['1 muted finding']);
    expect(uncovered(namespace.result.current.failing, [], [mutedOn('redis-0')], namespace.result.current.pods)).toEqual([]);
  });

  it('says that an object fails once its deletion has taken five minutes, with nothing delivered, on both pages', () => {
    const leaving = { ...deployment('old', 1, 1), metadata: { name: 'old', namespace: 'shop', deletionTimestamp: iso(4 * MINUTE) } };
    const answers = { [deploymentDefinition.type]: records(deploymentDefinition.type, [leaving]) };
    const { result } = mount();
    const namespace = renderHook(() => useNamespaceFailing('kubernetes', 'kind-a', 'shop'));
    facts();
    answer(answers);
    const failing = () => workloads(result.current)?.rows.find((row) => row.id === 'deployments')?.failing;
    expect([say(failing()?.kind === 'missing' ? undefined : failing()?.text), titles(result.current)?.includes('Deleting'), namespace.result.current.failing.length]).toEqual(['None failing', false, 0]);

    act(() => { vi.advanceTimersByTime(MINUTE + 1000); });

    expect([say(failing()?.kind === 'missing' ? undefined : failing()?.text), titles(result.current)?.includes('Deleting'), namespace.result.current.failing.map((one) => one.word)]).toEqual(['1', true, ['Deleting']]);
  });

  it('says what runs in it: a row for each kind with its status, its total and what fails', () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);

    expect(workloads(result.current)?.rows.map((row) => [row.id, row.status?.label, row.status?.role, say(row.failing.kind === 'missing' ? undefined : row.failing.text)])).toEqual([
      ['pods', 'Needs attention', undefined, '2'],
      ['deployments', 'Needs attention', undefined, '1'],
      ['statefulsets', undefined, undefined, 'None failing'],
      ['daemonsets', undefined, undefined, 'None failing'],
      ['jobs', 'Needs attention', undefined, '1'],
      ['cronjobs', undefined, undefined, 'None failing'],
    ]);
    expect(workloads(result.current)?.rows.map((row) => (row.total.kind === 'text' ? row.total.text : '-'))).toEqual(['4', '2', '0', '0', '1', '0']);
  });

  it('says what the cluster is: the version, the Nodes that are ready, the Namespaces, and the API server', () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);

    expect(clusterRow(result.current, 'version')).toBe('v1.31.4');
    expect(clusterRow(result.current, 'nodes')).toBe('3 · 2 ready');
    expect(clusterRow(result.current, 'namespaces')).toBe('12');
    expect(clusterRow(result.current, 'api-server')).toBe('https://ABC.gr7.eu-west-1.eks.amazonaws.com');
  });

  it('says Checking, and does not say everything runs, while only the first page of a kind is here: the first 256 Pods say nothing of the rest', () => {
    const { result } = mount();
    facts();
    const healthy = { metadata: { name: 'db', namespace: 'shop' }, spec: { replicas: 1 }, status: { readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 } };
    const firsts = { ...TROUBLE, [statefulSetDefinition.type]: records(statefulSetDefinition.type, [healthy]) };
    // The first rows are told and the snapshots are not: the head of each list is on screen, and says no count of the kind.
    act(() => {
      for (const read of fake.pending()) {
        fake.page(read, firsts[read.type] ?? []);
      }
    });

    const row = (id: string) => workloads(result.current)?.rows.find((candidate) => candidate.id === id);
    expect(row('pods')).toMatchObject({ status: { label: 'Needs attention' }, total: { text: '4+' }, failing: { kind: 'link', text: '2+' } });
    expect(row('statefulsets')).toMatchObject({ status: { role: 'progress', label: 'Loading' }, total: { text: '1+' }, failing: { kind: 'text', text: 'Not checked' } });
  });

  it('does not mention a kind the cluster does not serve', () => {
    fake.serve(KINDS.filter((kind) => kind.type !== jobDefinition.type));
    const { result } = mount();
    facts();
    answer(TROUBLE);

    expect(workloads(result.current)?.rows.map((row) => row.id)).not.toContain('jobs');
  });

  it('says that a kind cannot be listed, and offers Retry when asking again can help, which asks the read again', () => {
    const { result } = mount();
    facts();
    fail(jobDefinition.type, UNAVAILABLE);
    answer();

    expect(titles(result.current)).toContain('Jobs can\'t be listed');
    const section = attention(result.current);
    expect(section?.rows.find((row) => say(row.title) === 'Jobs can\'t be listed')?.detail).toBeDefined();
    expect(section?.action).toMatchObject({ label: 'Retry' });
    expect(workloads(result.current)?.rows.find((row) => row.id === 'jobs')?.status).toEqual({ role: 'error', label: 'Read failed' });

    section?.action?.onSelect();
    expect(fake.refetch).toHaveBeenCalledTimes(1);
  });

  it('says that the user may not list a kind, with no Retry: a refusal is the same however often it is asked', () => {
    const { result } = mount();
    facts();
    fail(nodeDefinition.type, FORBIDDEN);
    answer();

    const row = attention(result.current)?.rows.find((candidate) => say(candidate.title) === 'Nodes can\'t be listed');
    expect(say(row?.detail)).toBe('You don\'t have permission to list Nodes.');
    expect(attention(result.current)?.action).toBeUndefined();
    expect(clusterRow(result.current, 'nodes')).toBe('Access denied');
  });

  it('says every fact of the connection in its state: current, stale, unreadable and absent', () => {
    const { result } = mount();
    answer(TROUBLE);
    facts({
      'kubernetes.server.version': { state: 'stale', value: 'v1.35.0', observedAt: iso(4 * MINUTE) },
      'kubernetes.server': { state: 'unavailable', error: { code: 'NOT_REPORTED', message: 'The server did not report this fact.' } },
    });

    expect(clusterRow(result.current, 'version')).toBe('v1.35.0');
    expect(cluster(result.current).rows.find((row) => row.id === 'version')?.cell).toMatchObject({ kind: 'status', role: 'attention', tip: expect.stringContaining('Last read') });
    expect(clusterRow(result.current, 'api-server')).toBe('Not reported by the server');
    expect(result.current.source.view?.facts).toEqual([]);
  });

  it('says the API groups that did not answer, when the connection says some did not', () => {
    const { result } = mount();
    facts({ ...FACTS, 'kubernetes.unavailable_api_groups': current({ count: 2, groups: [{ groupVersion: 'metrics.k8s.io/v1beta1', reason: 'x' }, { groupVersion: 'apps/v1', reason: 'x' }] }) });
    answer({});

    // This host cannot answer for findings, which is said first.
    expect(titles(result.current)).toEqual(['Not checked', '2 API groups are unavailable']);
    expect(say(attention(result.current)?.rows[1]?.detail)).toBe('metrics.k8s.io/v1beta1, apps/v1');
  });

  it('says what is loading while the connection\'s facts are on their way, and why when they cannot be read at all', () => {
    const { result } = mount();
    answer(TROUBLE);
    expect(clusterRow(result.current, 'version')).toBe('Loading');

    act(() => {
      fake.set({ metadata: { supported: false, transportAvailable: false, snapshot: undefined, isLoading: false, error: undefined } });
    });
    expect(clusterRow(result.current, 'version')).toBe('Could not be read');
  });
});

// What the page gives the cards of other plugins (`kubernetes/cluster-overview`): the connection it reads as the page's scope key, and the one card point with the facts of the cluster. The facts are the current ones, and each is absent when it is not known.
describe('what the page gives the cards of other plugins', () => {
  const cards = (page: DetailPageViewV1) => overview(page).outlets;
  const LABELS = { 'cloud.provider': 'aws', 'cloud.region': 'eu-west-1', 'kubernetes.server': 'https://10.1.2.3:6443', 'kubeconfig.user': 'planted-user', 'cloud.account.id': '123456789012' };

  it('places the cluster card for the connection it reads, with the current facts of the cluster and the count of its Nodes once the whole of them is here: the connection is the scope key, and nothing the connection does not publish is in the facts', () => {
    fake.set({ connections: [{ id: 'kind-a', name: 'prod', labels: LABELS }] });
    const { result } = mount();

    // Nothing is known yet: the card is placed with no fact, so that a card that merely asks for one runs and says it is not known.
    expect(result.current.source.view?.extensionScopeKey).toBe('kind-a');
    expect(cards(result.current)).toEqual([{ point: 'cluster-overview', context: { provider: 'aws', region: 'eu-west-1' } }]);

    facts({ ...FACTS, 'kubernetes.capabilities': current('argo,metrics') });
    expect(cards(result.current)).toEqual([{ point: 'cluster-overview', context: { provider: 'aws', region: 'eu-west-1', kubernetesVersion: 'v1.31.4', clusterCapabilities: ['argo', 'metrics'] } }]);

    answer(TROUBLE);
    expect(cards(result.current)).toEqual([
      { point: 'cluster-overview', context: { provider: 'aws', region: 'eu-west-1', kubernetesVersion: 'v1.31.4', clusterCapabilities: ['argo', 'metrics'], nodeCount: 3 } },
    ]);
    expect(JSON.stringify(cards(result.current))).not.toMatch(/10\.1\.2\.3|planted-user|123456789012|ABC\.gr7|prod/);
  });

  it('leaves out what is not known or not current: the facts of a cluster whose watch is down are the last known and not known to hold, and the count of Nodes is not known while only a first page is here, when the read failed or when the user may not list them', () => {
    fake.set({ connections: [{ id: 'kind-a', name: 'prod', labels: LABELS }] });
    const { result } = mount();
    facts({ ...FACTS, 'kubernetes.capabilities': current('argo') }, { active: false });
    answer(TROUBLE);
    expect(cards(result.current)?.[0]?.context).toEqual({ provider: 'aws', region: 'eu-west-1', nodeCount: 3 });

    // A first page says how many Nodes the cluster holds only as a figure, which is not the whole count.
    cleanup();
    fake.reset(KINDS);
    const first = mount();
    facts();
    act(() => {
      for (const read of fake.pending()) {
        fake.page(read, TROUBLE[read.type] ?? []);
      }
    });
    expect(cards(first.result.current)?.[0]?.context).not.toHaveProperty('nodeCount');

    cleanup();
    fake.reset(KINDS);
    const refused = mount();
    facts();
    fail(nodeDefinition.type, FORBIDDEN);
    expect(cards(refused.result.current)?.[0]?.context).not.toHaveProperty('nodeCount');
  });
});

// A server that stops answering: the runtime keeps the rows of each binding and says the failure beside them, and the host says in the header since when they are old. The page keeps what it last read whole: nothing
// turns into "at least", into a read that failed or into a problem of the cluster, and nothing says that it is connected.
describe('a cluster that stops answering under the open page', () => {
  const stops = () => {
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'answered')) {
        fake.degrade(read, UNAVAILABLE, Date.now());
      }
    });
  };
  const SENTENCE = 'The cluster does not answer, and nothing of it has been read yet.';
  const nothingRead = (page: DetailPageViewV1) => page.source.state.kind === 'failed' && page.source.state.message === SENTENCE && page.source.view === undefined;

  it('keeps the last values of every kind, of one that holds nothing too, and drops the chip', () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);
    const drawn = () => {
      const view = result.current.source.view;
      // As drawn: what a press does is another function at each render.
      return JSON.parse(JSON.stringify({ facts: view?.facts, workloads: workloads(result.current), cluster: cluster(result.current).rows, attention: attention(result.current) })) as unknown;
    };
    const before = drawn();
    expect(result.current.source.view?.state).toEqual({ role: 'healthy', label: 'Connected' });
    stops();

    expect(drawn()).toEqual(before);
    expect(clusterRow(result.current, 'nodes')).toBe('3 · 2 ready');
    expect(result.current.source.view?.state).toBeUndefined();
  });

  const fails = (type: string, error: unknown) => {
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.type === type && candidate.collection && candidate.state === 'answered')) {
        fake.degrade(read, error);
      }
    });
  };
  const warned = (name: string, ago: number) => ({ id: `uid-${name}\nv1\nPod\nshop\n${name}`, at: NOW - ago, severity: 'warning', reason: 'BackOff', message: 'Back-off restarting', count: 1, subject: name });
  const clock = (at: number) => `Figures as of ${formatTime(at, 'time').slice(0, 5)}`;
  const asOf = (page: DetailPageViewV1) => page.source.view?.facts?.map((fact) => fact.text).find((text) => text.startsWith('Figures as of'));
  const chosen = (name: string): ContextV1 => ({ ...CONTEXT, scope: [{ dimension: 'namespace', match: 'oneOf', values: [name] }] });
  const later = (at: number) => {
    act(() => {
      vi.setSystemTime(at);
    });
  };

  it('dates what it kept by when a page last showed it, not by a reopening that failed to read it', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    // Nothing changes while the page stays: what it holds is whole until it goes.
    later(NOW + 10 * MINUTE);
    first.unmount();
    later(NOW + 30 * MINUTE);

    const second = mount();
    unanswered();
    expect(asOf(second.result.current)).toBe(clock(NOW + 10 * MINUTE));
    later(NOW + 40 * MINUTE);
    second.unmount();

    const { result } = mount();
    unanswered();
    expect(asOf(result.current)).toBe(clock(NOW + 10 * MINUTE));
  });

  const HOURS = NOW + 5 * 60 * MINUTE;
  it.each([
    ['by then where the host says no earlier contact', undefined, HOURS],
    ['by the host\'s last contact', HOURS - 2 * MINUTE, HOURS - 2 * MINUTE],
  ])('dates what a page held whole until it noticed the loss, however long nothing changed, %s', (_name, answeredAt, expected) => {
    const first = mount();
    facts();
    answer(TROUBLE);
    later(HOURS);
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'answered')) {
        fake.degrade(read, UNAVAILABLE, answeredAt);
      }
    });
    later(NOW + 5 * 60 * MINUTE + 10 * MINUTE);
    first.unmount();

    const { result } = mount();
    unanswered();

    expect(asOf(result.current)).toBe(clock(expected));
  });

  it('dates the page by the oldest of what it shows: each namespace choice was read at its own time', () => {
    const first = mount(chosen('a'));
    facts();
    answer(TROUBLE);
    later(NOW + 10 * MINUTE);
    first.rerender(chosen('b'));
    answer({ [podDefinition.type]: records(podDefinition.type, [pod('web-1', running(true), 'b')]) });
    later(NOW + 30 * MINUTE);
    first.unmount();
    later(NOW + 40 * MINUTE);

    const a = mount(chosen('a'));
    unanswered();
    expect(asOf(a.result.current)).toBe(clock(NOW + 10 * MINUTE));
  });

  it.each([
    ['names another server or role', { labels: { server: 'https://other:6443' } }],
  ])('keeps nothing for a connection that %s', (_name, change) => {
    const first = mount();
    facts();
    answer(TROUBLE);
    first.unmount();
    act(() => {
      fake.set({ connections: [{ id: 'kind-a', name: 'prod', ...change }] });
    });
    const { result } = mount();
    unanswered();

    expect(nothingRead(result.current)).toBe(true);
  });

  // The host stamps a start on the connection and sends the list later, with no change of the cluster or the person.
  it('keeps what it read of a connection whose list says only now when it was started', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    act(() => {
      fake.set({ connections: [{ id: 'kind-a', name: 'prod', last_refresh: '2026-11-25T12:30:00Z' }] });
    });
    first.unmount();
    const { result } = mount();
    unanswered();

    expect(workloads(result.current)?.rows.find((row) => row.id === 'pods')).toMatchObject({ status: { label: 'Needs attention' } });
  });

  it('keeps nothing under a new login of rows that were read under the old one', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    act(() => {
      fake.set({ connections: [{ id: 'kind-a', name: 'prod', labels: { role: 'other' } }] });
    });
    first.unmount();
    const { result } = mount();
    unanswered();

    expect(nothingRead(result.current)).toBe(true);
  });

  it('shows the warnings that are read now where they are whole, also while a kind is not answered', () => {
    signals.warnings = [warned('a', 2 * MINUTE)];
    const view = mount();
    facts();
    answer(TROUBLE);
    fails(podDefinition.type, UNAVAILABLE);
    signals.warnings = [warned('new', 0)];
    view.rerender({ ...CONTEXT });

    const section = overview(view.result.current).sections.find((candidate) => candidate.id === 'warnings') as DetailListSection;
    expect(say(section.rows[0]?.title)).toContain('new');
  });

  /** Ends every pending read of the types that `error` names, with it. */
  const end = (error: unknown, types: (type: string) => boolean) => {
    act(() => {
      for (const read of fake.pending()) {
        if (read.collection && types(read.type)) {
          fake.answer(read, { error });
        }
      }
    });
  };

  it('does not say that a cluster does not answer while a read of it may still be answered: one kind fails first, the others answer later', () => {
    const { result } = mount();
    facts();
    end(UNAVAILABLE, (type) => type === statefulSetDefinition.type);

    expect(result.current.source.state).toEqual({ kind: 'loading' });
    answer(TROUBLE);
    expect(result.current.source.state.kind).toBe('ready');
    expect(workloads(result.current)?.rows.find((row) => row.id === 'statefulsets')?.status).toEqual({ role: 'error', label: 'Read failed' });
  });

  it('says it once the reads have all ended unanswered, one after another, and not before the last', () => {
    const { result } = mount();
    facts();
    const types = [...new Set(fake.pending().filter((read) => read.collection).map((read) => read.type))];
    for (const last of types.slice(0, -1)) {
      end(UNAVAILABLE, (type) => type === last);
      expect(result.current.source.state).toEqual({ kind: 'loading' });
    }

    end(UNAVAILABLE, () => true);
    expect(nothingRead(result.current)).toBe(true);
  });

  it.each([
    ['refused', FORBIDDEN],
    ['told to sign in', { code: 'UNAUTHORIZED', status: 401 }],
    ['answered with an error', { code: 'INTERNAL', status: 500 }],
  ])('never says it where one read is %s, which is an answer, and the rest are unanswered', (_name, answerOf) => {
    const { result } = mount();
    facts();
    end(UNAVAILABLE, (type) => type !== statefulSetDefinition.type);
    end(answerOf, () => true);

    expect(result.current.source.state.kind).toBe('ready');
    expect(words(result.current)).not.toContain('does not answer');
  });

  it('does not say it of a connection for what another one did not answer in between', () => {
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });
    const { result, rerender } = mount();
    facts();
    end(UNAVAILABLE, () => true);
    expect(nothingRead(result.current)).toBe(true);

    rerender({ ...CONTEXT, route: { ...CONTEXT.route, connection: 'kind-b' } });
    answer(TROUBLE);
    rerender(CONTEXT);

    expect(nothingRead(result.current)).toBe(false);
  });

  it('shows that its Retry is working while the reads are under way, and not once they have ended', async () => {
    const { result } = mount();
    facts();
    end(UNAVAILABLE, () => true);
    expect(result.current.source.refreshing).toBe(false);
    const under: (() => void)[] = [];
    fake.refetch.mockImplementation(() => new Promise<void>((resolve) => {
      under.push(resolve);
    }));
    onTestFinished(() => {
      fake.refetch.mockImplementation(() => Promise.resolve());
    });

    act(() => {
      (result.current.source.state as { readonly retry: () => void }).retry();
    });
    expect(result.current.source.refreshing).toBe(true);
    expect(result.current.source.state).toMatchObject({ kind: 'failed', message: SENTENCE });
    await act(async () => {
      for (const finish of under) {
        finish();
      }
    });
    expect(result.current.source.refreshing).toBe(false);
  });

  it('asks again at once for what still did not answer when the cluster answers one read, once', () => {
    const { result, rerender } = mount();
    facts();
    end(UNAVAILABLE, () => true);
    fake.refetch.mockClear();
    const collections = fake.reads.filter((read) => read.collection && read.state === 'failed').length;
    act(() => {
      (result.current.source.state as { readonly retry: () => void }).retry();
    });
    fake.refetch.mockClear();
    act(() => {
      const [first] = fake.reads.filter((read) => read.collection && read.state === 'failed');
      first!.state = 'pending';
      first!.error = undefined;
      fake.set({});
    });
    answer(TROUBLE);

    expect(fake.refetch).toHaveBeenCalledTimes(collections - 1);
    rerender(CONTEXT);
    expect(fake.refetch).toHaveBeenCalledTimes(collections - 1);
  });

  it('asks nothing again of a kind that fails alone, long after an outage that every read got over', () => {
    mount();
    facts();
    end(UNAVAILABLE, () => true);
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'failed')) {
        read.state = 'pending';
        read.error = undefined;
      }
      fake.set({});
    });
    answer(TROUBLE);
    fake.refetch.mockClear();
    later(NOW + 60 * MINUTE);
    fails(statefulSetDefinition.type, UNAVAILABLE);

    expect(fake.refetch).not.toHaveBeenCalled();
  });

  it('does not show a Retry of one connection as working on another that does not answer either', () => {
    fake.set({ connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });
    const { result, rerender } = mount();
    facts();
    end(UNAVAILABLE, () => true);
    fake.refetch.mockImplementation(() => new Promise<void>(() => {}));
    onTestFinished(() => {
      fake.refetch.mockImplementation(() => Promise.resolve());
    });
    act(() => {
      (result.current.source.state as { readonly retry: () => void }).retry();
    });

    rerender({ ...CONTEXT, route: { ...CONTEXT.route, connection: 'kind-b' } });
    end(UNAVAILABLE, () => true);

    expect(nothingRead(result.current)).toBe(true);
    expect(result.current.source.refreshing).toBe(false);
  });

  it('asks nothing again of itself where one kind alone did not answer a cluster that did', () => {
    mount();
    facts();
    answer(TROUBLE);
    fake.refetch.mockClear();
    fails(statefulSetDefinition.type, UNAVAILABLE);

    expect(fake.refetch).not.toHaveBeenCalled();
  });

  it('says in one sentence that nothing was read yet to a page first opened while the cluster does not answer, and goes on saying it while it asks again', () => {
    const { result } = mount();
    facts();
    // The first rows came before it stopped answering.
    act(() => {
      for (const read of fake.pending()) {
        fake.page(read, TROUBLE[read.type] ?? []);
      }
    });
    unanswered();

    expect(nothingRead(result.current)).toBe(true);
    // What a failed binding's refresh does: the view is read again, and until it ends it says nothing of the cluster.
    fake.refetch.mockImplementation(() => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'failed')) {
        read.state = 'pending';
        read.error = undefined;
      }
      fake.set({});
      return Promise.resolve();
    });
    onTestFinished(() => {
      fake.refetch.mockImplementation(() => Promise.resolve());
    });
    act(() => {
      (result.current.source.state as { readonly retry: () => void }).retry();
    });
    expect(fake.pending().length).toBeGreaterThan(0);
    expect(nothingRead(result.current)).toBe(true);
    answer(TROUBLE);
    expect(result.current.source.state.kind).toBe('ready');
    expect(workloads(result.current)?.rows.find((row) => row.id === 'pods')).toMatchObject({ status: { label: 'Needs attention' } });
  });

  // The walk: the list is left, and back on the overview the host still holds the rows of some reads and says in the header since when.
  it.each([
    ['nothing of its own where what it kept is within two minutes of the header', NOW + MINUTE, undefined],
    ['when its figures were read where the header says much later', NOW + 30 * MINUTE, NOW],
  ])('says %s', (_name, contact, dated) => {
    const first = mount();
    facts();
    answer(TROUBLE);
    first.unmount();
    later(contact);
    const { result } = mount();
    act(() => {
      for (const read of fake.pending()) {
        if (read.type === podDefinition.type) {
          fake.answer(read, { records: TROUBLE[read.type]! });
        } else {
          fake.answer(read, { error: UNAVAILABLE });
        }
      }
    });
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.type === podDefinition.type && candidate.collection && candidate.state === 'answered')) {
        fake.degrade(read, UNAVAILABLE, contact);
      }
    });

    expect(asOf(result.current)).toBe(dated === undefined ? undefined : clock(dated));
  });

  it('drops what it held of a connection that was stopped, and of one that signs in as another', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    first.unmount();
    fake.set({ connections: [{ id: 'kind-a', name: 'prod', data: { user: 'another' } }] });
    const { result } = mount();
    unanswered();

    expect(nothingRead(result.current)).toBe(true);
  });

  it.each([
    ['was stopped', 'the whole page', () => { fake.set({ phase: 'disconnected' }); }],
    ['refused a kind', 'that kind', () => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'answered' && candidate.type === podDefinition.type)) {
        fake.degrade(read, FORBIDDEN);
      }
    }],
  ])('drops what it held where the connection %s: %s is not read', (_name, what, happens) => {
    const first = mount();
    facts();
    answer(TROUBLE);
    act(() => {
      happens();
    });
    first.unmount();
    act(() => {
      fake.set({ phase: 'connected' });
    });
    const { result } = mount();
    unanswered();

    expect(nothingRead(result.current)).toBe(what === 'the whole page');
    if (what === 'that kind') {
      expect(workloads(result.current)?.rows.find((row) => row.id === 'pods')).toMatchObject({ status: { label: 'Not read yet' }, total: { name: 'Not read yet' } });
    }
  });

  it('keeps nothing of one page for another while the cluster answers: that one loads', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    first.unmount();
    const { result } = mount();

    expect(workloads(result.current)?.rows.find((row) => row.id === 'pods')).toMatchObject({ status: { label: 'Loading' } });
  });

  it('says one thing with itself while another namespace is chosen and when the choice is given back', () => {
    const { result, rerender } = mount();
    facts();
    answer(TROUBLE);
    const drawn = () => JSON.parse(JSON.stringify(overview(result.current).sections)) as unknown;
    const before = drawn();
    const clusterBefore = JSON.stringify(cluster(result.current).rows);
    stops();

    // Nodes and Namespaces live in no namespace: the choice takes nothing of them.
    rerender({ ...CONTEXT, scope: [{ dimension: 'namespace', match: 'oneOf', values: ['dev'] }] });
    expect(JSON.stringify(cluster(result.current).rows)).toBe(clusterBefore);
    rerender(CONTEXT);
    // The reads of the choice that was left are asked again and have answered nothing: the page is what it last read, whole and of a piece.
    expect(drawn()).toEqual(before);
  });

  /** Every read that waits is told that the cluster does not answer. */
  const unanswered = () => {
    act(() => {
      for (const read of fake.pending()) {
        fake.answer(read, { error: UNAVAILABLE });
      }
    });
  };
  const words = (page: DetailPageViewV1) => JSON.stringify(overview(page).sections);

  it('shows what was last read also to a page that is opened again while the cluster does not answer, with when', () => {
    const first = mount();
    facts();
    answer(TROUBLE);
    const rows = () => [clusterRow(result.current, 'nodes'), clusterRow(result.current, 'namespaces'), ...(workloads(result.current)?.rows ?? []).map((row) => `${row.id} ${row.status?.label} ${say(row.total as never)}`)];
    let result = first.result;
    const before = rows();
    stops();
    first.unmount();

    ({ result } = mount());
    unanswered();

    expect(rows()).toEqual(before);
    expect(words(result.current)).not.toMatch(/\d\+|Read failed|Not available|can't be listed|of the first/);
    expect(asOf(result.current)).toBe(clock(NOW));
  });

  it('keeps nothing of a kind that the person may no longer list', () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);
    act(() => {
      for (const read of fake.reads.filter((candidate) => candidate.collection && candidate.state === 'answered' && candidate.type === podDefinition.type)) {
        fake.degrade(read, FORBIDDEN);
      }
    });

    expect(workloads(result.current)?.rows.find((row) => row.id === 'pods')).toMatchObject({ status: { label: 'Access denied' } });
  });

  it('says of a kind that alone cannot be read of a cluster that answers what it says of one that failed', () => {
    const { result } = mount();
    facts();
    fail(statefulSetDefinition.type, UNAVAILABLE);
    answer(TROUBLE);

    expect(workloads(result.current)?.rows.find((row) => row.id === 'statefulsets')).toMatchObject({ status: { label: 'Read failed' }, total: { kind: 'text', text: 'Not available' } });
    expect(result.current.source.view?.state).toBeUndefined();
  });

  it('draws them as the facts of the cluster they are while every read is whole: no note, and None failing', () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);

    expect(clusterRow(result.current, 'nodes')).toBe('3 · 2 ready');
    expect(clusterRow(result.current, 'namespaces')).toBe('12');
    expect(workloads(result.current)?.rows.find((candidate) => candidate.id === 'statefulsets')?.failing).toEqual({ kind: 'text', text: 'None failing' });
  });
});

describe('Needs attention is what the checks found', () => {
  const host = (answer: Parameters<typeof findingsHost>[0]) => findingsHost(answer);
  const open = (findings: ContextV1['findings'], answers: Answers = {}) => {
    const page = mount({ ...CONTEXT, ...(findings === undefined ? {} : { findings }) });
    answer(answers);
    return page;
  };
  const lines = (page: DetailPageViewV1) => attention(page)?.rows.filter((row) => !row.id.startsWith('blank-')).map((row) => [say(row.title), row.detail?.trim()]);

  it('lists no claim of its own: one that waits for its first Pod is not on the page', () => {
    const { result } = open(host(() => checked()).host, { [persistentVolumeClaimDefinition.type]: TROUBLE[persistentVolumeClaimDefinition.type]! });

    expect(lines(result.current)).toEqual([['No findings', '']]);
  });

  it('lists a claim that waits for a StorageClass that does not exist, and none that waits for one that does', () => {
    const waiting = (name: string, storageClassName: string) => ({ metadata: { name, namespace: 'shop' }, spec: { storageClassName }, status: { phase: 'Pending' } });
    const { result } = open(host(() => checked()).host, {
      [persistentVolumeClaimDefinition.type]: records(persistentVolumeClaimDefinition.type, [waiting('data', 'gone'), waiting('logs', 'standard')]),
      [storageClassDefinition.type]: records(storageClassDefinition.type, [{ metadata: { name: 'standard' } }]),
    });
    // The classes are asked for once a claim that waits for one is here.
    answer({ [storageClassDefinition.type]: records(storageClassDefinition.type, [{ metadata: { name: 'standard' } }]) });

    expect(lines(result.current)).toEqual([['No such StorageClass', 'data · shop · PersistentVolumeClaim']]);
  });

  it('lists three Pods of one Deployment as one row that says 3, linked to one of them', () => {
    const { result } = open(host(() => checked({ findings: [finding('api', { members: 3 })] })).host);

    expect(lines(result.current)).toEqual([['A container keeps stopping', 'api · shop · 3 Pods']]);
    expect(attention(result.current)?.rows[0]).not.toHaveProperty('meta');
    expect(attention(result.current)?.rows[0]).not.toHaveProperty('tip');
    expect(attention(result.current)?.rows[0]?.to).toMatchObject({ resource: { plugin: 'kubernetes', connection: 'kind-a', reference: { address: { type: 'k8s:/pods', id: 'api' } } } });
    expect(attention(result.current)?.count).toBe(1);
  });

  it('asks for the namespaces chosen, and for the whole connection for what is in none: a Node that is down is not lost to a choice of namespaces', () => {
    const node = finding('node-2', { title: 'A Node is not ready', target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type: 'k8s:/nodes', scope: [], id: 'node-2' } } } });
    const findings = host((of) => (of.scope === undefined
      // The whole connection holds the Pods of other namespaces too, which the choice leaves out.
      ? unchecked(undefined, [{ type: 'k8s:/nodes', why: 'undecided' }, { type: 'k8s:/pods', why: 'undecided' }], { findings: [node, finding('other')] })
      : checked({ findings: [finding('api', { severity: 'warning' })] })));
    const page = mount({ ...CONTEXT, findings: findings.host, scope: [{ dimension: 'namespace', match: 'oneOf', values: ['shop'] }] });
    answer();

    expect(findings.asked).toEqual([{ connection: 'kind-a', scope: { dimension: 'namespace', values: ['shop'] } }, { connection: 'kind-a' }]);
    expect(lines(page.result.current)).toEqual([['A Node is not ready', 'node-2'], ['A container keeps stopping', 'api · shop'], ['Nodes partly checked', 'Some objects could not be decided']]);
  });

  // No check looks at a StatefulSet that got no Pod: the page's own table counts it, so the card names it, also beside what was found.
  it('lists what the table beside it counts as failing and no finding speaks of, with a link to it', () => {
    const stuck = { metadata: { name: 'db', namespace: 'shop' }, spec: { replicas: 1 }, status: {} };
    const { result } = open(host(() => checked({ findings: [finding('api', { severity: 'warning' })] })).host, { [statefulSetDefinition.type]: records(statefulSetDefinition.type, [stuck]) });

    expect(lines(result.current)).toEqual([['Unavailable', 'db · shop · StatefulSet'], ['A container keeps stopping', 'api · shop']]);
    expect(attention(result.current)?.rows[0]?.to).toMatchObject({ resource: { plugin: 'kubernetes', connection: 'kind-a', reference: { address: { type: 'k8s:apps/statefulsets' } } } });
    expect(attention(result.current)?.count).toBe(2);
  });

  it('says that checks are turned off', () => {
    const { result } = open(host(() => unchecked('off')).host);

    expect(lines(result.current)).toEqual([['Not checked', 'Checks are off']]);
  });

  it('says a type that is denied, beside what was found', () => {
    const { result } = open(host(() => unchecked(undefined, [{ type: 'k8s:/secrets', why: 'denied' }], { findings: [finding('api')] })).host, {});

    expect(lines(result.current)).toEqual([['A container keeps stopping', 'api · shop'], ['Secrets not checked', 'Access denied']]);
  });

  it('keeps its height while the answer comes and changes', () => {
    const findings = host(() => ({ state: 'loading' }));
    const { result } = open(findings.host);
    const heights = [attention(result.current)?.rows.length];
    for (const next of [checked(), checked({ findings: [finding('a'), finding('b')] }), unchecked('off')]) {
      act(() => { findings.set(() => next); });
      heights.push(attention(result.current)?.rows.length);
    }

    expect(heights).toEqual([4, 4, 4, 4]);
  });

  it('says Not checked, never that nothing is wrong, on a host that cannot answer', () => {
    const { result } = open(undefined);

    expect(lines(result.current)).toEqual([['Not checked', 'This Omniview does not show findings']]);
  });
});

describe('Refresh', () => {
  it('asks the collection of every kind again, and the connection\'s facts: it re-reads every source the page holds', async () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);

    await act(async () => {
      await result.current.source.refresh();
    });

    expect(fake.refetch).toHaveBeenCalledTimes(9);
    expect(fake.metadataRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not reject for the facts of the connection that could not be refreshed: they say so themselves', async () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);
    fake.metadataRefresh.mockRejectedValueOnce(new Error('boom'));

    await expect(act(async () => {
      await result.current.source.refresh();
    })).resolves.toBeUndefined();
  });

  // A request that the host could not take is in no state of the binding: the page is told by the promise, once every read has answered, and says that the refresh did not finish.
  it('rejects when the host could not take the request of a read, after it has asked every one', async () => {
    const { result } = mount();
    facts();
    answer(TROUBLE);
    fake.refetch.mockRejectedValueOnce(new Error('boom'));

    await expect(act(async () => {
      await result.current.source.refresh();
    })).rejects.toThrow('boom');
    expect(fake.refetch).toHaveBeenCalledTimes(9);
    expect(fake.metadataRefresh).toHaveBeenCalledTimes(1);
  });

  it('says it refreshes while the facts of the connection are refreshed on a snapshot that is on screen, and not while the first observation runs', () => {
    const { result } = mount();
    answer(TROUBLE);

    facts({}, { refreshing: true });
    expect(result.current.source.refreshing).toBe(false);

    facts(FACTS, { refreshing: true });
    expect(result.current.source.refreshing).toBe(true);

    facts(FACTS, { refreshing: false });
    expect(result.current.source.refreshing).toBe(false);
  });
});

describe('the cost of the page', () => {
  it('opens nine collection reads on a cluster that serves what it reads, and holds no more once they have answered', () => {
    mount();
    const collections: readonly FakeRead[] = fake.reads.filter((read) => read.collection);
    expect(collections).toHaveLength(9);

    answer();
    expect(fake.reads.filter((read) => read.collection && read.observers > 0)).toHaveLength(9);
    expect(fake.reads.filter((read) => !read.collection && read.observers > 0)).toHaveLength(0);
  });
});

// The namespaces the person chose (SC1) reach the page in the context (`ContextV1.scope`). The overview reads seven kinds that live in a namespace (Pods, Deployments, StatefulSets, DaemonSets, Jobs, CronJobs and PersistentVolumeClaims) and two that
// live in none (Nodes and Namespaces): the choice narrows the seven, and not the two. The page that follows the choice says it in its lane, where the host draws the control; a host that predates the choice says nothing and the page is what it was.
describe('the namespaces the host says are chosen', () => {
  const chosen = (...values: readonly string[]): ContextV1['scope'] => [{ dimension: 'namespace', match: 'oneOf', values }];
  const within = (scope: ContextV1['scope']): ContextV1 => ({ ...CONTEXT, scope });
  const NAMESPACED = [podDefinition, deploymentDefinition, statefulSetDefinition, daemonSetDefinition, jobDefinition, cronJobDefinition, persistentVolumeClaimDefinition].map((kind) => kind.type);
  const IN_NO_NAMESPACE = [nodeDefinition, namespaceDefinition].map((kind) => kind.type);
  const readsOf = (types: readonly string[]) => fake.reads.filter((read) => types.includes(read.type));

  it('reads every namespace of every kind and keeps the lane to the connection when the host says nothing: the page as it was', () => {
    const { result } = mount();

    expect(fake.reads.length).toBeGreaterThan(0);
    expect(fake.reads.every((read) => read.namespaces === undefined)).toBe(true);
    expect(result.current.scope?.map((face) => face.label)).toEqual(['Connection']);
  });

  it('reads the seven kinds that live in a namespace in the namespaces chosen, and Nodes and Namespaces in the cluster, the collections and the first pages alike', () => {
    mount(within(chosen('b', 'a')));

    expect(readsOf(NAMESPACED)).toHaveLength(7);
    for (const read of readsOf(NAMESPACED)) {
      expect(read.namespaces).toEqual(['a', 'b']);
    }
    expect(readsOf(IN_NO_NAMESPACE)).toHaveLength(2);
    for (const read of readsOf(IN_NO_NAMESPACE)) {
      expect(read.namespaces).toBeUndefined();
    }
  });

  it('puts the Namespaces control in the lane after the connection, and says what the choice does not filter while a few namespaces are chosen', () => {
    fake.set({ connections: [{ id: 'kind-a', name: 'prod' }] });

    const { result } = mount(within(chosen('dev')));

    expect(result.current.scope).toEqual([
      { label: 'Connection', icon: 'server', text: 'prod', role: 'connection' },
      { label: 'Namespaces', icon: 'folder-tree', text: 'dev', dimension: 'namespace', cue: 'Does not filter Nodes or Namespaces' },
    ]);
  });

  it('puts the control in the lane with no cue when the host says every namespace, or says none are chosen: there is nothing the choice does not filter', () => {
    for (const scope of [[], [{ dimension: 'namespace', match: 'any' }]] as const) {
      const { result } = mount(within(scope));

      expect(result.current.scope?.[1]).toEqual({ label: 'Namespaces', icon: 'folder-tree', text: 'All namespaces', dimension: 'namespace' });
      cleanup();
    }
  });

  it('declares the lane with the choice from the first render, while the connections are on their way: the page never gains or loses the control', () => {
    fake.set({ connectionsPending: true });

    const { result } = mount(within(chosen('dev')));

    expect(result.current.scope?.map((face) => face.text)).toEqual(['Loading…', 'dev']);
  });

  it('opens no other source for a new context that says the same choice: a render of the host reads nothing', () => {
    const { rerender } = mount(within(chosen('a', 'b')));
    const before = fake.reads.length;

    rerender(within(chosen('b', 'a')));
    rerender(within(chosen('a', 'b', 'a')));

    expect(fake.reads).toHaveLength(before);
  });

  it('reads the namespaces now chosen when the choice changes, and holds no source of the old ones', () => {
    const { rerender } = mount(within(chosen('a')));

    rerender(within(chosen('b')));

    const held = fake.reads.filter((read) => read.observers > 0 && NAMESPACED.includes(read.type));
    expect(held).toHaveLength(7);
    expect(held.every((read) => read.namespaces?.length === 1 && read.namespaces[0] === 'b')).toBe(true);
  });

  describe('above the cap, which is the one source of every namespace', () => {
    const above = ['shop', ...Array.from({ length: MAX_NAMESPACE_READS }, (_, index) => `ns-${String(index)}`)];

    it('reads every namespace of every kind, through the sources of a page that is narrowed by nothing', () => {
      mount(within(chosen(...above)));

      expect(fake.reads.length).toBeGreaterThan(0);
      expect(fake.reads.every((read) => read.namespaces === undefined)).toBe(true);
    });

    it('keeps the rows of the namespaces chosen: its totals are those of them, and the Nodes and the Namespaces are all of the cluster', () => {
      const { result } = mount(within(chosen(...above)));
      facts();

      answer({
        ...TROUBLE,
        [podDefinition.type]: [...(TROUBLE[podDefinition.type] ?? []), hostRecord(pod('rogue', crashing, 'elsewhere'), 'row:rogue', podDefinition.type)],
      });

      expect(workloads(result.current)?.rows.map((row) => (row.total.kind === 'text' ? row.total.text : '-'))).toEqual(['4', '2', '0', '0', '1', '0']);
      expect(clusterRow(result.current, 'namespaces')).toBe('12');
    });
  });
});

// The CPU and memory of the cluster: the sum of what its Nodes use over the sum of what they can allocate, and no total that leaves a Node out.
describe('the CPU and memory of the cluster', () => {
  const sized = (name: string, cpu = '4') => ({ metadata: { name }, status: { conditions: [{ type: 'Ready', status: 'True' }], capacity: { cpu: '64', memory: '64Gi' }, allocatable: { cpu, memory: '8Gi' } } });
  const USED: Readonly<Record<string, readonly [number, number]>> = { a: [1.2, 2 * 1024 ** 3], b: [1.5, 3 * 1024 ** 3], c: [0.5, 2 * 1024 ** 3] };
  const measured = (node: string, signal: string) => ({ status: 'ok', value: USED[node]?.[signal === 'cpu.usage' ? 0 : 1] });
  const THREE = [sized('a'), sized('b'), sized('c', '8')];
  const shown = (objects: readonly unknown[]) => {
    const { result } = mount();
    facts();
    answer({ [nodeDefinition.type]: records(nodeDefinition.type, objects) });
    return result;
  };
  const usage = (page: DetailPageViewV1) => [clusterRow(page, 'cpu'), clusterRow(page, 'memory')];
  const asked = () => signals.asked as SignalQueryOptions[];

  beforeEach(() => {
    signals.asked.length = 0;
    signals.of = measured;
    signals.off = false;
    signals.last = false;
    signals.loading = false;
  });

  /** The page with its totals said, and how to draw it again as the host does on any change. */
  const totalled = () => {
    const view = mount();
    facts();
    answer({ [nodeDefinition.type]: records(nodeDefinition.type, THREE) });
    return { ...view, before: usage(view.result.current), redraw: () => view.rerender(CONTEXT) };
  };
  const readsOf = (type: string) => fake.reads.filter((read) => read.type === type && read.collection && read.state === 'answered');
  const fails = (type: string, error: unknown) => {
    act(() => {
      for (const read of readsOf(type)) {
        fake.degrade(read, error);
      }
    });
  };

  it.each([['the Nodes', nodeDefinition.type], ['another kind', podDefinition.type]])(
    'keeps the totals through a cluster that refuses connections, which %s tells of after the metrics have failed', (_name, type) => {
      const { result, before, redraw } = totalled();
      // The metrics are asked again before the loss is noticed, with the Nodes still whole.
      signals.of = () => ({ status: 'failed' });
      redraw();
      expect(usage(result.current)).toEqual(['Could not be read.', 'Could not be read.']);

      fails(type, UNAVAILABLE);

      expect(usage(result.current)).toEqual(before);
    });

  it('keeps what was said of a cluster with no metrics server', () => {
    signals.of = () => ({ status: 'unsupported' });
    const { result, before } = totalled();

    fails(nodeDefinition.type, UNAVAILABLE);

    expect(usage(result.current)).toEqual(before);
  });

  it('keeps the totals while the Nodes are read again and while the metrics are on their way', () => {
    const { result, before, redraw } = totalled();
    act(() => {
      for (const read of readsOf(nodeDefinition.type)) {
        fake.reread(read);
      }
    });
    expect(usage(result.current)).toEqual(before);

    act(() => {
      for (const read of readsOf(nodeDefinition.type)) {
        read.again = false;
      }
    });
    signals.loading = true;
    redraw();
    expect(usage(result.current)).toEqual(before);

    signals.loading = false;
    signals.of = (_node, signal) => ({ status: 'ok', value: signal === 'cpu.usage' ? 0.1 : 1024 ** 3 });
    redraw();
    expect(usage(result.current)).not.toEqual(before);
  });

  it.each([
    ['the metrics', () => { signals.of = () => ({ status: 'denied' }); }],
    ['the Nodes', () => { fails(nodeDefinition.type, FORBIDDEN); }],
  ])('takes the totals back where the person may no longer read %s, also while another read is not answered', (_name, refuses) => {
    const { result, before, redraw } = totalled();
    fails(podDefinition.type, UNAVAILABLE);
    refuses();
    redraw();

    expect(usage(result.current)).not.toEqual(before);
  });

  it('says live metrics are off, and totals what a person just asked for', () => {
    signals.off = true;
    expect(usage(shown(THREE).current)).toEqual(['Live metrics are off.', 'Live metrics are off.']);
    cleanup();

    signals.last = true;
    expect(cluster(shown(THREE).current).rows.find((row) => row.id === 'cpu')?.cell).toMatchObject({ kind: 'ratio', text: '3 of 16 cores' });
  });

  it('the total is the sum of every node', () => {
    const result = shown(THREE);

    expect(cluster(result.current).rows.filter((row) => row.id === 'cpu' || row.id === 'memory')).toMatchObject([
      { label: 'CPU', cell: { kind: 'ratio', value: 0.2, text: '3.2 of 16 cores' } },
      { label: 'Memory', cell: { kind: 'ratio', value: 7 / 24, text: '7 of 24 GiB' } },
    ]);
  });

  it('says millicores as the other pages do', () => {
    signals.of = (_node, signal) => ({ status: 'ok', value: signal === 'cpu.usage' ? 0.1 : 1024 ** 3 });

    expect(cluster(shown(THREE).current).rows.find((row) => row.id === 'cpu')?.cell).toMatchObject({ text: '300 mCPU of 16 cores' });
  });

  it('asks the current values every 30 seconds, of the Nodes it holds, 256 to a call', () => {
    shown(Array.from({ length: 300 }, (_, index) => sized(`n${index}`)));

    const calls = asked().slice(-4);
    expect(calls.map(({ subjects, enabled }) => [subjects.length, enabled])).toEqual([[256, true], [44, true], [0, false], [0, false]]);
    for (const call of calls) {
      expect(call).toMatchObject({ signals: ['cpu.usage', 'memory.working_set'], intervalMs: 15_000 });
      expect(call.window).toBeUndefined();
    }
  });

  it('one node without a sample gives no total', () => {
    signals.of = (node, signal) => (node === 'b' ? { status: 'missing' } : measured(node, signal));

    expect(usage(shown(THREE).current)).toEqual(['1 of 3 nodes has no sample', '1 of 3 nodes has no sample']);
  });

  it('1,025 nodes are not totalled', () => {
    const result = shown(Array.from({ length: 1025 }, (_, index) => sized(`n${index}`)));

    expect(usage(result.current)).toEqual(['Not totalled: more than 1,024 nodes.', 'Not totalled: more than 1,024 nodes.']);
    expect(asked().every(({ subjects }) => subjects.length === 0)).toBe(true);
  });

  it('gives no total of a list that is not complete', () => {
    const { result } = mount();
    facts();
    act(() => {
      for (const read of fake.pending()) {
        fake.page(read, read.type === nodeDefinition.type ? records(nodeDefinition.type, THREE) : []);
      }
    });

    expect(usage(result.current)).toEqual(['Not totalled: the list of nodes is not complete.', 'Not totalled: the list of nodes is not complete.']);
  });

  it('a refused read says so', () => {
    signals.of = () => ({ status: 'denied' });

    expect(usage(shown(THREE).current)).toEqual(['The cluster refused this metrics read.', 'The cluster refused this metrics read.']);
  });

  it('says there is no metrics server in a cluster without one', () => {
    signals.of = () => ({ status: 'unsupported' });

    expect(usage(shown(THREE).current)).toEqual(['No metrics server in this cluster.', 'No metrics server in this cluster.']);
  });
});

// --- the Pods by state and the recent warnings --------------------------------------------------------------------------------------------------------------------

describe('the Pods by state and the recent warnings', () => {
  const byState = (page: DetailPageViewV1) => overview(page).sections.find((section) => section.id === 'pod-states') as DetailKvSection;
  const warnings = (page: DetailPageViewV1) => overview(page).sections.find((section) => section.id === 'warnings') as DetailListSection;

  it('counts the Pods by the state each shows in the list, the most first', () => {
    const view = mount();
    answer(TROUBLE);
    expect(byState(view.result.current).rows.map((row) => [row.label, say(row.cell)])).toEqual([['Running', '3'], ['CrashLoopBackOff', '1']]);
  });

  it('says why the Pods are not counted, and never that there are none', () => {
    const view = mount();
    const rows = () => byState(view.result.current).rows.map((row) => [row.label, say(row.cell)]);
    fail(podDefinition.type, FORBIDDEN);
    expect(rows()).toEqual([['Pods', 'Access denied']]);
  });

  it('reads the warnings of the connection alone, and shows them with a link to the object', () => {
    signals.warnings = [{ id: 'uid\nv1\nPod\nshop\napi-1', at: NOW - MINUTE, severity: 'warning', reason: 'BackOff', message: 'Back-off restarting', count: 2, subject: 'api-1' }];
    const view = mount();
    answer(TROUBLE);
    expect(signals.events.at(-1)).toEqual({ subject: { pluginId: 'kubernetes', route: { connection: 'kind-a' } }, signal: 'warnings', enabled: true });
    expect(warnings(view.result.current).rows.map((row) => [say(row.title), row.to])).toEqual([['BackOff \u00b7 Pod api-1 \u00b7 2 times', { page: 'pod', params: { namespace: 'shop', name: 'api-1' } }]]);
  });

  const warned = (name: string, ago: number) => ({ id: `uid-${name}\nv1\nPod\nshop\n${name}`, at: NOW - ago, severity: 'warning', reason: 'BackOff', message: 'Back-off restarting', count: 1, subject: name });

  it('asks the one namespace chosen for its warnings, which a person whose rights are in it may read', () => {
    mount({ ...CONTEXT, scope: [{ dimension: 'namespace', match: 'oneOf', values: ['shop'] }] });
    answer(TROUBLE);
    expect(signals.events.at(-1)).toEqual({
      subject: {
        pluginId: 'kubernetes',
        route: { connection: 'kind-a' },
        reference: { address: { provider: 'kubernetes', authority: 'local:test', type: 'k8s:/namespaces', scope: [], id: 'shop' } },
      },
      signal: 'warnings',
      enabled: true,
    });
  });

  it('asks the whole connection where several namespaces are chosen', () => {
    mount({ ...CONTEXT, scope: [{ dimension: 'namespace', match: 'oneOf', values: ['shop', 'other'] }] });
    answer(TROUBLE);
    expect(signals.events.at(-1)).toEqual({ subject: { pluginId: 'kubernetes', route: { connection: 'kind-a' } }, signal: 'warnings', enabled: true });
  });

  it('moves no warning while the pointer or the focus is in their card', () => {
    signals.warnings = [warned('a', 2 * MINUTE)];
    const view = mount();
    answer(TROUBLE);
    const titlesOf = () => warnings(view.result.current).rows.map((row) => say(row.title));
    const card = document.body.appendChild(document.createElement('div'));
    card.setAttribute('data-detail-section', 'warnings');
    const row = card.appendChild(document.createElement('button'));
    const outside = document.body.appendChild(document.createElement('button'));
    render(<>{view.result.current.source.view?.layer}</>);
    const later = () => {
      signals.warnings = [warned('new', 0), warned('a', 2 * MINUTE)];
      view.rerender({ ...CONTEXT });
    };

    fireEvent.pointerOver(row);
    later();
    expect(titlesOf()).toEqual(['BackOff \u00b7 Pod a']);
    act(() => row.focus());
    fireEvent.pointerOver(outside);
    // The focus is still on it.
    expect(titlesOf()).toEqual(['BackOff \u00b7 Pod a']);
    act(() => outside.focus());
    expect(titlesOf()).toEqual(['BackOff \u00b7 Pod new', 'BackOff \u00b7 Pod a']);
    card.remove();
    outside.remove();
  });
});

it('reads and starts nothing for a route that names a connection which is not in the kubeconfig any more', () => {
  fake.set({ phase: 'disconnected' });
  const { result } = mount({ plugin: 'kubernetes', route: { page: 'overview', connection: 'prod-0123456789', params: {} } });
  expect(fake.reads).toEqual([]);
  expect(fake.connect).not.toHaveBeenCalled();
  expect(result.current.source.state).toEqual({ kind: 'failed', message: 'prod is not in the kubeconfig any more. Choose another connection.' });
});

it('reads and starts none of several connections where the route names none, and asks for one', () => {
  fake.set({ phase: 'disconnected', connections: [{ id: 'kind-a' }, { id: 'kind-b' }] });
  const { result } = mount({ plugin: 'kubernetes', route: { page: 'overview', params: {} } });
  expect(fake.reads).toEqual([]);
  expect(fake.connect).not.toHaveBeenCalled();
  expect(result.current.source.state).toEqual({ kind: 'failed', message: 'Choose a connection.' });
});
