import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLUSTER, CONFIG, KINDS, WORKLOADS } from '../kinds';

import { forgetSidebarCounts } from './countStores';
import { resetOpenCounts } from './openCounts';
import { ALL_NAMESPACES, type NamespaceScope } from './scope';
import { INVALIDATION_WINDOW_MS } from './store';
import { fake, isCount, type Outcome } from './testing';
import { useCountChanges, type CountedView } from './useCountChanges';
import { useSidebarCounts } from './useSidebarCounts';

// A page that holds a live view of a kind open says that the kind changed when the count of the view's complete set is not the number the sidebar holds for it (`useCountChanges`), and the sidebar, which reads its count of the kind once
// and never by the clock, reads it again. The sidebar here is the real one, on the fake runtime of `./testing.ts`: what is checked is what it reads.
// The factory loads the fakes itself: `vi.mock` is hoisted above the imports of this file, which a static import of the fakes could not be seen from.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./testing');
  return { ...actual, ...fakes };
});

const PODS = WORKLOADS[0];
const NODES = CLUSTER[0];
const NAMESPACES = CLUSTER[1];
const SECRETS = CONFIG[1];
if (PODS === undefined || NODES === undefined || NAMESPACES === undefined || SECRETS === undefined) {
  throw new Error('The registry has no Pods, Nodes, Namespaces or Secrets.');
}

const complete = (count: number): CountedView => ({ live: true, complete: true, count: { kind: 'exact', value: String(count) } });
const loading = (loaded: number): CountedView => ({ live: true, complete: false, count: { kind: 'unknown', loaded: String(loaded) } });
const oneOf = (...namespaces: readonly string[]): NamespaceScope => ({ kind: 'oneOf', namespaces });
const exact = (count: number): Outcome => ({ count: { kind: 'exact', value: String(count) } });

type Watch = { readonly connection?: string | undefined; readonly scope?: NamespaceScope | undefined; readonly view: CountedView };
const watch = (initial: Watch, kind: { readonly type: string; readonly namespaced: boolean } = PODS) =>
  renderHook((props: Watch) => {
    useCountChanges('kubernetes', 'connection' in props ? props.connection : 'kind-a', kind, props.scope, props.view);
  }, { initialProps: initial });

/**
 * The sidebar of the plugin on `kind-a`, with every count read: the number each kind has in the cluster is what `counts` says by type, and 1 for a kind it does not name. It is what the page is compared with. It draws the top level, and the
 * workloads unless `open` says otherwise.
 */
function sidebar(counts: Readonly<Record<string, number>> = {}, { scope = ALL_NAMESPACES, open = ['workloads'] }: { readonly scope?: NamespaceScope; readonly open?: readonly string[] } = {}) {
  for (const [type, count] of Object.entries(counts)) {
    fake.script(type, exact(count));
  }

  const { result } = renderHook(() => useSidebarCounts({ plugin: 'kubernetes', connection: 'kind-a', open, scope }));
  fake.drain();
  return result;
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

describe('a live view of a kind that counts a number the sidebar does not hold: the kind changed, and the sidebar reads it again, once', () => {
  it('reads the kind in the sidebar when the count of the complete set is not the sidebar\'s, a window after the change, and no other kind', () => {
    const counts = sidebar({ [PODS.type]: 4 });
    const reads = fake.counts().length;
    const { rerender } = watch({ view: complete(4) });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(5) });
    expect(pending()).toEqual([]);
    endOfWindow();

    expect(pending()).toEqual([PODS.type]);
    fake.script(PODS.type, exact(5));
    fake.drain();
    expect(fake.counts()).toHaveLength(reads + 1);
    expect(counts.current.get('pods')).toBe(5);
  });

  it('reads the kind once for an object that was added and one that was removed: each is a change of the count, and a window gathers them', () => {
    sidebar({ [PODS.type]: 4 });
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
    sidebar({ [PODS.type]: 4 });
    const reads = fake.counts().length;
    const { rerender } = watch({ view: complete(4) });

    for (let count = 5; count < 105; count += 1) {
      rerender({ view: complete(count) });
    }
    endOfWindow();
    expect(pending()).toEqual([PODS.type]);
    fake.script(PODS.type, exact(104));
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

  it('says nothing when the set first completes with the number the sidebar holds', () => {
    sidebar({ [PODS.type]: 4 });
    const { rerender } = watch({ view: loading(3) });

    rerender({ view: complete(4) });
    endOfWindow();

    expect(pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells the sidebar when the set first completes with a number it does not hold: the kind changed while no page held it open', () => {
    const counts = sidebar({ [PODS.type]: 4 });
    const reads = fake.counts().length;
    const { rerender } = watch({ view: loading(3) });

    rerender({ view: complete(5) });
    expect(pending()).toEqual([]);
    endOfWindow();

    expect(pending()).toEqual([PODS.type]);
    fake.script(PODS.type, exact(5));
    fake.drain();
    expect(fake.counts()).toHaveLength(reads + 1);
    expect(counts.current.get('pods')).toBe(5);
  });

  it('tells the sidebar of a kind of the top level that changed before the page opened: Namespaces drew 6, and the page that opens counts 7', () => {
    // No group is open, so nothing says Namespaces changed: it is on screen the whole time and no group brings it back.
    const counts = sidebar({ [NAMESPACES.type]: 6 }, { open: [] });
    const reads = fake.counts().length;
    expect(counts.current.get(NAMESPACES.page)).toBe(6);

    // A namespace is created. The overview opens afterwards, and its live view completes with what the cluster has.
    watch({ view: complete(7) }, NAMESPACES);
    endOfWindow();

    expect(pending()).toEqual([NAMESPACES.type]);
    fake.script(NAMESPACES.type, exact(7));
    fake.drain();
    expect(fake.counts()).toHaveLength(reads + 1);
    expect(counts.current.get(NAMESPACES.page)).toBe(7);
  });

  it('says nothing for a count that is the same, and for a set that is not complete', () => {
    sidebar({ [PODS.type]: 4 });
    const { rerender } = watch({ view: complete(4) });

    rerender({ view: complete(4) });
    rerender({ view: loading(9) });
    endOfWindow();

    expect(pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing for a set that completes again with the number the sidebar holds, and tells the sidebar when it completes with another: a connection that came back is read by the sidebar itself', () => {
    sidebar({ [PODS.type]: 4 });
    const { rerender } = watch({ view: complete(4) });
    rerender({ view: loading(1) });

    rerender({ view: complete(4) });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: loading(1) });
    rerender({ view: complete(7) });
    endOfWindow();
    expect(pending()).toEqual([PODS.type]);
  });

  it('says nothing for a view that does not follow the cluster: its set is a snapshot, not the cluster', () => {
    sidebar({ [PODS.type]: 4 });
    const { rerender } = watch({ view: { ...complete(4), live: false } });

    rerender({ view: { ...complete(5), live: false } });
    endOfWindow();

    expect(pending()).toEqual([]);
  });

  it('says nothing for a kind the sidebar holds no number for: it reads one when the kind comes on screen', () => {
    // The sidebar draws the top level and the workloads; Secrets is in a group that was never opened.
    sidebar();

    watch({ view: complete(9) }, SECRETS);
    endOfWindow();

    expect(pending()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing when the count is of other namespaces than the sidebar counted: that is another count, not a change', () => {
    sidebar({ [PODS.type]: 40 });
    const { rerender } = watch({ view: complete(40), scope: ALL_NAMESPACES });

    rerender({ view: complete(7), scope: oneOf('dev') });
    endOfWindow();

    expect(pending()).toEqual([]);
  });

  it('tells the sidebar when the count of the namespaces it counts moves', () => {
    sidebar({ [PODS.type]: 7 }, { scope: oneOf('dev') });
    const { rerender } = watch({ view: complete(7), scope: oneOf('dev') });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(8), scope: oneOf('dev') });
    endOfWindow();
    expect(pending()).toEqual([PODS.type]);
  });

  it('says nothing when the count is of another connection, and nothing for no connection', () => {
    sidebar({ [PODS.type]: 4 });
    const { rerender } = watch({ view: complete(9), connection: 'kind-b' });
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(10), connection: undefined });
    rerender({ view: complete(11), connection: undefined });
    endOfWindow();
    expect(pending()).toEqual([]);
  });

  it('counts a kind that lives in no namespace the same in any choice of them: its count moving with them is a change', () => {
    sidebar({ [NODES.type]: 3 });
    const { rerender } = watch({ view: complete(3), scope: ALL_NAMESPACES }, NODES);
    endOfWindow();
    expect(pending()).toEqual([]);

    rerender({ view: complete(4), scope: oneOf('dev') });
    endOfWindow();

    expect(pending()).toEqual([NODES.type]);
  });
});
