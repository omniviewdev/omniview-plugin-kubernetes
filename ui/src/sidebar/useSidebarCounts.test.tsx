import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLUSTER, CONFIG, KIND_TYPES, KINDS, WORKLOADS } from '../kinds';

import { ALL_NAMESPACES, MAX_NAMESPACE_READS, type NamespaceScope } from './scope';
import { dataStates, fake } from './testing';
import { useSidebarCounts } from './useSidebarCounts';

// The sidebar's counts are one `counts` binding, which the host answers from the lists it holds and keeps current. What is tested here is what the sidebar makes of the host's words, and what it holds open.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return { ...actual, ...fakes };
});

const PODS = WORKLOADS[0];
const DEPLOYMENTS = WORKLOADS[1];
const SECRETS = CONFIG[1];
const NODES = CLUSTER[0];

type Input = { readonly connection?: string | undefined; readonly scope?: NamespaceScope };
const mount = (initial: Input = {}) =>
  renderHook(({ scope = ALL_NAMESPACES, ...input }: Input) => useSidebarCounts({ plugin: 'kubernetes', connection: 'connection' in input ? input.connection : 'kind-a', scope }), { initialProps: initial });
const countOf = (counts: ReturnType<typeof useSidebarCounts>, kind: { readonly page: string } | undefined) => counts.get(kind?.page ?? '');
const some = (...names: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces: names });

beforeEach(() => {
  fake.reset(KINDS);
});

afterEach(cleanup);

describe('useSidebarCounts: what it draws', () => {
  it('draws the number of each kind, an estimate as one, and nothing for a kind with no number, each by itself', () => {
    fake.count(PODS?.type ?? '', { count: 1234 });
    fake.count(DEPLOYMENTS?.type ?? '', { count: 89, approximate: true });
    fake.count(SECRETS?.type ?? '', { reason: 'noAccess' });
    fake.count(NODES?.type ?? '', { count: 0 });

    const { result } = mount();

    expect(countOf(result.current, PODS)).toBe(1234);
    expect(countOf(result.current, DEPLOYMENTS)).toEqual({ value: 89, approximate: true });
    expect(countOf(result.current, SECRETS)).toBeNull();
    expect(countOf(result.current, NODES)).toBe(0);
  });

  it('follows the host, in the binding it holds', () => {
    fake.count(PODS?.type ?? '', { count: 4 });
    const { result } = mount();

    act(() => {
      fake.count(PODS?.type ?? '', { count: 5 });
    });

    expect(countOf(result.current, PODS)).toBe(5);
    expect(fake.counts).toHaveLength(1);
    expect(fake.reads).toEqual([]);
    expect(fake.refetch).not.toHaveBeenCalled();
  });

  it('draws nothing until the host answers, and nothing for an answer the host withholds', () => {
    fake.count(PODS?.type ?? '', { count: 4 });
    fake.countsState(dataStates.loading());
    const { result } = mount();
    expect(countOf(result.current, PODS)).toBeUndefined();

    act(() => {
      fake.countsState(dataStates.ready());
    });
    expect(countOf(result.current, PODS)).toBe(4);

    act(() => {
      fake.countsState(dataStates.denied());
    });
    expect(countOf(result.current, PODS)).toBeUndefined();
  });

  it('keeps the numbers while the connection is being checked, and drops them when it is stopped', () => {
    fake.count(PODS?.type ?? '', { count: 4 });
    const { result } = mount();

    act(() => {
      fake.set({ phase: 'checking' });
    });
    expect(countOf(result.current, PODS)).toBe(4);

    act(() => {
      fake.set({ phase: 'disconnected' });
    });
    expect(countOf(result.current, PODS)).toBeUndefined();

    act(() => {
      fake.set({ phase: 'connected' });
    });
    expect(countOf(result.current, PODS)).toBe(4);
  });
});

describe('useSidebarCounts: what it holds open', () => {
  it('holds one binding for every kind, and nothing for no connection', () => {
    mount({ connection: undefined });
    expect(fake.counts).toEqual([]);

    const { unmount } = mount();
    expect(fake.openCounts()).toEqual([{ connection: 'kind-a', namespaces: undefined, types: KIND_TYPES, observers: 1 }]);

    unmount();
    expect(fake.openCounts()).toEqual([]);
  });

  it('counts a choice of namespaces in the same one binding, however many are chosen, and opens another for another choice only', () => {
    const above = Array.from({ length: MAX_NAMESPACE_READS + 1 }, (_, index) => `ns-${String(index)}`);
    fake.count(PODS?.type ?? '', { count: 7 }, ...above);
    const { result, rerender } = mount({ scope: some(...above) });
    expect(fake.openCounts().map(({ namespaces }) => namespaces)).toEqual([above]);
    expect(countOf(result.current, PODS)).toBe(7);

    rerender({ scope: some(...above.toReversed()) });
    expect(fake.counts).toHaveLength(1);

    rerender({ scope: some('a') });
    expect(fake.openCounts().map(({ namespaces }) => namespaces)).toEqual([['a']]);
  });
});
