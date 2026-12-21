import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { selectedPodsOf, SHOWN_PODS, useSelectedPods, type SelectedPods } from './selectedPods';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// The Pods an object selects, as the host's graph says them: what is asked (one step down `selects`, the Pods' phase and readiness, the first hop counted by `ready`), and what the page makes of each state the host can be in. The host is the test's.

type Answer = runtime.GraphAnswers['neighbourhood'];
type PodSpec = { readonly name: string; readonly phase?: string; readonly ready?: boolean; readonly depth?: number };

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
  nodes: [node('k8s:/services', 'web', 0), ...pods.map((pod) => node('k8s:/pods', pod.name, pod.depth ?? 1, { ...(pod.phase === undefined ? {} : { phase: pod.phase }), ...(pod.ready === undefined ? {} : { ready: pod.ready }) }))],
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
  it('are the Pods one step down, in name order, with their phase and readiness, and the Pod it asks about is none of them', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'web-b', phase: 'Running', ready: false }, { name: 'web-a', phase: 'Running', ready: true }, { name: 'up', depth: -1 }]), live));

    expect(pods.items).toEqual([{ name: 'web-a', phase: 'Running', ready: true }, { name: 'web-b', phase: 'Running', ready: false }]);
    expect(pods.total).toBe(2);
    expect(pods.followed).toBe(true);
  });

  it('take the host\'s count of the first hop when it has one, and the count by ready with it', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'a', ready: true }], { counts: { total: count(300), byRelationship: [], byAttribute: [{ value: true, count: count(200) }, { value: false, count: count(100) }] } }), live));

    expect(pods).toMatchObject({ total: 300, ready: 200, truncated: false });
    expect(pods.items).toHaveLength(1);
  });

  it('say that a count is a lower bound when the host says it is, and never count the ready of a total it did not finish', () => {
    const pods = ok(selectedPodsOf(answer([{ name: 'a', ready: true }], { counts: { total: count(250, true), byRelationship: [], byAttribute: [{ value: true, count: count(100, true) }] } }), live));

    expect(pods).toMatchObject({ total: 250, ready: undefined, truncated: true });
  });

  it('count the nodes themselves when the host holds no count, as a lower bound when its walk was cut', () => {
    const whole = ok(selectedPodsOf(answer([{ name: 'a', ready: true }, { name: 'b', ready: false }]), live));
    expect(whole).toMatchObject({ total: 2, ready: 1, truncated: false });

    const cut = ok(selectedPodsOf(answer([{ name: 'a', ready: true }], { truncation: { truncated: true, causes: ['nodes'] } }), live));
    expect(cut).toMatchObject({ total: 1, ready: undefined, truncated: true });
  });

  it('are not a whole count when the host says its coverage is partial', () => {
    expect(ok(selectedPodsOf(answer([{ name: 'a' }]), { ...live, coverage: 'partial' })).truncated).toBe(true);
  });

  it('list the first of a long answer and count all of it', () => {
    const many = Array.from({ length: SHOWN_PODS + 5 }, (_, index) => ({ name: `p-${String(index).padStart(3, '0')}` }));
    const pods = ok(selectedPodsOf(answer(many), live));

    expect(pods.items).toHaveLength(SHOWN_PODS);
    expect(pods.total).toBe(SHOWN_PODS + 5);
  });

  it('say that the answer is not kept current when the host does not follow it', () => {
    expect(ok(selectedPodsOf(answer([{ name: 'a' }]), { ...live, freshness: 'stale' })).followed).toBe(false);
  });
});

describe('the Pods an object selects, read through the graph', () => {
  const binding = vi.mocked(runtime.useBinding);
  const refresh = vi.fn(async () => undefined);
  const service = hostRecord({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop', uid: 'u1' }, spec: { selector: { app: 'web' } } }, 'row:web', 'k8s:/services');
  const held = (data: Answer | undefined, state: Partial<runtime.DataState>) => binding.mockReturnValue({ data, state: { ...live, ...state }, refresh } as never);

  beforeEach(() => {
    binding.mockReset();
    refresh.mockClear();
    held(undefined, { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
  });
  afterEach(cleanup);

  it('asks one step down `selects`, with the Pods\' phase and readiness, the first hop counted by ready, and nothing else', () => {
    renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'graph',
      read: 'neighbourhood',
      request: expect.objectContaining({ target: { pluginID: 'kubernetes', route: service.route, reference: service.record.reference }, up: 0, down: 1, relationships: ['selects'], attributes: ['phase', 'ready'], counts: true, countBy: 'ready' }),
    }));
  });

  it('asks nothing before the page holds the object, and nothing for an object that selects nothing: that is not every Pod', () => {
    renderHook(() => useSelectedPods('kubernetes', undefined, true));
    expect(binding).toHaveBeenLastCalledWith(undefined);

    const { result } = renderHook(() => useSelectedPods('kubernetes', service, false));
    expect(binding).toHaveBeenLastCalledWith(undefined);
    expect(result.current.read).toEqual({ kind: 'ready', value: undefined });
  });

  it('is loading until the host answers', () => {
    const { result } = renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(result.current.read).toEqual({ kind: 'loading' });
  });

  it('keeps the answer it holds while the host reads again', () => {
    held(answer([{ name: 'a', ready: true }]), { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
    const { result } = renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { state: 'ok', total: 1 } });
  });

  it('says what the person may not list as that, and never as none', () => {
    held(undefined, { phase: 'denied', freshness: 'stale', coverage: 'unknown' });
    const { result } = renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(result.current.read).toEqual({ kind: 'ready', value: { state: 'forbidden' } });
  });

  it.each(['failed', 'unavailable', 'not-found', 'replaced'] as const)('says failed for a binding that is %s, and Retry asks the host again', async (phase) => {
    held(undefined, { phase, freshness: 'stale', coverage: 'unknown' });
    const { result } = renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(result.current.read).toEqual({ kind: 'failed' });
    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('says failed for a ready binding with no answer, and not a count of none', () => {
    held(undefined, { phase: 'ready' });
    const { result } = renderHook(() => useSelectedPods('kubernetes', service, true));

    expect(result.current.read).toEqual({ kind: 'failed' });
  });

  it('is the same read for as long as the host tells nothing new', () => {
    held(answer([{ name: 'a' }]), {});
    const { result, rerender } = renderHook(() => useSelectedPods('kubernetes', service, true));
    const first = result.current.read;

    rerender();

    expect(result.current.read).toBe(first);
  });
});
