import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLUSTER, CONFIG, KINDS, SIDEBAR_GROUPS, WORKLOADS } from '../kinds';

import { forgetSidebarCounts, lastCount } from './countMemory';
import { resetOpenCounts } from './openCounts';
import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from './scope';
import { dataStates, fake } from './testing';
import { MAX_COUNT_BINDINGS, useSidebarCounts } from './useSidebarCounts';

// The sidebar's counts come from the graph the host keeps: one `find` binding in count mode for the kinds on screen in one namespace (or in every namespace), which the host answers and follows. What these tests pin is what the plugin does with
// the host's words: a number only for a count the host says is exact, nothing for anything else, no read of its own, no timer, and a handful of bindings however many kinds are on screen.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return { ...actual, ...fakes };
});

const PODS = WORKLOADS[0];
const DEPLOYMENTS = WORKLOADS[1];
const SECRETS = CONFIG[1];
const NODES = CLUSTER[0];
const GROUPS = SIDEBAR_GROUPS.map((group) => group.id);

type Input = { readonly connection?: string | undefined; readonly open?: readonly string[]; readonly scope?: NamespaceScope };
const mount = (initial: Input = {}) => renderHook(({ connection, open = [], scope = ALL_NAMESPACES }: Input) => useSidebarCounts({ plugin: 'kubernetes', connection: 'connection' in initial ? connection : 'kind-a', open, scope }), { initialProps: initial });
const countOf = (counts: ReturnType<typeof useSidebarCounts>, kind: { readonly page: string } | undefined) => counts.get(kind?.page ?? '');
const some = (...names: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces: names });

beforeEach(() => {
  fake.reset(KINDS);
});

afterEach(() => {
  cleanup();
  forgetSidebarCounts();
  resetOpenCounts();
});

describe('useSidebarCounts: what the host says of a count', () => {
  it('draws a number for a count the host says is exact, and a zero for a kind with no object', () => {
    fake.count(PODS?.type ?? '', { n: 1234 });
    fake.count(DEPLOYMENTS?.type ?? '', { n: 0 });

    const { result } = mount({ open: ['workloads'] });

    expect(countOf(result.current, PODS)).toBe(1234);
    expect(countOf(result.current, DEPLOYMENTS)).toBe(0);
  });

  it('draws no number for a count that a bound stopped: the sidebar has no "N+", and a lower bound is not the count', () => {
    fake.count(PODS?.type ?? '', { n: 50_000, atLeast: true });

    const { result } = mount({ open: ['workloads'] });

    expect(countOf(result.current, PODS)).toBeNull();
  });

  it('draws no number for a type the host has no count for, and no zero stands for it', () => {
    fake.count(PODS?.type ?? '', { reason: 'neverRecorded' });
    fake.count(DEPLOYMENTS?.type ?? '', { reason: 'pending' });
    fake.count(SECRETS?.type ?? '', { reason: 'notCounted' });

    const { result } = mount({ open: GROUPS });

    expect(countOf(result.current, PODS)).toBeNull();
    expect(countOf(result.current, DEPLOYMENTS)).toBeNull();
    expect(countOf(result.current, SECRETS)).toBeNull();
  });

  it('draws nothing for a kind the person may not list, and says so for that one only', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    fake.count(SECRETS?.type ?? '', { reason: 'refused' });

    const { result } = mount({ open: GROUPS });

    expect(countOf(result.current, PODS)).toBe(4);
    expect(countOf(result.current, SECRETS)).toBeNull();
  });

  it('draws nothing while the first answer is on its way, and the number when it comes', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    fake.graphState(dataStates.loading());

    const { result } = mount({ open: ['workloads'] });
    expect(countOf(result.current, PODS)).toBeNull();

    act(() => {
      fake.graphState(dataStates.ready());
    });
    expect(countOf(result.current, PODS)).toBe(4);
  });

  it('draws nothing when the whole read is refused, failed or unavailable: what the host cannot confirm is not a count', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    const { result } = mount({ open: ['workloads'] });
    expect(countOf(result.current, PODS)).toBe(4);

    for (const state of [dataStates.denied(), dataStates.failed(), dataStates.unavailable()]) {
      act(() => {
        fake.graphState(dataStates.ready());
      });
      expect(countOf(result.current, PODS)).toBe(4);
      act(() => {
        fake.graphState(state);
      });
      expect(countOf(result.current, PODS), state.phase).toBeNull();
    }
  });

  it('follows the host: a count the host tells again is drawn, with no read and no timer of the plugin\'s', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    const { result } = mount({ open: ['workloads'] });
    const opened = fake.graphs.length;

    act(() => {
      fake.count(PODS?.type ?? '', { n: 5 });
    });

    expect(countOf(result.current, PODS)).toBe(5);
    expect(fake.graphs).toHaveLength(opened);
    expect(fake.reads).toEqual([]);
  });
});

describe('useSidebarCounts: a window that does not follow', () => {
  it('draws what was read, and reads it again only when a group is opened', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    fake.graphState(dataStates.ready({ live: false }));
    const { result, rerender } = mount({ open: ['workloads'] });
    expect(countOf(result.current, PODS)).toBe(4);
    expect(fake.refetch).not.toHaveBeenCalled();

    rerender({ open: ['workloads', 'config'] });
    expect(fake.refetch).toHaveBeenCalledTimes(1);

    // A group that goes is no one looking at more: nothing is read.
    rerender({ open: ['workloads'] });
    expect(fake.refetch).toHaveBeenCalledTimes(1);
  });

  it('claims no live count even when the host says the binding is live: the host\'s watch of a count does not name the types it counts, so it reads again when a group is opened', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    fake.graphState(dataStates.ready({ live: true }));
    const { rerender } = mount({ open: ['workloads'] });
    expect(fake.refetch).not.toHaveBeenCalled();

    rerender({ open: ['workloads', 'config'] });

    expect(fake.refetch).toHaveBeenCalled();
  });
});

describe('useSidebarCounts: the connection', () => {
  it('opens nothing for no connection, and nothing before the connection is connected', () => {
    mount({ connection: undefined, open: GROUPS });
    expect(fake.graphs).toEqual([]);

    fake.set({ phase: 'connecting' });
    mount({ open: GROUPS });
    expect(fake.graphs).toEqual([]);
  });

  it('keeps the numbers while the connection is being checked, and forgets them when it is stopped', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    const { result } = mount({ open: ['workloads'] });
    expect(countOf(result.current, PODS)).toBe(4);

    act(() => {
      fake.set({ phase: 'checking' });
    });
    expect(countOf(result.current, PODS)).toBe(4);

    act(() => {
      fake.set({ phase: 'disconnected' });
    });
    expect(countOf(result.current, PODS)).toBeUndefined();
    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, ALL_NAMESPACES)).toBeUndefined();

    act(() => {
      fake.set({ phase: 'connected' });
    });
    expect(countOf(result.current, PODS)).toBe(4);
  });

  it('draws the numbers it had at once when it is mounted again, while the host answers', () => {
    fake.count(PODS?.type ?? '', { n: 4 });
    mount({ open: ['workloads'] }).unmount();

    fake.graphState(dataStates.loading());
    const { result } = mount({ open: ['workloads'] });

    expect(countOf(result.current, PODS)).toBe(4);
  });

  it('says to a prefetch what it last knew of a kind: an exact number, and a lower bound for what was only bounded', () => {
    fake.count(PODS?.type ?? '', { n: 3000 });
    fake.count(NODES?.type ?? '', { n: 9, atLeast: true });
    mount({ open: ['workloads'] });

    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, ALL_NAMESPACES)).toBe(3000);
    expect(lastCount('kubernetes', 'kind-a', { type: NODES?.type ?? '', namespaced: false }, ALL_NAMESPACES)).toBe(9);
  });

  it('keeps the lower bound of one namespace when another is unknown: the prefetch guard holds for a choice of several', () => {
    fake.count(PODS?.type ?? '', { n: 50_000, atLeast: true }, 'a');
    fake.count(PODS?.type ?? '', { reason: 'pending' }, 'b');
    const { result } = mount({ open: ['workloads'], scope: some('a', 'b') });

    expect(countOf(result.current, PODS)).toBeNull();
    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, some('a', 'b'))).toBe(50_000);
  });

  it('sums what is known of several namespaces as a lower bound: an exact part and a bounded part', () => {
    fake.count(PODS?.type ?? '', { n: 1500 }, 'a');
    fake.count(PODS?.type ?? '', { n: 900, atLeast: true }, 'b');
    mount({ open: ['workloads'], scope: some('a', 'b') });

    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, some('a', 'b'))).toBe(2400);
  });

  it('keeps the size of a collection the host only bounded, so that a hover does not read it, and draws no number for it', () => {
    fake.count(PODS?.type ?? '', { n: 50_000, atLeast: true });
    const { result } = mount({ open: ['workloads'] });

    expect(countOf(result.current, PODS)).toBeNull();
    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, ALL_NAMESPACES)).toBe(50_000);

    act(() => {
      fake.count(PODS?.type ?? '', { n: 120 });
    });
    expect(lastCount('kubernetes', 'kind-a', { type: PODS?.type ?? '', namespaced: true }, ALL_NAMESPACES)).toBe(120);
  });
});

describe('useSidebarCounts: what it holds open', () => {
  it('holds ONE binding for a sidebar of every namespace, however many groups are open, and counts the kinds on screen only', () => {
    const { rerender } = mount();
    expect(fake.openGraphs().map((graph) => graph.types.length)).toEqual([CLUSTER.length]);

    rerender({ open: GROUPS });

    expect(fake.openGraphs()).toHaveLength(1);
    expect(fake.openGraphs()[0]?.types).toHaveLength(KINDS.length);
    expect(fake.graphPeak).toBe(1);
  });

  it('holds one binding for the kinds that live in no namespace and one for each namespace chosen: at most nine', () => {
    const names = Array.from({ length: MAX_NAMESPACE_READS }, (_, index) => `ns-${String(index)}`);

    mount({ open: GROUPS, scope: some(...names) });

    expect(fake.openGraphs().map((graph) => graph.namespace)).toEqual([undefined, ...names]);
    expect(fake.graphPeak).toBe(MAX_COUNT_BINDINGS);
    expect(MAX_COUNT_BINDINGS).toBe(9);
  });

  it('counts every kind of a request in one binding: no request names more types than the host takes', () => {
    mount({ open: GROUPS });

    expect(Math.max(...fake.graphs.map((graph) => graph.types.length))).toBeLessThanOrEqual(64);
  });

  it('reads no kind of the catalog that the connection does not serve', () => {
    fake.serve(KINDS.filter((kind) => kind.type !== PODS?.type));

    mount({ open: ['workloads'] });

    expect(fake.openGraphs().flatMap((graph) => graph.types)).not.toContain(PODS?.type);
  });

  it('asks again of the host for a new choice of namespaces and for no other change: a new object that says the same choice opens nothing', () => {
    const { rerender } = mount({ open: ['workloads'], scope: some('a', 'b') });
    const opened = fake.graphs.length;

    rerender({ open: ['workloads'], scope: some('b', 'a') });
    expect(fake.graphs).toHaveLength(opened);

    rerender({ open: ['workloads'], scope: some('c') });
    expect(fake.graphs.length).toBeGreaterThan(opened);
  });

  it('releases what a sidebar that goes held', () => {
    const { unmount } = mount({ open: GROUPS });

    unmount();

    expect(fake.openGraphs()).toEqual([]);
  });
});
