import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLUSTER, KINDS, WORKLOADS } from '../kinds';

import { forgetSidebarCounts } from './countStores';
import { resetOpenCounts } from './openCounts';
import { ALL_NAMESPACES, type NamespaceScope } from './scope';
import { INVALIDATION_WINDOW_MS } from './store';
import { fake, isCount } from './testing';
import { useCountChanges, type CountedView } from './useCountChanges';
import { useSidebarCounts } from './useSidebarCounts';

// A page that holds a live view of a kind open says that the kind changed when the count of the view's complete set is not what it was (`useCountChanges`), and the sidebar, which reads its count of the kind once and never by
// the clock, reads it again. The sidebar here is the real one, on the fake runtime of `./testing.ts`: what is checked is what it reads.
// The factory loads the fakes itself: `vi.mock` is hoisted above the imports of this file, which a static import of the fakes could not be seen from.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return { ...actual, ...fakes };
});

const PODS = WORKLOADS[0];
const NODES = CLUSTER[0];
if (PODS === undefined || NODES === undefined) {
  throw new Error('The registry has no Pods or Nodes.');
}

const complete = (count: number): CountedView => ({ live: true, complete: true, count: { kind: 'exact', value: String(count) } });
const loading = (loaded: number): CountedView => ({ live: true, complete: false, count: { kind: 'unknown', loaded: String(loaded) } });
const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });

type Watch = { readonly connection?: string | undefined; readonly scope?: NamespaceScope | undefined; readonly view: CountedView };
const watch = (initial: Watch, kind: { readonly type: string; readonly namespaced: boolean } = PODS) =>
  renderHook((props: Watch) => {
    useCountChanges('kubernetes', 'connection' in props ? props.connection : 'kind-a', kind, props.scope, props.view);
  }, { initialProps: initial });

/** The sidebar of the plugin on `kind-a`, with every group open and every count read. */
function sidebar(): void {
  renderHook(() => useSidebarCounts({ plugin: 'kubernetes', connection: 'kind-a', open: ['workloads'], scope: ALL_NAMESPACES }));
  fake.drain();
}

const endOfWindow = () => {
  act(() => {
    vi.advanceTimersByTime(INVALIDATION_WINDOW_MS);
  });
};
const pending = () => fake.pending(isCount).map((read) => read.type);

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

describe('a live view of a kind that counts another number: the kind changed, and the sidebar reads it again, once', () => {
  it('reads the kind in the sidebar when the count of the complete set is not what it was, a window after the change, and no other kind', () => {
    sidebar();
    const reads = fake.counts().length;
    const { rerender } = watch({ view: complete(4) });

    rerender({ view: complete(5) });
    expect(pending()).toEqual([]);
    endOfWindow();

    expect(pending()).toEqual([PODS.type]);
    fake.drain();
    expect(fake.counts()).toHaveLength(reads + 1);
  });

  it('reads the kind once for an object that was added and one that was removed: each is a change of the count, and a window gathers them', () => {
    sidebar();
    const reads = fake.counts().length;
    const { rerender } = watch({ view: complete(4) });

    rerender({ view: complete(5) });
    rerender({ view: complete(4) });
    rerender({ view: complete(3) });
    endOfWindow();

    expect(pending()).toEqual([PODS.type]);
    fake.drain();
    expect(fake.counts()).toHaveLength(reads + 1);
  });

  it('reads the kind once for a hundred changes, however they come', () => {
    sidebar();
    const reads = fake.counts().length;
    const { rerender } = watch({ view: complete(4) });

    for (let count = 5; count < 105; count += 1) {
      rerender({ view: complete(count) });
    }
    endOfWindow();
    expect(pending()).toEqual([PODS.type]);
    fake.drain();

    for (let count = 105; count < 205; count += 1) {
      rerender({ view: complete(count) });
      act(() => {
        vi.advanceTimersByTime(10);
      });
    }
    endOfWindow();
    fake.drain();

    expect(fake.counts()).toHaveLength(reads + 2);
    act(() => {
      vi.advanceTimersByTime(600_000);
    });
    expect(fake.counts()).toHaveLength(reads + 2);
  });

  it('says nothing when the set first completes: that number is what the sidebar read itself', () => {
    sidebar();
    const { rerender } = watch({ view: loading(3) });

    rerender({ view: complete(4) });
    endOfWindow();

    expect(pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing for a count that is the same, and for a set that is not complete', () => {
    sidebar();
    const { rerender } = watch({ view: complete(4) });

    rerender({ view: complete(4) });
    rerender({ view: loading(9) });
    endOfWindow();

    expect(pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing for a set that completes again after it was not complete: it was synchronised again, and the sidebar reads what a connection that came back has', () => {
    sidebar();
    const { rerender } = watch({ view: complete(4) });
    rerender({ view: loading(1) });

    rerender({ view: complete(7) });
    endOfWindow();

    expect(pending()).toEqual([]);
  });

  it('says nothing for a view that does not follow the cluster: its set is a snapshot, not the cluster', () => {
    sidebar();
    const { rerender } = watch({ view: { ...complete(4), live: false } });

    rerender({ view: { ...complete(5), live: false } });
    endOfWindow();

    expect(pending()).toEqual([]);
  });

  it('says nothing when the count moves because other namespaces are read: that is another count, not a change', () => {
    sidebar();
    const { rerender } = watch({ view: complete(40), scope: ALL_NAMESPACES });

    rerender({ view: complete(7), scope: oneOf('dev') });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(8), scope: oneOf('dev') });
    endOfWindow();
    expect(pending()).toEqual([PODS.type]);
  });

  it('says nothing when the count moves because another connection is read, and nothing for no connection', () => {
    sidebar();
    const { rerender } = watch({ view: complete(4), connection: 'kind-b' });

    rerender({ view: complete(9), connection: 'kind-a' });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(10), connection: undefined });
    rerender({ view: complete(11), connection: undefined });
    endOfWindow();
    expect(pending()).toEqual([]);
  });

  it('counts a kind that lives in no namespace the same in any choice of them: its count moving with them is a change', () => {
    sidebar();
    const { rerender } = watch({ view: complete(3), scope: ALL_NAMESPACES }, NODES);

    rerender({ view: complete(4), scope: oneOf('dev') });
    endOfWindow();

    expect(pending()).toEqual([NODES.type]);
  });
});
