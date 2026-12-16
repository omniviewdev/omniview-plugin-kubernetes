import type { Count } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ACCESS, CLUSTER, CONFIG, KINDS, NETWORK, SIDEBAR_GROUPS, STORAGE, WORKLOADS } from '../kinds';

import type { SidebarCounts } from './count';
import { forgetSidebarCounts, invalidateCounts } from './countStores';
import { openKey, publishOpenCount, resetOpenCounts, type OpenCountClaim } from './openCounts';
import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from './scope';
import { INVALIDATION_WINDOW_MS, MAX_ANSWER_AGE_MS } from './store';
import { fake, hooks, isCount, type FakeRead, type Outcome } from './testing';
import { useSidebarCounts, type SidebarCountsInput } from './useSidebarCounts';

// The sidebar's counts are read through the runtime's own hooks, a pool of four slots at a time, for what is on screen. The runtime is a fake that keeps count of the reads it is asked for (`./testing.ts`): a read
// starts when a request key appears, is in flight until the test answers it, and is dropped, cancelled if it is in flight, when its last observer goes, as the real `useResources` does with `gcTime: 0`.
// The factory loads the fakes itself: `vi.mock` is hoisted above the imports of this file, which a static import of the fakes could not be seen from.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return { ...actual, ...fakes };
});

const GROUPS = SIDEBAR_GROUPS.map((group) => group.id);
const TEN_MINUTES = 600_000;
const types = (reads: readonly FakeRead[]): readonly string[] => reads.map((read) => read.type);
const typesOf = (kinds: ReadonlyArray<{ readonly type: string }>): readonly string[] => kinds.map((kind) => kind.type);

const NODES = CLUSTER[0];
const NAMESPACES = CLUSTER[1];
const PODS = WORKLOADS[0];
const SECRETS = CONFIG[1];

const input = (over: Partial<SidebarCountsInput> = {}): SidebarCountsInput => ({ plugin: 'kubernetes', connection: 'kind-a', open: [], scope: ALL_NAMESPACES, ...over });
const mount = (over: Partial<SidebarCountsInput> = {}) => renderHook<SidebarCounts, SidebarCountsInput>((props) => useSidebarCounts(props), { initialProps: input(over) });

/** What the sidebar draws for an entry: the number, or none (`null`: the slot is held, with nothing in it). */
const shown = (counts: SidebarCounts, page: string) => counts.get(page) ?? null;

const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });

/** What the runtime says of a read the user may not make (the shape `useKindRows.test.tsx` uses for the same thing), and of one that was refused with the 403 the host maps it to. */
const FORBIDDEN = { code: 'FORBIDDEN', title: '', message: 'Source session failed.' };
const FORBIDDEN_403 = { type: 'omniview:resource/forbidden', title: 'Access denied', status: 403, detail: 'The operation could not be completed.' };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  fake.reset(KINDS);
});

afterEach(() => {
  cleanup();
  forgetSidebarCounts();
  resetOpenCounts();
  vi.useRealTimers();
});

describe('the read of a count: a page of one, through the target resolved for the kind', () => {
  it('resolves the target of the kind in the connection, and reads a page of one of it: no collection, no live source', () => {
    mount({ open: [] });

    expect(hooks.useResolvedResourceTarget).toHaveBeenCalledWith({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, type: NODES?.type, scope: undefined, enabled: true });
    const [read] = fake.counts();
    expect(read).toBeDefined();
    expect(hooks.useResources).toHaveBeenCalledWith({
      pluginID: 'kubernetes',
      request: { targetId: read?.targetId, request: { target: expect.objectContaining({ type: NODES?.type, route: { connection: 'kind-a' } }) as unknown, pageSize: 1 } },
      collection: false,
    });
  });

  it('reads through the plugin id the host installed the plugin under', () => {
    mount({ plugin: 'kubernetes-qa' });

    for (const hook of [hooks.useResolvedResourceTarget, hooks.useResources]) {
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes-qa' }));
      expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ pluginID: 'kubernetes' }));
    }
  });

  it('reads the catalog once for the whole sidebar, and the connection\'s readiness once, not once for each kind', () => {
    mount({ open: GROUPS });
    fake.drain();

    const catalogCalls = hooks.useResourceTypes.mock.calls.filter(([options]) => options.enabled !== false);
    expect(catalogCalls.length).toBeGreaterThan(0);
    for (const [options] of catalogCalls) {
      expect(options).toEqual({ pluginID: 'kubernetes', route: { connection: 'kind-a' }, enabled: true });
    }
    expect(hooks.useConnectionReadiness).toHaveBeenCalledWith({ pluginID: 'kubernetes', connectionID: 'kind-a', enabled: true });
  });

  it('draws nothing for a kind while its read is on its way: the slot is held and empty', () => {
    const { result } = mount({ open: [] });

    expect(fake.pending(isCount)).toHaveLength(2);
    expect(shown(result.current, NODES?.page ?? '')).toBeNull();
  });
});

describe('what each kind of answer draws', () => {
  it.each<[string, Count | undefined, unknown]>([
    ['an exact count', { kind: 'exact', value: '12' }, 12],
    ['an exact count of nothing', { kind: 'exact', value: '0' }, 0],
    ['an estimate', { kind: 'estimate', value: '1200' }, { value: 1200, approximate: true }],
    ['an unknown count', { kind: 'unknown' }, null],
    ['a page that carries no count', undefined, null],
    ['a value that is not a canonical decimal', { kind: 'exact', value: '007' }, null],
    ['a value beyond the numbers that count exactly', { kind: 'exact', value: '9007199254740993' }, null],
  ])('draws %s as %j', (_name, count, expected) => {
    fake.script(NODES?.type ?? '', { count });
    const { result } = mount({ open: [] });

    fake.drain();

    expect(shown(result.current, NODES?.page ?? '')).toEqual(expected);
  });

  it('draws each kind its own answer, and no kind another\'s', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '5025' } });
    fake.script(CONFIG[0]?.type ?? '', { count: { kind: 'estimate', value: '300' } });
    const { result } = mount({ open: ['workloads', 'config'] });

    fake.drain();

    expect(shown(result.current, 'pods')).toBe(5025);
    expect(shown(result.current, 'configmaps')).toEqual({ value: 300, approximate: true });
    expect(shown(result.current, 'deployments')).toBe(1);
  });

  it('keeps the number while the count is read again, because an event said the kind changed, and draws the new one when it arrives', () => {
    fake.script(NODES?.type ?? '', { count: { kind: 'exact', value: '3' } });
    const { result } = mount({ open: [] });
    fake.drain();
    expect(shown(result.current, 'nodes')).toBe(3);

    fake.script(NODES?.type ?? '', { count: { kind: 'exact', value: '4' } });
    act(() => {
      invalidateCounts('kubernetes', 'kind-a', NODES?.type ?? '');
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
    expect(types(fake.pending(isCount))).toEqual([NODES?.type]);
    expect(shown(result.current, 'nodes')).toBe(3);

    fake.drain();
    expect(shown(result.current, 'nodes')).toBe(4);
  });
});

describe('the cost of counting: only what is on screen, four reads at a time, and nothing again until something says it changed', () => {
  it('reads each of the 31 kinds once when every group is open, all of them a page of one, never more than four at a time, and then nothing, however long it waits', () => {
    expect(KINDS).toHaveLength(31);
    mount({ open: GROUPS });
    // The four slots are full as soon as the sidebar is on screen.
    expect(fake.pending(isCount)).toHaveLength(4);

    fake.drain();

    expect(fake.counts()).toHaveLength(31);
    expect([...types(fake.counts())].sort()).toEqual([...typesOf(KINDS)].sort());
    expect(fake.reads.every((read) => read.pageSize === 1 && !read.collection)).toBe(true);
    expect(fake.peak).toBe(4);
    expect(fake.cancelled()).toEqual([]);

    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });

    expect(fake.reads).toHaveLength(31);
    expect(fake.pending()).toEqual([]);
  });

  it('keeps four reads in flight while there is a kind left to read, and never more, whichever read answers first', () => {
    mount({ open: GROUPS });

    for (let guard = 0; guard < 100 && fake.pending(isCount).length > 0; guard += 1) {
      const last = fake.pending(isCount).at(-1);
      expect(last).toBeDefined();
      act(() => {
        fake.answer(last as FakeRead);
      });
      expect(fake.pending(isCount)).toHaveLength(fake.counts().length < 31 ? 4 : 31 - fake.counts().filter((read) => read.state === 'answered').length);
    }

    expect(fake.counts()).toHaveLength(31);
    expect(fake.peak).toBe(4);
  });

  it('reads the top level only while no group is open: Nodes and Namespaces are always on screen', () => {
    mount({ open: [] });
    fake.drain();

    expect(types(fake.counts())).toEqual(typesOf(CLUSTER));
  });

  it('reads the kinds of the groups that are open, and of those only', () => {
    mount({ open: ['network'] });
    fake.drain();

    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(NETWORK)]);
  });

  it('reads in the order of the sidebar, whatever order the host lists the open groups in', () => {
    mount({ open: ['storage', 'workloads'] });
    fake.drain();

    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS), ...typesOf(STORAGE)]);
  });

  it('ignores an open group it has no kinds for', () => {
    mount({ open: ['nowhere', 'access'] });
    fake.drain();

    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(ACCESS)]);
  });

  it('reads nothing again however long it waits: ten minutes pass with every group open and every count in, and no timer is left, no read made', () => {
    mount({ open: GROUPS });
    fake.drain();
    expect(fake.counts()).toHaveLength(31);
    expect(vi.getTimerCount()).toBe(0);

    for (let minute = 0; minute < 10; minute += 1) {
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
    }

    expect(fake.counts()).toHaveLength(31);
    expect(fake.reads).toHaveLength(31);
    expect(fake.pending()).toEqual([]);
    expect(fake.cancelled()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads a group again when it is opened again, and draws the numbers it had meanwhile: what comes back on screen is read at once', () => {
    const { rerender, result } = mount({ open: ['workloads'] });
    fake.drain();
    expect(fake.counts()).toHaveLength(9);
    expect(shown(result.current, 'pods')).toBe(1);

    rerender(input({ open: [] }));
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(fake.counts()).toHaveLength(9);
    rerender(input({ open: ['workloads'] }));

    // The workloads are read again, in the order of the sidebar, and the number each had stays drawn. The top level stayed on screen: it is said to have changed (below), and is not read at once.
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
    expect(shown(result.current, 'pods')).toBe(1);
    fake.drain();

    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS), ...typesOf(WORKLOADS)]);
    expect(fake.peak).toBe(4);
  });

  it('reads what comes back on screen however long it was away, and nothing for the time that passed', () => {
    const { rerender } = mount({ open: ['workloads'] });
    fake.drain();
    rerender(input({ open: [] }));
    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    expect(fake.counts()).toHaveLength(9);

    rerender(input({ open: ['workloads'] }));

    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
  });

  it('stops the reads of a group that is collapsed: what is in flight is cancelled, and none of its kinds is read later', () => {
    const { rerender } = mount({ open: GROUPS });
    expect(types(fake.pending(isCount))).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS).slice(0, 2)]);

    rerender(input({ open: GROUPS.filter((id) => id !== 'workloads') }));

    // The reads of Pods and Deployments were in flight, and are cancelled; their slots go to the next kinds on screen, which are the first of Config.
    expect(types(fake.cancelled())).toEqual(typesOf(WORKLOADS).slice(0, 2));
    expect(types(fake.pending(isCount))).toEqual([...typesOf(CLUSTER), ...typesOf(CONFIG).slice(0, 2)]);

    fake.drain();
    const asked = types(fake.counts());
    for (const type of typesOf(WORKLOADS).slice(2)) {
      expect(asked).not.toContain(type);
    }
    expect(asked.filter((type) => type === PODS?.type)).toHaveLength(1);
    expect(fake.peak).toBe(4);
  });

  it('reads only the kinds of a group that is opened, at once: the kinds of the other groups are not read again', () => {
    const { rerender } = mount({ open: [] });
    fake.drain();
    expect(types(fake.counts())).toEqual(typesOf(CLUSTER));

    rerender(input({ open: ['workloads'] }));
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
    fake.drain();

    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS)]);
  });

  it('reads the kinds of the top level again when a group is opened, a window later and once however many groups are opened: no group brings them back, and nothing else says they changed', () => {
    fake.script(NAMESPACES?.type ?? '', exact(6));
    const { rerender, result } = mount({ open: [] });
    fake.drain();
    expect(shown(result.current, 'namespaces')).toBe(6);

    // A namespace is created and no page holds Namespaces open to say so. The person opens two groups.
    fake.script(NAMESPACES?.type ?? '', exact(7));
    rerender(input({ open: ['workloads', 'config'] }));
    fake.drain();
    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS), ...typesOf(CONFIG)]);
    expect(shown(result.current, 'namespaces')).toBe(6);

    act(() => {
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
    expect(types(fake.pending(isCount))).toEqual(typesOf(CLUSTER));
    expect(shown(result.current, 'namespaces')).toBe(6);
    fake.drain();

    expect(shown(result.current, 'namespaces')).toBe(7);
    expect(types(fake.counts())).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS), ...typesOf(CONFIG), ...typesOf(CLUSTER)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not read the top level again for a group that is collapsed, or when the host says again the groups that are open, however long it waits', () => {
    const { rerender } = mount({ open: ['workloads'] });
    fake.drain();
    expect(fake.counts()).toHaveLength(9);

    rerender(input({ open: ['workloads'] }));
    rerender(input({ open: [] }));
    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });

    expect(fake.counts()).toHaveLength(9);
    expect(fake.pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads nothing when it renders again: not on every render, not while a read is on its way, not for an open list that is the same list', () => {
    const { rerender } = mount({ open: GROUPS });
    expect(fake.counts()).toHaveLength(4);

    for (let render = 0; render < 3; render += 1) {
      rerender(input({ open: [...GROUPS], scope: { kind: 'all' } }));
    }
    expect(fake.counts()).toHaveLength(4);

    fake.drain();
    for (let render = 0; render < 3; render += 1) {
      rerender(input({ open: [...GROUPS], scope: { kind: 'all' } }));
    }

    expect(fake.counts()).toHaveLength(31);
  });

  it('stops everything when the sidebar goes away: its reads are cancelled and no timer is left to read later', () => {
    const { unmount } = mount({ open: GROUPS });
    expect(fake.pending(isCount)).toHaveLength(4);

    unmount();

    expect(fake.pending()).toEqual([]);
    expect(fake.cancelled()).toHaveLength(4);

    const second = mount({ open: [] });
    fake.drain();
    expect(vi.getTimerCount()).toBe(0);
    second.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads the counts of another connection when it is told to: they are that connection\'s own', () => {
    const { rerender } = mount({ open: [] });
    fake.drain();

    rerender(input({ open: [], connection: 'kind-b' }));

    expect(fake.pending(isCount)).toHaveLength(2);
    expect(hooks.useResolvedResourceTarget).toHaveBeenCalledWith(expect.objectContaining({ route: { connection: 'kind-b' }, enabled: true }));
    expect(fake.pending(isCount).map((read) => read.connection)).toEqual(['kind-b', 'kind-b']);
  });
});

describe('the scope: counts follow the namespaces chosen', () => {
  const resolved = () => hooks.useResolvedResourceTarget.mock.calls.map(([options]) => options).filter((options) => options.enabled === true);
  const resolvedFor = (type: string) => resolved().filter((options) => options.type === type);

  it('reads every namespace with no constraint when the scope is all of them, for a namespaced kind and a cluster-scoped one alike', () => {
    mount({ open: ['workloads'] });
    fake.drain();

    expect(resolved().length).toBeGreaterThan(0);
    for (const options of resolved()) {
      expect(options.scope).toBeUndefined();
    }
  });

  it('puts the namespace chosen on the target of a namespaced kind, and nothing on a kind that lives in no namespace', () => {
    mount({ open: ['workloads'], scope: oneOf('dev') });
    fake.drain();

    for (const type of typesOf(WORKLOADS)) {
      expect(resolvedFor(type).every((options) => JSON.stringify(options.scope) === JSON.stringify([{ dimension: 'namespace', match: 'oneOf', values: ['dev'] }]))).toBe(true);
      expect(resolvedFor(type).length).toBeGreaterThan(0);
    }
    for (const type of typesOf(CLUSTER)) {
      expect(resolvedFor(type).length).toBeGreaterThan(0);
      expect(resolvedFor(type).every((options) => options.scope === undefined)).toBe(true);
    }
  });

  it('reads again when the scope changes: the namespaced kinds, with the new constraint; a kind of the cluster counts the same in any scope and is not read again', () => {
    const { rerender } = mount({ open: ['workloads'] });
    fake.drain();
    const before = fake.counts().length;
    expect(before).toBe(9);

    rerender(input({ open: ['workloads'], scope: oneOf('dev') }));
    fake.drain();

    expect(types(fake.counts().slice(before))).toEqual(typesOf(WORKLOADS));
    expect(fake.peak).toBe(4);
    for (const read of fake.counts().slice(before)) {
      expect(read.targetId).toContain('"dev"');
    }
  });

  it('draws what the new scope answers, and the old answer is not drawn for it', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '100' } });
    const { result, rerender } = mount({ open: ['workloads'] });
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(100);

    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '7' } });
    rerender(input({ open: ['workloads'], scope: oneOf('dev') }));
    expect(shown(result.current, 'pods')).toBeNull();
    fake.drain();

    expect(shown(result.current, 'pods')).toBe(7);
  });

  it('reads the namespaced kinds again when the scope goes back to what it was: their counts come back on screen, and a kind of the cluster, which stayed, is not read again', () => {
    const { rerender } = mount({ open: ['workloads'] });
    fake.drain();
    rerender(input({ open: ['workloads'], scope: oneOf('dev') }));
    fake.drain();
    const before = fake.counts().length;

    rerender(input({ open: ['workloads'] }));
    fake.drain();

    expect(types(fake.counts().slice(before))).toEqual(typesOf(WORKLOADS));
  });

  it('does not read again for a new object that says the same choice', () => {
    const { rerender } = mount({ open: ['workloads'], scope: oneOf('b', 'a') });
    fake.drain();
    const before = fake.counts().length;

    rerender(input({ open: ['workloads'], scope: oneOf('a', 'b', 'a') }));

    expect(fake.counts()).toHaveLength(before);
    expect(fake.pending()).toEqual([]);
  });

  it('draws nothing for a choice of several namespaces when a part says unknown: the backend has no count of several, and a part it cannot count leaves the sum unknown', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'unknown' } });
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });

    fake.drain();

    expect(shown(result.current, 'pods')).toBeNull();
  });
});

/** Answers every count read that is in flight with what `outcome` says of it, then those the answers set going, until none is left. */
function drainWith(outcome: (read: FakeRead) => Outcome): void {
  for (let rounds = 0; rounds < 200; rounds += 1) {
    const batch = fake.pending(isCount);
    if (batch.length === 0) {
      return;
    }

    act(() => {
      for (const read of batch) {
        fake.answer(read, outcome(read));
      }
    });
  }

  throw new Error('The count reads never ran out');
}

const exact = (value: number): Outcome => ({ count: { kind: 'exact', value: String(value) } });
/** What a namespace holds, by its name: the exact count of the part read in it. */
const holding = (counts: Readonly<Record<string, number>>) => (read: FakeRead): Outcome => exact(counts[read.namespaces?.[0] ?? ''] ?? 1);

// A choice of several namespaces is counted by one read for each, summed (SC1): the backend has no count for several (`unknown`), so the plugin reads each namespace on its own, within the four slots and the cache it always counts by, and the
// entry draws the sum only when every part is known. The number of namespaces it does so for is capped (`MAX_NAMESPACE_READS`).
describe('the scope: several namespaces, counted by one read for each and summed', () => {
  const ofType = (type: string) => fake.counts().filter((read) => read.type === type);

  it('reads each namespace chosen on its own, sorted and each once: a count of the kind in each, and none of the namespaces together', () => {
    mount({ open: ['workloads'], scope: oneOf('b', 'a', 'b') });
    fake.drain();

    for (const type of typesOf(WORKLOADS)) {
      expect(ofType(type).map((read) => read.namespaces)).toEqual([['a'], ['b']]);
    }
  });

  it('reads a kind that lives in no namespace once, with no constraint, however many namespaces are chosen: it counts the same in all of them', () => {
    mount({ open: [], scope: oneOf('a', 'b', 'c') });
    fake.drain();

    expect(types(fake.counts())).toEqual(typesOf(CLUSTER));
    expect(fake.counts().every((read) => read.namespaces === undefined)).toBe(true);
  });

  it('draws the sum of the parts once every part is known', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b', 'c') });

    drainWith(holding({ a: 1, b: 20, c: 300 }));

    expect(shown(result.current, 'pods')).toBe(321);
    expect(shown(result.current, 'deployments')).toBe(321);
  });

  it('draws nothing until every part is known, and never a partial sum: not the first part, nor all but the last', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b', 'c') });
    const parts = () => ofType(PODS?.type ?? '');
    // The four slots hold Nodes, Namespaces and the first two parts of Pods: the third waits until one of them answers.
    expect(parts()).toHaveLength(2);

    act(() => {
      fake.answer(parts()[0] as FakeRead, exact(1));
    });
    expect(shown(result.current, 'pods')).toBeNull();

    act(() => {
      fake.answer(parts()[1] as FakeRead, exact(20));
    });
    expect(parts()).toHaveLength(3);
    expect(shown(result.current, 'pods')).toBeNull();

    act(() => {
      fake.answer(parts()[2] as FakeRead, exact(300));
    });
    expect(shown(result.current, 'pods')).toBe(321);
  });

  it('draws a zero when every part is zero: that is a count, and not the nothing of a part that was not read', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });

    drainWith(() => exact(0));

    expect(shown(result.current, 'pods')).toBe(0);
  });

  it.each<[string, Outcome]>([
    ['says unknown', { count: { kind: 'unknown' } }],
    ['carries no count', {}],
    ['failed', { error: new Error('The cluster did not answer.') }],
    ['was refused', { error: FORBIDDEN }],
  ])('draws nothing for a kind when one of its parts %s, and draws the kinds that are known', (_name, bad) => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });

    drainWith((read) => (read.type === PODS?.type && read.namespaces?.[0] === 'b' ? bad : exact(5)));

    expect(shown(result.current, 'pods')).toBeNull();
    expect(shown(result.current, 'deployments')).toBe(10);
  });

  it('draws an approximate sum when a part is an estimate: the sum is no better than its worst part', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });

    drainWith((read) => (read.namespaces?.[0] === 'a' ? { count: { kind: 'estimate', value: '1000' } } : exact(5)));

    expect(shown(result.current, 'pods')).toEqual({ value: 1005, approximate: true });
  });

  it('never has more than four reads in flight, the parts of every kind on screen included, and reads one for each part: 9 kinds in no namespace, 22 in one', () => {
    mount({ open: GROUPS, scope: oneOf('a', 'b', 'c') });
    expect(fake.pending(isCount)).toHaveLength(4);

    drainWith(() => exact(1));

    expect(fake.peak).toBe(4);
    expect(fake.counts()).toHaveLength(9 + 22 * 3);
    expect(fake.cancelled()).toEqual([]);
  });

  it('reads only the namespace that is new when the choice grows: the answers of the others are kept for the interval', () => {
    const { rerender } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
    drainWith(holding({ a: 1, b: 20, c: 300 }));
    const before = fake.counts().length;

    rerender(input({ open: ['workloads'], scope: oneOf('a', 'b', 'c') }));
    drainWith(holding({ a: 1, b: 20, c: 300 }));

    const added = fake.counts().slice(before);
    expect(types(added)).toEqual(typesOf(WORKLOADS));
    expect(added.every((read) => read.namespaces?.length === 1 && read.namespaces[0] === 'c')).toBe(true);
  });

  it('draws the sum of the parts it has, with no read, when the choice shrinks: they are the answers of the namespaces that stay', () => {
    const { result, rerender } = mount({ open: ['workloads'], scope: oneOf('a', 'b', 'c') });
    drainWith(holding({ a: 1, b: 20, c: 300 }));
    expect(shown(result.current, 'pods')).toBe(321);
    const before = fake.counts().length;

    rerender(input({ open: ['workloads'], scope: oneOf('a', 'b') }));

    expect(shown(result.current, 'pods')).toBe(21);
    expect(fake.counts()).toHaveLength(before);
  });

  it('draws nothing for the new choice until its parts are read: the sum of another choice is not its sum', () => {
    const { result, rerender } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
    drainWith(holding({ a: 1, b: 20, c: 300 }));
    expect(shown(result.current, 'pods')).toBe(21);

    rerender(input({ open: ['workloads'], scope: oneOf('c', 'd') }));

    expect(shown(result.current, 'pods')).toBeNull();
  });

  it('reads the parts again when an event says the kind changed, keeps the sum it has meanwhile and draws the new one when the parts arrive', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
    drainWith(holding({ a: 1, b: 2 }));
    expect(shown(result.current, 'pods')).toBe(3);

    act(() => {
      invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
    expect(types(fake.pending(isCount))).toEqual([PODS?.type, PODS?.type]);
    expect(shown(result.current, 'pods')).toBe(3);

    drainWith(holding({ a: 1, b: 5 }));
    expect(shown(result.current, 'pods')).toBe(6);
  });

  it('reads a part it was refused on once, and not again when an event says the kind changed, while the other parts of the kind are read again: a refusal is final until something asks again', () => {
    const refuseB = (read: FakeRead): Outcome => (read.type === SECRETS?.type && read.namespaces?.[0] === 'b' ? { error: FORBIDDEN } : exact(1));
    const { result } = mount({ open: ['config'], scope: oneOf('a', 'b') });
    drainWith(refuseB);
    const secretsIn = (namespace: string) => ofType(SECRETS?.type ?? '').filter((read) => read.namespaces?.[0] === namespace);
    expect(secretsIn('b')).toHaveLength(1);

    for (let change = 1; change <= 5; change += 1) {
      act(() => {
        invalidateCounts('kubernetes', 'kind-a', SECRETS?.type ?? '');
        vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
      });
      drainWith(refuseB);
      expect(secretsIn('a')).toHaveLength(change + 1);
    }

    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    drainWith(refuseB);

    expect(secretsIn('a')).toHaveLength(6);
    expect(secretsIn('b')).toHaveLength(1);
    expect(shown(result.current, 'secrets')).toBeNull();
  });

  describe('more namespaces than the cap', () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `ns-${String(index).padStart(2, '0')}`);

    it('reads one count of each kind in each namespace at the cap itself, and no more', () => {
      mount({ open: ['workloads'], scope: oneOf(...names(MAX_NAMESPACE_READS)) });
      fake.drain();

      for (const type of typesOf(WORKLOADS)) {
        expect(ofType(type)).toHaveLength(MAX_NAMESPACE_READS);
      }
    });

    it('reads no count of a namespaced kind above the cap, and draws none: that many reads for every kind on screen are the cost the cap is there to avoid', () => {
      const { result } = mount({ open: ['workloads'], scope: oneOf(...names(MAX_NAMESPACE_READS + 1)) });

      fake.drain();

      for (const type of typesOf(WORKLOADS)) {
        expect(ofType(type)).toEqual([]);
      }
      for (const kind of WORKLOADS) {
        expect(shown(result.current, kind.page)).toBeNull();
      }
    });

    it('still counts the kinds that live in no namespace, with no constraint: a choice of any number of namespaces does not narrow them', () => {
      const { result } = mount({ open: ['workloads'], scope: oneOf(...names(MAX_NAMESPACE_READS + 1)) });

      drainWith(() => exact(7));

      expect(types(fake.counts())).toEqual(typesOf(CLUSTER));
      expect(fake.counts().every((read) => read.namespaces === undefined)).toBe(true);
      expect(shown(result.current, 'nodes')).toBe(7);
      expect(shown(result.current, 'namespaces')).toBe(7);
    });

    it('reads again when the choice comes back within the cap', () => {
      const { result, rerender } = mount({ open: ['workloads'], scope: oneOf(...names(MAX_NAMESPACE_READS + 1)) });
      fake.drain();

      rerender(input({ open: ['workloads'], scope: oneOf('a') }));
      fake.drain();

      expect(shown(result.current, 'pods')).toBe(1);
    });
  });
});

describe('a kind the user may not list', () => {
  it.each([['FORBIDDEN', FORBIDDEN], ['a 403', FORBIDDEN_403]])('draws no count for it when its read says %s, and draws the others', (_name, error) => {
    fake.script(SECRETS?.type ?? '', { error });
    const { result } = mount({ open: ['config'] });

    fake.drain();

    expect(shown(result.current, 'secrets')).toBeNull();
    expect(shown(result.current, 'configmaps')).toBe(1);
    expect(shown(result.current, 'limitranges')).toBe(1);
    expect(shown(result.current, 'nodes')).toBe(1);
    expect(fake.counts()).toHaveLength(10);
  });

  it('frees the slot of a refused read, so that the kinds after it are read', () => {
    fake.script(CONFIG[0]?.type ?? '', { error: FORBIDDEN });
    fake.script(CONFIG[1]?.type ?? '', { error: FORBIDDEN });
    const { result } = mount({ open: ['config'] });

    fake.drain();

    expect(shown(result.current, 'resourcequotas')).toBe(1);
    expect(shown(result.current, 'poddisruptionbudgets')).toBe(1);
    expect(fake.counts()).toHaveLength(10);
  });

  // A refusal is final until the user does something that asks again: repeated 403s are noise in a cluster's audit log, and can trip an alert, for exactly the users this state is for. Time never asks, and nor does an event.
  describe('a kind it was refused on is not asked again by time, nor by an event that says the kind changed', () => {
    const secrets = () => fake.counts().filter((read) => read.type === SECRETS?.type);
    const advance = (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      fake.drain();
    };

    it.each([['FORBIDDEN', FORBIDDEN], ['a 403', FORBIDDEN_403]])('reads it once, and not again in ten minutes, nor when events say its kinds changed, while the other kinds are read again for them (%s)', (_name, error) => {
      fake.script(SECRETS?.type ?? '', { error });
      mount({ open: ['config'] });
      fake.drain();
      const configmaps = () => fake.counts().filter((read) => read.type === CONFIG[0]?.type);
      expect(secrets()).toHaveLength(1);

      advance(TEN_MINUTES);
      expect(configmaps()).toHaveLength(1);
      for (let change = 1; change <= 5; change += 1) {
        act(() => {
          invalidateCounts('kubernetes', 'kind-a', CONFIG[0]?.type ?? '');
          invalidateCounts('kubernetes', 'kind-a', SECRETS?.type ?? '');
          vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
        });
        fake.drain();
        expect(configmaps()).toHaveLength(change + 1);
      }

      expect(secrets()).toHaveLength(1);
    });

    it('reads it again, once, when its group is opened again: at once, and after any time', () => {
      fake.script(SECRETS?.type ?? '', { error: FORBIDDEN });
      const { rerender } = mount({ open: ['config'] });
      fake.drain();
      expect(secrets()).toHaveLength(1);

      rerender(input({ open: [] }));
      rerender(input({ open: ['config'] }));
      fake.drain();
      expect(secrets()).toHaveLength(2);

      rerender(input({ open: [] }));
      advance(TEN_MINUTES);
      rerender(input({ open: ['config'] }));
      fake.drain();
      expect(secrets()).toHaveLength(3);

      advance(TEN_MINUTES);
      expect(secrets()).toHaveLength(3);
    });

    it('reads it again, once, when the connection changes: the refusal was of the connection that said it', () => {
      fake.script(SECRETS?.type ?? '', { error: FORBIDDEN });
      const { rerender } = mount({ open: ['config'] });
      fake.drain();

      rerender(input({ open: ['config'], connection: 'kind-b' }));
      fake.drain();
      advance(TEN_MINUTES);

      expect(secrets().map((read) => read.connection)).toEqual(['kind-a', 'kind-b']);
    });

    it('reads it again, once, when the namespaces counted change, for a kind that has namespaces', () => {
      fake.script(SECRETS?.type ?? '', { error: FORBIDDEN });
      const { rerender } = mount({ open: ['config'] });
      fake.drain();
      expect(secrets()).toHaveLength(1);

      rerender(input({ open: ['config'], scope: oneOf('a') }));
      fake.drain();
      advance(TEN_MINUTES);

      expect(secrets()).toHaveLength(2);
    });

    it('does not read a kind that has no namespaces again when the namespaces counted change: its count is the same in any of them', () => {
      fake.script(STORAGE[0]?.type ?? '', { error: FORBIDDEN });
      const { rerender } = mount({ open: ['storage'] });
      fake.drain();
      const volumes = () => fake.counts().filter((read) => read.type === STORAGE[0]?.type);
      expect(volumes()).toHaveLength(1);

      rerender(input({ open: ['storage'], scope: oneOf('a') }));
      fake.drain();
      advance(TEN_MINUTES);

      expect(volumes()).toHaveLength(1);
    });

    it('reads it again, once, when its list was open and is left: the user went to see, and the sidebar looks again', () => {
      fake.script(SECRETS?.type ?? '', { error: FORBIDDEN });
      mount({ open: ['config'] });
      fake.drain();
      expect(secrets()).toHaveLength(1);

      let leave = () => {};
      act(() => {
        leave = publishOpenCount(openKey('kubernetes', 'kind-a', SECRETS?.type ?? ''), null).withdraw;
      });
      advance(TEN_MINUTES);
      expect(secrets()).toHaveLength(1);

      act(() => {
        leave();
      });
      fake.drain();
      advance(TEN_MINUTES);

      expect(secrets()).toHaveLength(2);
    });

    it('does not read a kind that failed some other way again by waiting, but only when an event says it changed: only a refusal is final, and nothing is asked again by the clock', () => {
      fake.script(SECRETS?.type ?? '', { error: new Error('connection reset') });
      mount({ open: ['config'] });
      fake.drain();
      expect(secrets()).toHaveLength(1);

      advance(TEN_MINUTES);
      expect(secrets()).toHaveLength(1);

      act(() => {
        invalidateCounts('kubernetes', 'kind-a', SECRETS?.type ?? '');
        vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
      });
      fake.drain();
      expect(secrets()).toHaveLength(2);
    });
  });

  it('draws no count for a read that failed some other way, or was cancelled by the runtime, and does not ask again by itself, at once or later', () => {
    fake.script(NODES?.type ?? '', { error: new Error('connection reset') });
    fake.script(CLUSTER[1]?.type ?? '', { error: { name: 'AbortError' } });
    const { result } = mount({ open: [] });

    fake.drain();

    expect(shown(result.current, 'nodes')).toBeNull();
    expect(shown(result.current, 'namespaces')).toBeNull();
    expect(fake.counts()).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(fake.counts()).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    expect(fake.counts()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('draws no count for a kind whose target cannot be resolved, reads nothing for it, and goes on to the others', () => {
    fake.failTarget(SECRETS?.type ?? '', FORBIDDEN);
    const { result } = mount({ open: ['config'] });

    fake.drain();

    expect(shown(result.current, 'secrets')).toBeNull();
    expect(shown(result.current, 'resourcequotas')).toBe(1);
    expect(types(fake.counts())).not.toContain(SECRETS?.type);
    expect(fake.counts()).toHaveLength(9);
  });

  // A target that failed stays in the runtime's cache with its error while it is resolved again (`isFetching`); the error is the last attempt's, and the attempt that is on its way may well succeed.
  it('does not take the old error of a target that is being resolved again for an answer: the slot waits for the attempt, and the others go on', () => {
    fake.failTarget(SECRETS?.type ?? '', FORBIDDEN, { fetching: true });
    const { result } = mount({ open: ['config'] });

    fake.drain();
    expect(shown(result.current, 'secrets')).toBeNull();
    expect(fake.counts()).toHaveLength(9);
    expect(fake.pending()).toEqual([]);

    // The attempt ends and fails: the slot is settled with no count, and the kind is not read again by waiting.
    act(() => {
      fake.failTarget(SECRETS?.type ?? '', FORBIDDEN);
    });
    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    expect(shown(result.current, 'secrets')).toBeNull();
    expect(fake.counts()).toHaveLength(9);
  });

  it('reads the kind when the attempt that was on its way succeeds', () => {
    fake.failTarget(SECRETS?.type ?? '', FORBIDDEN, { fetching: true });
    const { result } = mount({ open: ['config'] });
    fake.drain();
    expect(fake.counts()).toHaveLength(9);

    act(() => {
      fake.clearTarget(SECRETS?.type ?? '');
    });
    fake.drain();

    expect(types(fake.counts())).toContain(SECRETS?.type);
    expect(shown(result.current, 'secrets')).toBe(1);
  });
});

describe('a connection that is not connected: a read never connects (plan D4)', () => {
  it.each(['checking', 'connecting', 'disconnected', 'unauthorized', 'forbidden', 'not-found', 'error'] as const)('reads nothing while the connection is %s, and does not start it', (phase) => {
    fake.set({ phase });
    const { result } = mount({ open: GROUPS });

    expect(fake.reads).toEqual([]);
    expect(shown(result.current, 'pods')).toBeNull();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it('reads nothing while the plugin has no connection to read: the connections are on their way, or it has none', () => {
    const { result } = mount({ open: GROUPS, connection: undefined });

    expect(fake.reads).toEqual([]);
    expect(shown(result.current, 'nodes')).toBeNull();
    expect(hooks.useConnectionReadiness).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(hooks.useResourceTypes).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('starts reading when the connection becomes connected', () => {
    fake.set({ phase: 'connecting' });
    mount({ open: [] });
    expect(fake.reads).toEqual([]);

    act(() => {
      fake.set({ phase: 'connected' });
    });

    expect(fake.pending(isCount)).toHaveLength(2);
  });

  it('forgets what it read when the connection stops being connected, cancels what is in flight, and reads again when it is back, at once', () => {
    fake.script(PODS?.type ?? '', { count: { kind: 'exact', value: '9' } });
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(9);

    act(() => {
      fake.set({ phase: 'disconnected' });
    });
    expect(shown(result.current, 'pods')).toBeNull();
    expect(fake.pending()).toEqual([]);

    act(() => {
      fake.set({ phase: 'connected' });
    });
    expect(fake.pending(isCount)).toHaveLength(4);
    fake.drain();

    expect(fake.counts()).toHaveLength(18);
    expect(shown(result.current, 'pods')).toBe(9);
  });

  it('cancels the reads that are in flight when the connection is lost', () => {
    mount({ open: GROUPS });
    expect(fake.pending(isCount)).toHaveLength(4);

    act(() => {
      fake.set({ phase: 'error' });
    });

    expect(fake.pending()).toEqual([]);
    expect(fake.cancelled()).toHaveLength(4);
  });
});

describe('a kind the catalog does not serve: there is nothing to read', () => {
  it('reads the kinds it serves and not the others', () => {
    fake.serve(KINDS.filter((kind) => kind.page !== 'secrets' && kind.page !== 'storageclasses'));
    const { result } = mount({ open: GROUPS });

    fake.drain();

    expect(fake.counts()).toHaveLength(29);
    expect(types(fake.counts())).not.toContain(SECRETS?.type);
    expect(shown(result.current, 'secrets')).toBeNull();
    expect(shown(result.current, 'storageclasses')).toBeNull();
    expect(shown(result.current, 'pods')).toBe(1);
  });

  it('reads nothing until the catalog has answered, and then what it serves', () => {
    fake.set({ types: undefined });
    mount({ open: GROUPS });
    expect(fake.reads).toEqual([]);

    act(() => {
      fake.serve(WORKLOADS);
    });

    expect(types(fake.pending(isCount))).toEqual([...typesOf(WORKLOADS).slice(0, 4)]);
  });

  it('reads nothing of a kind that is added to the catalog later until it is on screen', () => {
    fake.serve(CLUSTER);
    mount({ open: ['workloads'] });
    fake.drain();
    expect(fake.counts()).toHaveLength(2);

    act(() => {
      fake.serve([...CLUSTER, ...WORKLOADS]);
    });

    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
  });
});

describe('a kind whose list is open: its count is the list\'s, with no second request', () => {
  const pods = openKey('kubernetes', 'kind-a', PODS?.type ?? '');

  it('is not read: the list says how many, from the source it lists', () => {
    publishOpenCount(pods, 12);
    const { result } = mount({ open: GROUPS });

    fake.drain();

    expect(fake.counts()).toHaveLength(30);
    expect(types(fake.counts())).not.toContain(PODS?.type);
    expect(shown(result.current, 'pods')).toBe(12);
  });

  it('follows the list as its count changes', () => {
    const { update } = publishOpenCount(pods, 12);
    const { result } = mount({ open: ['workloads'] });
    fake.drain();

    act(() => {
      update(13);
    });
    expect(shown(result.current, 'pods')).toBe(13);
    expect(fake.pending()).toEqual([]);
  });

  it('is not read while the list is open, whether it has a number to say yet or not', () => {
    publishOpenCount(pods, undefined);
    const { result } = mount({ open: ['workloads'] });

    fake.drain();

    expect(types(fake.counts())).not.toContain(PODS?.type);
    expect(shown(result.current, 'pods')).toBeNull();
  });

  it('keeps the number the sidebar has while the list that opens has none yet, and draws the list\'s when it has one', () => {
    fake.script(PODS?.type ?? '', exact(5));
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(5);

    let publication: OpenCountClaim;
    act(() => {
      publication = publishOpenCount(pods, undefined);
    });
    expect(shown(result.current, 'pods')).toBe(5);
    expect(fake.pending(isCount)).toEqual([]);

    act(() => {
      publication.update({ value: 99, approximate: true });
    });
    expect(shown(result.current, 'pods')).toEqual({ value: 99, approximate: true });
  });

  it('draws nothing for a list whose source cannot count: that is not a list that has no number yet', () => {
    fake.script(PODS?.type ?? '', exact(5));
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(5);

    act(() => {
      publishOpenCount(pods, null);
    });

    expect(shown(result.current, 'pods')).toBeNull();
    expect(fake.pending(isCount)).toEqual([]);
  });

  it('cancels the read of the kind that is in flight when its list opens, and keeps the number that read was refreshing', () => {
    fake.script(PODS?.type ?? '', exact(5));
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    act(() => {
      invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
    expect(types(fake.pending(isCount))).toContain(PODS?.type);
    const cancelled = fake.cancelled().length;

    act(() => {
      publishOpenCount(pods, undefined);
    });

    expect(fake.cancelled().length).toBe(cancelled + 1);
    expect(types(fake.pending(isCount))).not.toContain(PODS?.type);
    expect(shown(result.current, 'pods')).toBe(5);
  });

  it('draws the list\'s number when the list closes, and reads nothing for the kind however long it waits: the number is neither blank nor read again, until something says the kind changed', () => {
    fake.script(PODS?.type ?? '', exact(5));
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;

    let withdraw: () => void;
    act(() => {
      withdraw = publishOpenCount(pods, 12).withdraw;
    });
    expect(shown(result.current, 'pods')).toBe(12);

    act(() => {
      withdraw();
    });
    expect(shown(result.current, 'pods')).toBe(12);
    expect(fake.pending(isCount)).toEqual([]);

    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    expect(fake.pending(isCount)).toEqual([]);
    expect(fake.counts()).toHaveLength(reads);
    expect(shown(result.current, 'pods')).toBe(12);

    fake.script(PODS?.type ?? '', exact(14));
    act(() => {
      invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
    expect(types(fake.pending(isCount))).toEqual([PODS?.type]);
    expect(shown(result.current, 'pods')).toBe(12);
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(14);
  });

  it('keeps the number the sidebar had when the list closes with none to say, and reads the kind again: it may have changed while the list was open', () => {
    fake.script(PODS?.type ?? '', exact(5));
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    let withdraw: () => void;
    act(() => {
      withdraw = publishOpenCount(pods, undefined).withdraw;
    });
    expect(fake.pending(isCount)).toEqual([]);

    fake.script(PODS?.type ?? '', exact(8));
    act(() => {
      withdraw();
    });

    expect(shown(result.current, 'pods')).toBe(5);
    expect(types(fake.pending(isCount))).toEqual([PODS?.type]);
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(8);
  });

  it('keeps the numbers of each scope through a list that opens and closes, without disturbing another scope', () => {
    const dev = input({ open: ['workloads'], scope: oneOf('dev') });
    const prod = input({ open: ['workloads'], scope: oneOf('prod') });
    const scopedPods = openKey('kubernetes', 'kind-a', PODS?.type ?? '', dev.scope);
    fake.script(PODS?.type ?? '', exact(5));
    const { result, rerender } = mount(dev);
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(5);

    let withdraw: () => void;
    act(() => {
      withdraw = publishOpenCount(scopedPods, undefined).withdraw;
    });
    expect(shown(result.current, 'pods')).toBe(5);
    expect(fake.pending(isCount)).toEqual([]);

    fake.script(PODS?.type ?? '', exact(7));
    rerender(prod);
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(7);
    act(() => withdraw());
    expect(shown(result.current, 'pods')).toBe(7);

    // Back to the first scope: the number that was read for it is drawn at once, while its kinds are read again, as they come back on screen.
    rerender(dev);
    expect(shown(result.current, 'pods')).toBe(5);
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
  });

  it('draws the number of a list of several namespaces when it closes, while the parts are read', () => {
    const { withdraw } = publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? '', oneOf('a', 'b')), 12);
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
    fake.drain();

    act(() => {
      withdraw();
    });
    expect(types(fake.pending(isCount))).toEqual([PODS?.type, PODS?.type]);
    expect(shown(result.current, 'pods')).toBe(12);

    fake.drain();
    expect(shown(result.current, 'pods')).toBe(2);
  });

  it('draws the number a list of several namespaces said when it closes, and not the sum of parts the sidebar read before the list opened: the list\'s is the newer', () => {
    const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
    drainWith(holding({ a: 1, b: 2 }));
    expect(shown(result.current, 'pods')).toBe(3);

    let withdraw: () => void;
    act(() => {
      vi.advanceTimersByTime(1_000);
      withdraw = publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? '', oneOf('a', 'b')), 12).withdraw;
    });
    expect(shown(result.current, 'pods')).toBe(12);

    act(() => {
      withdraw();
    });
    expect(shown(result.current, 'pods')).toBe(12);

    // The parts were read again when the list went, as they came back on screen with no number from the list, and then they are the newer answer.
    expect(types(fake.pending(isCount))).toEqual([PODS?.type, PODS?.type]);
    drainWith(holding({ a: 4, b: 5 }));
    expect(shown(result.current, 'pods')).toBe(9);
  });

  it('keeps no number of a list above the cap when it closes: nothing reads that choice, and the number would never be read again', () => {
    const above = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => `ns-${String(index)}`);
    const { withdraw } = publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? '', oneOf(...above)), 5);
    const { result } = mount({ open: ['workloads'], scope: oneOf(...above) });
    expect(shown(result.current, 'pods')).toBe(5);

    act(() => {
      withdraw();
    });

    expect(shown(result.current, 'pods')).toBeNull();
  });

  describe('a number that is drawn is not blanked by what is not a change of it', () => {
    it('keeps every count while the catalog of a new generation is on its way, and reads the kinds on screen again when it arrives: the connection was replaced', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const { result } = mount({ open: ['workloads'] });
      fake.drain();
      const reads = fake.counts().length;
      expect(shown(result.current, 'pods')).toBe(9);

      act(() => {
        fake.set({ types: undefined });
      });
      expect(shown(result.current, 'pods')).toBe(9);
      expect(shown(result.current, 'nodes')).toBe(1);
      expect(fake.pending()).toEqual([]);

      act(() => {
        fake.serve(KINDS);
      });
      expect(shown(result.current, 'pods')).toBe(9);
      expect(types(fake.pending(isCount))).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS).slice(0, 2)]);
      fake.drain();
      expect(fake.counts()).toHaveLength(reads + 9);
      expect(shown(result.current, 'pods')).toBe(9);
    });

    it('keeps every count while the connection is being checked, and reads the kinds on screen again when it is connected again', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const { result } = mount({ open: ['workloads'] });
      fake.drain();
      const reads = fake.counts().length;

      act(() => {
        fake.set({ phase: 'checking' });
      });
      expect(shown(result.current, 'pods')).toBe(9);
      expect(fake.pending()).toEqual([]);

      act(() => {
        fake.set({ phase: 'connected' });
      });
      expect(shown(result.current, 'pods')).toBe(9);
      expect(fake.pending(isCount)).toHaveLength(4);
      fake.drain();
      expect(fake.counts()).toHaveLength(reads + 9);
      expect(shown(result.current, 'pods')).toBe(9);
    });

    it('forgets the counts of a connection that is lost, and of that connection only', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const { result, rerender } = mount({ open: ['workloads'], connection: 'kind-a' });
      fake.drain();
      rerender(input({ open: ['workloads'], connection: 'kind-b' }));
      fake.drain();
      expect(shown(result.current, 'pods')).toBe(9);

      act(() => {
        fake.set({ phase: 'disconnected' });
      });
      expect(shown(result.current, 'pods')).toBeNull();
      act(() => {
        fake.set({ phase: 'connected' });
      });
      fake.drain();
      expect(shown(result.current, 'pods')).toBe(9);

      rerender(input({ open: ['workloads'], connection: 'kind-a' }));
      // The answers of the other connection were kept, and are drawn at once; its kinds are read again, as they come back on screen.
      expect(shown(result.current, 'pods')).toBe(9);
      expect(fake.pending(isCount).map((read) => read.connection)).toEqual(['kind-a', 'kind-a', 'kind-a', 'kind-a']);
    });

    it('draws what it had when the sidebar is mounted again, while the kinds on screen are read again', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const first = mount({ open: ['workloads'] });
      fake.drain();
      const reads = fake.counts().length;
      first.unmount();

      const { result } = mount({ open: ['workloads'] });

      expect(shown(result.current, 'pods')).toBe(9);
      expect(fake.pending(isCount)).toHaveLength(4);
      fake.drain();
      expect(fake.counts()).toHaveLength(reads + 9);
      expect(shown(result.current, 'pods')).toBe(9);
    });

    it('draws nothing, from its first render, for an answer older than MAX_ANSWER_AGE_MS when the sidebar is mounted again: the old number is not drawn and then blanked', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const first = mount({ open: ['workloads'] });
      fake.drain();
      first.unmount();
      vi.advanceTimersByTime(MAX_ANSWER_AGE_MS);

      const drawn: Array<ReturnType<typeof shown>> = [];
      renderHook(() => {
        const counts = useSidebarCounts(input({ open: ['workloads'] }));
        drawn.push(shown(counts, 'pods'));
        return counts;
      });

      expect(drawn.length).toBeGreaterThan(0);
      expect(drawn).not.toContain(9);
    });

    it('keeps the number a list said while no sidebar was mounted, and draws it when one is mounted again, while the kinds on screen are read again', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const first = mount({ open: ['workloads'] });
      fake.drain();
      first.unmount();
      publishOpenCount(pods, 12).withdraw();

      const { result } = mount({ open: ['workloads'] });

      expect(shown(result.current, 'pods')).toBe(12);
      expect(types(fake.pending(isCount))).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS).slice(0, 2)]);
    });

    it('does not draw an answer that is older than MAX_ANSWER_AGE_MS when the sidebar is mounted again, and reads it', () => {
      fake.script(PODS?.type ?? '', exact(9));
      const first = mount({ open: ['workloads'] });
      fake.drain();
      first.unmount();
      vi.advanceTimersByTime(MAX_ANSWER_AGE_MS);

      const { result } = mount({ open: ['workloads'] });

      expect(shown(result.current, 'pods')).toBeNull();
      expect(types(fake.pending(isCount))).toContain(NODES?.type);
    });
  });

  it('does not read a kind whose list is open even when its group is collapsed, and stops reading it when its list opens', () => {
    const { rerender } = mount({ open: [] });
    fake.drain();
    rerender(input({ open: ['workloads'] }));
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));

    act(() => {
      publishOpenCount(pods, 3);
    });

    // The read of Pods that was in flight is cancelled with its slot.
    expect(types(fake.cancelled())).toEqual([PODS?.type]);
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(1, 5));
  });

  it('is not another connection\'s list, nor another plugin id\'s: only the list of this sidebar\'s kind, in this sidebar\'s connection', () => {
    publishOpenCount(openKey('kubernetes', 'kind-b', PODS?.type ?? ''), 12);
    publishOpenCount(openKey('kubernetes-qa', 'kind-a', PODS?.type ?? ''), 13);
    const { result } = mount({ open: ['workloads'] });

    fake.drain();

    expect(types(fake.counts())).toContain(PODS?.type);
    expect(shown(result.current, 'pods')).toBe(1);
  });

  it('is the list\'s only for the scope the list reads: a list of every namespace does not answer for a choice of one, which asks for its own count', () => {
    publishOpenCount(pods, 12);
    const { result } = mount({ open: ['workloads'], scope: oneOf('dev') });

    fake.drain();

    expect(types(fake.counts())).toContain(PODS?.type);
    expect(shown(result.current, 'pods')).toBe(1);
  });

  describe('the scope the list reads is the scope of the count it says', () => {
    const podsIn = (...namespaces: readonly string[]) => openKey('kubernetes', 'kind-a', PODS?.type ?? '', oneOf(...namespaces));
    const names = (count: number) => Array.from({ length: count }, (_, index) => `ns-${String(index).padStart(2, '0')}`);

    it('answers the sidebar of the same choice, whatever it is, and none of that kind is read', () => {
      publishOpenCount(podsIn('a', 'b'), 12);
      const { result } = mount({ open: ['workloads'], scope: oneOf('b', 'a') });

      fake.drain();

      expect(types(fake.counts())).not.toContain(PODS?.type);
      expect(shown(result.current, 'pods')).toBe(12);
    });

    it('answers the sidebar of one namespace, which is the scoped count it always was', () => {
      publishOpenCount(podsIn('dev'), 7);
      const { result } = mount({ open: ['workloads'], scope: oneOf('dev') });

      fake.drain();

      expect(types(fake.counts())).not.toContain(PODS?.type);
      expect(shown(result.current, 'pods')).toBe(7);
    });

    it.each<[string, NamespaceScope, number]>([
      ['every namespace', ALL_NAMESPACES, 1],
      ['another namespace', oneOf('b'), 1],
      ['the namespace and another', oneOf('a', 'b'), 2],
    ])('does not answer the sidebar of %s: a list of the namespace "a" says the count of "a" and of no other scope, which is read, one count for each namespace', (_name, scope, sum) => {
      publishOpenCount(podsIn('a'), 12);
      const { result } = mount({ open: ['workloads'], scope });

      fake.drain();

      expect(types(fake.counts())).toContain(PODS?.type);
      expect(shown(result.current, 'pods')).toBe(sum);
    });

    it('keeps an independent count for an overlapping scope through live list count updates', () => {
      const publication = publishOpenCount(podsIn('dev', 'prod'), 12);
      fake.script(PODS?.type ?? '', exact(7));
      const { result } = mount({ open: ['workloads'], scope: oneOf('dev') });
      fake.drain();

      for (let count = 13; count <= 28; count += 1) {
        act(() => publication.update(count));
        expect(shown(result.current, 'pods')).toBe(7);
      }

      expect(fake.pending(isCount)).toEqual([]);
      expect(fake.counts().filter((read) => read.type === PODS?.type).map((read) => read.namespaces)).toEqual([['dev']]);
    });

    it('stops answering the moment the scope moves away from what the list reads: the number it said is not the new scope\'s', () => {
      publishOpenCount(podsIn('a'), 12);
      const { result, rerender } = mount({ open: ['workloads'], scope: oneOf('a') });
      expect(shown(result.current, 'pods')).toBe(12);

      rerender(input({ open: ['workloads'], scope: oneOf('b') }));

      expect(shown(result.current, 'pods')).toBeNull();
      expect(types(fake.pending(isCount))).toContain(PODS?.type);
      fake.drain();
      expect(shown(result.current, 'pods')).toBe(1);
    });

    it('answers for a choice above the cap, which the sidebar reads no count of: it says what the open list says, and nothing for the kinds whose lists are not open', () => {
      const above = names(MAX_NAMESPACE_READS + 1);
      publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? '', oneOf(...above)), 5);
      const { result } = mount({ open: ['workloads'], scope: oneOf(...above) });

      fake.drain();

      expect(shown(result.current, 'pods')).toBe(5);
      expect(shown(result.current, 'deployments')).toBeNull();
      expect(types(fake.counts())).not.toContain(PODS?.type);
    });

    it('falls back to the sum of the parts when the list of the choice goes: one read for each namespace', () => {
      const { withdraw } = publishOpenCount(podsIn('a', 'b'), 12);
      const { result } = mount({ open: ['workloads'], scope: oneOf('a', 'b') });
      fake.drain();
      expect(shown(result.current, 'pods')).toBe(12);

      act(() => {
        withdraw();
      });
      expect(types(fake.pending(isCount))).toEqual([PODS?.type, PODS?.type]);
      fake.drain();

      expect(shown(result.current, 'pods')).toBe(2);
    });
  });

  it('is the list\'s for a kind that lives in no namespace, whatever the scope: a Node counts the same in every namespace', () => {
    publishOpenCount(openKey('kubernetes', 'kind-a', NODES?.type ?? ''), 4);
    const { result } = mount({ open: [], scope: oneOf('dev') });

    fake.drain();

    expect(types(fake.counts())).not.toContain(NODES?.type);
    expect(shown(result.current, 'nodes')).toBe(4);
  });
});

// Nothing polls: a count is read when its kind comes on screen, and again only when something says it changed. What says it, here, is an event that names the kind in the connection (`invalidateCounts`), which a source of change
// events calls, and an entry of the kind in the catalog that changed. A burst of events is one read of the kind, at the end of a window that only an event starts.
describe('what says a kind changed: it is read again, once, and nothing is read for the time that passes', () => {
  const changed = (type: string, connection = 'kind-a', plugin = 'kubernetes') => {
    act(() => {
      invalidateCounts(plugin, connection, type);
    });
  };
  const endOfWindow = () => {
    act(() => {
      vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
    });
  };
  const readsOf = (type: string) => fake.counts().filter((read) => read.type === type);

  it('reads the kind an event names once, at the end of the window, and no other kind, and then nothing more however long it waits', () => {
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;
    fake.script(PODS?.type ?? '', exact(2));

    changed(PODS?.type ?? '');
    expect(fake.pending(isCount)).toEqual([]);
    endOfWindow();

    expect(types(fake.pending(isCount))).toEqual([PODS?.type]);
    expect(shown(result.current, 'pods')).toBe(1);
    fake.drain();
    expect(shown(result.current, 'pods')).toBe(2);
    expect(fake.counts()).toHaveLength(reads + 1);

    act(() => {
      vi.advanceTimersByTime(TEN_MINUTES);
    });
    expect(fake.counts()).toHaveLength(reads + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads the kind once for a burst of a hundred events, whether they come at once or over the window', () => {
    mount({ open: ['workloads'] });
    fake.drain();
    const reads = readsOf(PODS?.type ?? '').length;

    act(() => {
      for (let event = 0; event < 100; event += 1) {
        invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
      }
    });
    expect(fake.pending(isCount)).toEqual([]);
    endOfWindow();
    fake.drain();
    expect(readsOf(PODS?.type ?? '')).toHaveLength(reads + 1);

    for (let event = 0; event < 100; event += 1) {
      act(() => {
        invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
        vi.advanceTimersByTime(10);
      });
    }
    expect(fake.pending(isCount)).toEqual([]);
    endOfWindow();
    fake.drain();

    expect(readsOf(PODS?.type ?? '')).toHaveLength(reads + 2);
    expect(fake.peak).toBe(4);
  });

  it('reads each kind that the events of a burst name once, and none that they do not name', () => {
    mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;

    act(() => {
      for (let event = 0; event < 20; event += 1) {
        invalidateCounts('kubernetes', 'kind-a', PODS?.type ?? '');
        invalidateCounts('kubernetes', 'kind-a', WORKLOADS[1]?.type ?? '');
      }
    });
    endOfWindow();
    fake.drain();

    expect(types(fake.counts().slice(reads))).toEqual([PODS?.type, WORKLOADS[1]?.type]);
  });

  it('reads nothing for the kind of a group that is collapsed: the kind is read when its group is opened, as every kind that comes on screen is', () => {
    const { rerender } = mount({ open: [] });
    fake.drain();

    changed(PODS?.type ?? '');
    endOfWindow();

    expect(fake.pending(isCount)).toEqual([]);
    expect(readsOf(PODS?.type ?? '')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    rerender(input({ open: ['workloads'] }));
    expect(types(fake.pending(isCount))).toEqual(typesOf(WORKLOADS).slice(0, 4));
  });

  it('reads nothing for the kind of another connection, nor of another plugin id: an event names a kind in a connection of a plugin', () => {
    mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;

    changed(PODS?.type ?? '', 'kind-b');
    changed(PODS?.type ?? '', 'kind-a', 'kubernetes-qa');
    endOfWindow();

    expect(fake.counts()).toHaveLength(reads);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads nothing for a kind whose list is open, and keeps the number it draws: the list says how many, live', () => {
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;
    act(() => {
      publishOpenCount(openKey('kubernetes', 'kind-a', PODS?.type ?? ''), 12);
    });
    expect(shown(result.current, 'pods')).toBe(12);

    changed(PODS?.type ?? '');
    endOfWindow();

    expect(fake.counts()).toHaveLength(reads);
    expect(shown(result.current, 'pods')).toBe(12);
  });

  it('reads the kinds that are on screen again when the connection comes back, and none of a group that is collapsed', () => {
    const { result } = mount({ open: ['workloads'] });
    fake.drain();
    const reads = fake.counts().length;

    act(() => {
      fake.set({ phase: 'disconnected' });
    });
    expect(shown(result.current, 'pods')).toBeNull();
    act(() => {
      fake.set({ phase: 'connected' });
    });
    fake.drain();

    expect(types(fake.counts().slice(reads))).toEqual([...typesOf(CLUSTER), ...typesOf(WORKLOADS)]);
    expect(shown(result.current, 'pods')).toBe(1);
  });

  describe('an entry of the catalog that changed', () => {
    const edited = (version: string) => KINDS.map((kind) => (kind.type === PODS?.type ? { ...kind, identity: { group: '', version } } : kind));

    it('reads the kind whose entry changed once, and no kind whose entry did not: a catalog that says the same is not a change', () => {
      mount({ open: ['workloads'] });
      fake.drain();
      const reads = fake.counts().length;

      act(() => {
        fake.serve(KINDS);
      });
      endOfWindow();
      expect(fake.counts()).toHaveLength(reads);

      act(() => {
        fake.serve(edited('v2'));
      });
      expect(fake.pending(isCount)).toEqual([]);
      endOfWindow();
      expect(types(fake.pending(isCount))).toEqual([PODS?.type]);
      fake.drain();

      expect(fake.counts()).toHaveLength(reads + 1);
    });

    it('reads the kind once for a hundred catalogs that change it', () => {
      mount({ open: ['workloads'] });
      fake.drain();
      const reads = fake.counts().length;

      for (let revision = 2; revision < 102; revision += 1) {
        act(() => {
          fake.serve(edited(`v${String(revision)}`));
        });
      }
      endOfWindow();
      fake.drain();

      expect(types(fake.counts().slice(reads))).toEqual([PODS?.type]);
    });

    it('does not read a kind that is new in the catalog because of the catalog: a kind is read when it is on screen', () => {
      fake.serve(CLUSTER);
      mount({ open: [] });
      fake.drain();
      const reads = fake.counts().length;

      act(() => {
        fake.serve([...CLUSTER, ...WORKLOADS]);
      });
      endOfWindow();

      expect(fake.counts()).toHaveLength(reads);
    });
  });
});
