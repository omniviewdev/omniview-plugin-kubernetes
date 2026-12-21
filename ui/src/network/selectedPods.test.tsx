import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { selectedPodsOf, SHOWN_PODS, useSelectedPods, type SelectedPods } from './selectedPods';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// The Pods an object selects, as the host's graph says them: what is asked (one step down `selects`, the Pods' phase and Ready condition, the first hop counted by it), and what the page makes of each state the host can be in. The host is the test's.
// "Ready" is the Pod's Ready CONDITION (`podReady`), never "every container is ready", and a Pod that reports none is unknown, never not ready.

type Answer = runtime.GraphAnswers['neighbourhood'];
type PodSpec = { readonly name: string; readonly phase?: string; readonly podReady?: boolean; readonly depth?: number };

const reference = (type: string, id: string) => ({ address: { provider: 'kubernetes', authority: 'local:a', type, scope: [{ dimension: 'namespace', value: 'shop' }], id } });
const node = (type: string, id: string, depth: number, attributes?: Record<string, unknown>) => ({
  resource: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: reference(type, id), addressKey: `${type}/${id}` },
  depth,
  state: 'live',
  unresolved: false,
  ...(attributes === undefined ? {} : { attributes }),
});
const count = (n: number, atLeast = false) => ({ n, atLeast });
const answer = (pods: readonly PodSpec[], over: Partial<Answer> = {}): Answer => ({
  nodes: [node('k8s:/services', 'web', 0), ...pods.map((pod) => node('k8s:/pods', pod.name, pod.depth ?? 1, { ...(pod.phase === undefined ? {} : { phase: pod.phase }), ...(pod.podReady === undefined ? {} : { podReady: pod.podReady }) }))],
  edges: [],
  coverage: { partial: false, unobserved: [], unobservedTotal: 0, historyStart: '', beforeHistoryStart: false },
  truncation: { truncated: false, causes: [] },
  ...over,
}) as unknown as Answer;
const live = { phase: 'ready', freshness: 'live', coverage: 'complete', source: { owner: 'graph', key: 'k' } } as runtime.DataState;
const ok = (value: SelectedPods) => {
  expect(value.state).toBe('ok');
  return value as Extract<SelectedPods, { state: 'ok' }>;
};

describe('what the host says of the Pods around an object', () => {
  it('are the Pods one step down, in name order, with their phase and Ready condition, and the Pod it asks about is none of them', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'web-b', phase: 'Running', podReady: false }, { name: 'web-a', phase: 'Running', podReady: true }, { name: 'up', depth: -1 }]), live));

    expect(pods.items).toEqual([{ name: 'web-a', phase: 'Running', ready: true }, { name: 'web-b', phase: 'Running', ready: false }]);
    expect(pods.total).toBe(2);
    expect(pods.ready).toBe(1);
    expect(pods.incomplete).toBe(false);
    expect(pods.cut).toBe(false);
  });

  it('say that the host cut the walk, whether or not it gave a total', () => {
    const cut = ok(selectedPodsOf(answer([{ name: 'a' }], { truncation: { truncated: true, causes: ['nodes'] } }), live));
    expect(cut.cut).toBe(true);
  });

  it('are not ready for a Pod whose Ready condition is false, and a Pod with no condition is unknown, never false', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'a', podReady: false }, { name: 'b' }]), live));

    expect(pods.items.map((pod) => pod.ready)).toEqual([false, undefined]);
    expect(pods.ready).toBeUndefined();
  });

  it('say how many are ready only when every Pod\'s readiness is known', () => {
    expect(ok(selectedPodsOf(answer([{ name: 'a', podReady: true }, { name: 'b', podReady: false }]), live)).ready).toBe(1);
    expect(ok(selectedPodsOf(answer([{ name: 'a', podReady: true }, { name: 'b' }]), live)).ready).toBeUndefined();
  });

  it('take the host\'s count of the first hop when it has one, and the count by the Ready condition with it', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }], { counts: { total: count(300), byRelationship: [], byAttribute: [{ value: true, count: count(200) }, { value: false, count: count(100) }] } }), live));

    expect(pods).toMatchObject({ total: 300, ready: 200, truncated: false, read: 1 });
    expect(pods.items).toHaveLength(1);
  });

  it('say no count of ready when the host counted some Pods under "no condition", or its count is a lower bound', () => {
    const unknown = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }], { counts: { total: count(300), byRelationship: [], byAttribute: [{ value: true, count: count(200) }, { value: false, count: count(90) }, { count: count(10) }] } }), live));
    expect(unknown).toMatchObject({ total: 300, ready: undefined });

    const bound = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }], { counts: { total: count(250, true), byRelationship: [], byAttribute: [{ value: true, count: count(100, true) }] } }), live));
    expect(bound).toMatchObject({ total: 250, ready: undefined, truncated: true, incomplete: true });
  });

  it('count the nodes themselves when the host holds no count, as a lower bound when its walk was cut', () => {
    const whole = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }, { name: 'b', podReady: false }]), live));
    expect(whole).toMatchObject({ total: 2, ready: 1, truncated: false, incomplete: false });

    const cut = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }], { truncation: { truncated: true, causes: ['nodes'] } }), live));
    expect(cut).toMatchObject({ total: 1, ready: undefined, truncated: true, incomplete: true });
  });

  it('are incomplete when the host says its coverage is partial, and say no ready count for it', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'a', podReady: true }]), { ...live, coverage: 'partial' }));

    expect(pods).toMatchObject({ incomplete: true, ready: undefined });
  });

  it('list the first of a long answer and count all of it', () => {
    const many = Array.from({ length: SHOWN_PODS + 5 }, (_, index) => ({ name: `p-${String(index).padStart(3, '0')}` }));
    const pods = ok(selectedPodsOf(answer(many), live));

    expect(pods.items).toHaveLength(SHOWN_PODS);
    expect(pods.total).toBe(SHOWN_PODS + 5);
    expect(pods.read).toBe(SHOWN_PODS + 5);
  });

});

describe('the Pods an object selects, read through the graph', () => {
  const binding = vi.mocked(runtime.useBinding);
  const refresh = vi.fn(async () => undefined);
  const service = (revision = '1'): runtime.HostRecord => {
    const record = hostRecord({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop', uid: 'u1', resourceVersion: revision }, spec: { selector: { app: 'web' } } }, 'row:web', 'k8s:/services');
    return { ...record, record: { ...record.record, sourceRevision: revision } };
  };
  // The delivery the data came from, as the vendored runtime says it: it goes up when the host delivers an answer, equal or not after a non-ready state, and never for a status alone.
  let generation = 1;
  const delivered = () => {
    generation += 1;
  };
  const held = (data: Answer | undefined, state: Partial<runtime.DataState>) => binding.mockReturnValue({ data, state: { ...live, ...state }, generation, refresh } as never);

  beforeEach(() => {
    generation = 1;
    binding.mockReset();
    refresh.mockReset();
    refresh.mockResolvedValue(undefined);
    held(undefined, { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
  });
  afterEach(cleanup);

  it('asks one step down `selects`, with the Pods\' phase and Ready condition, the first hop counted by it, and nothing else', () => {
    const record = service();
    renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'graph',
      read: 'neighbourhood',
      request: expect.objectContaining({ target: { pluginID: 'kubernetes', route: record.route, reference: record.record.reference }, up: 0, down: 1, relationships: ['selects'], attributes: ['phase', 'podReady'], counts: true, countBy: 'podReady' }),
    }));
  });

  it('asks nothing before the page holds the object, and nothing for an object that selects nothing: that is not every Pod', () => {
    renderHook(() => useSelectedPods('kubernetes', undefined, true));
    expect(binding).toHaveBeenLastCalledWith(undefined);

    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, false));
    expect(binding).toHaveBeenLastCalledWith(undefined);
    expect(result.current.read).toEqual({ kind: 'ready', value: undefined });
  });

  it('is loading until the host answers', () => {
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(result.current.read).toEqual({ kind: 'loading' });
  });

  it('keeps the answer it holds while the host reads again', () => {
    held(answer([{ name: 'a', podReady: true }]), { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { state: 'ok', total: 1 } });
  });

  it('keeps the last answer, said to be one the host could not read again, when a refresh fails', () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, refreshFailed: false } });

    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, refreshFailed: true } });
  });

  it('drops the rows at once when the host denies after an answer, and a later transient failure does not bring them back', () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1 } });

    held(undefined, { phase: 'denied', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'ready', value: { state: 'forbidden' } });

    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed' });
  });

  it.each(['not-found', 'replaced'] as const)('drops the rows at once when the host says %s after an answer: they are not kept as a last answer', (phase) => {
    held(answer([{ name: 'a', podReady: true }]), {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));

    held(undefined, { phase, freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed' });

    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed' });
  });

  it.each(['denied', 'not-found', 'replaced'] as const)('ignores the data the binding still carries after %s, through loading and a later failure, until a fresh answer is ready', (phase) => {
    const old = answer([{ name: 'a', podReady: true }]);
    held(old, {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1 } });

    held(old, { phase, freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(JSON.stringify(result.current.read)).not.toContain('"items":[{');

    held(old, { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'loading' });

    held(old, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed' });

    // `ready` with no delivery since the withdrawal (the generation has not moved) is no fresh answer: nothing is drawn, and nothing is asked of the host by this.
    held(old, {});
    rerender();
    expect(result.current.read).toEqual({ kind: 'loading' });
    expect(refresh).not.toHaveBeenCalled();

    // A delivery since the withdrawal is fresh, equal to the old data or not.
    delivered();
    held(old, {});
    rerender();
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1 } });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows nothing of a same-generation `replaced` → `ready` status that brought no delivery, however often it renders, and shows the new delivery', () => {
    const old = answer([{ name: 'a', podReady: true }]);
    held(old, {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));

    held(old, { phase: 'replaced', freshness: 'stale', coverage: 'unknown' });
    rerender();
    held(old, {});
    rerender();
    rerender();
    rerender();

    expect(result.current.read).toEqual({ kind: 'loading' });
    expect(refresh).not.toHaveBeenCalled();

    delivered();
    held(answer([{ name: 'b', podReady: false }]), {});
    rerender();
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, items: [{ name: 'b' }] } });
  });

  it('draws an equal answer that is a new delivery after a withdrawal: the data is the same object, the generation moved', () => {
    const old = answer([{ name: 'a', podReady: true }]);
    held(old, {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));

    held(old, { phase: 'replaced', freshness: 'stale', coverage: 'unknown' });
    rerender();
    delivered();
    held(old, {});
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1 } });
  });

  it('does not bring the old rows back when the binding went away and the same object comes back with a failed read', () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    let record: runtime.HostRecord | undefined = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1 } });

    // The page no longer holds the object (a disconnect, or an authorization that lapsed): the binding goes.
    record = undefined;
    held(undefined, { phase: 'idle', freshness: 'stale', coverage: 'unknown' });
    rerender();

    // The same UID comes back, and the host's first word is a failure.
    record = service();
    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toEqual({ kind: 'failed' });
  });

  it('is not told a refresh failed by a late rejection of an earlier refresh that a newer one has outlived', async () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    const first = Promise.withResolvers<undefined>();
    refresh.mockImplementationOnce(() => first.promise);
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    act(() => {
      result.current.retry();
    });
    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    await act(async () => {
      first.reject(new Error('late'));
      await Promise.resolve();
    });

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { refreshFailed: false } });
  });

  it('keeps the last answer for a transient failure, whichever it is: failed or unavailable', () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));

    held(undefined, { phase: 'unavailable', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, refreshFailed: true } });
  });

  it('says the last answer could not be refreshed when the host rejects the refresh, though the binding says nothing new', async () => {
    held(answer([{ name: 'a', podReady: true }]), {});
    refresh.mockRejectedValueOnce(new Error('transport'));
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { refreshFailed: false } });

    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, refreshFailed: true } });

    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { total: 1, refreshFailed: false } });
  });

  it('says what the person may not list as that, and never as none', () => {
    held(undefined, { phase: 'denied', freshness: 'stale', coverage: 'unknown' });
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(result.current.read).toEqual({ kind: 'ready', value: { state: 'forbidden' } });
  });

  it.each(['failed', 'unavailable', 'not-found', 'replaced'] as const)('says failed for a binding that is %s with no answer held, and Retry asks the host again', async (phase) => {
    held(undefined, { phase, freshness: 'stale', coverage: 'unknown' });
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(result.current.read).toEqual({ kind: 'failed' });
    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('says failed for a ready binding with no answer, and not a count of none', () => {
    held(undefined, { phase: 'ready' });
    const record = service();
    const { result } = renderHook(() => useSelectedPods('kubernetes', record, true));

    expect(result.current.read).toEqual({ kind: 'failed' });
  });

  it('is the same read for as long as the host tells nothing new', () => {
    held(answer([{ name: 'a' }]), {});
    const record = service();
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
    const first = result.current.read;

    rerender();

    expect(result.current.read).toBe(first);
  });

  describe('a snapshot, whatever the binding says of following', () => {
    const stale = { freshness: 'stale', coverage: 'complete' } as const;

    it('is read again on the page\'s Refresh, whatever the binding says of freshness', () => {
      const listeners = new Set<() => void>();
      const onRefresh = (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      held(answer([{ name: 'a' }]), stale);
      const record = service();
      renderHook(() => useSelectedPods('kubernetes', record, true, onRefresh));
      expect(listeners.size).toBe(1);

      act(() => {
        for (const listener of listeners) listener();
      });
      expect(refresh).toHaveBeenCalledTimes(1);

      held(answer([{ name: 'a' }]), {});
      renderHook(() => useSelectedPods('kubernetes', record, true, onRefresh));
      expect(listeners.size).toBe(2);
      act(() => {
        for (const listener of listeners) listener();
      });
      expect(refresh).toHaveBeenCalledTimes(3);
    });

    it('hands the page\'s Refresh whether the host took the request: a refusal is a rejection, so the page does not announce a success', async () => {
      const listeners = new Set<() => Promise<void> | void>();
      const onRefresh = (listener: () => Promise<void> | void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      held(answer([{ name: 'a' }]), stale);
      refresh.mockRejectedValueOnce(new Error('declined'));
      const record = service();
      renderHook(() => useSelectedPods('kubernetes', record, true, onRefresh));

      const [listener] = [...listeners];
      await act(async () => {
        await expect(listener?.()).rejects.toThrow('declined');
      });
      await act(async () => {
        await expect(listener?.()).resolves.toBeUndefined();
      });
    });

    it('is read again when the object has a new revision under the same identity (a selector that was edited), and not on the first render', () => {
      held(answer([{ name: 'a' }]), stale);
      let record = service('1');
      const { rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));
      expect(refresh).not.toHaveBeenCalled();

      record = service('2');
      rerender();

      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('is read again for a new revision whatever the binding says of freshness', () => {
      held(answer([{ name: 'a' }]), {});
      let record = service('1');
      const { rerender } = renderHook(() => useSelectedPods('kubernetes', record, true));

      record = service('2');
      rerender();

      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });
});
