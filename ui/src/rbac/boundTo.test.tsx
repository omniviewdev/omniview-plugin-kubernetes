import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { roleBindingsOf, useBoundTo } from './boundTo';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// Who a role is bound to, as the host's graph says it: the request (one step up `uses`, with the `subjects` fact of the bindings), the subjects the plugin records, and each state the host can be in. The host is the test's.

type Answer = runtime.GraphAnswers['neighbourhood'];
const RB = 'k8s:rbac.authorization.k8s.io/rolebindings';
const CRB = 'k8s:rbac.authorization.k8s.io/clusterrolebindings';
const node = (type: string, id: string, depth: number, namespace?: string, attributes?: Record<string, unknown>) => ({
  resource: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a', type, scope: namespace === undefined ? [] : [{ dimension: 'namespace', value: namespace }], id } }, addressKey: `${type}/${id}` },
  depth,
  state: 'live',
  unresolved: false,
  ...(attributes === undefined ? {} : { attributes }),
});
const answer = (nodes: readonly unknown[], over: Partial<Answer> = {}): Answer => ({ nodes: [node('k8s:rbac.authorization.k8s.io/roles', 'read', 0, 'team'), ...nodes], edges: [], coverage: { partial: false, unobserved: [], unobservedTotal: 0 }, truncation: { truncated: false, causes: [] }, ...over }) as unknown as Answer;
/** The facts the plugin writes of a binding that left no subject out. */
const whole = (subjects: readonly string[]) => ({ subjects, subjectCount: subjects.length, subjectsCut: false });
const live = { phase: 'ready', freshness: 'live', coverage: 'complete', source: { owner: 'graph', key: 'k' } } as runtime.DataState;

describe('the bindings the host says grant a role', () => {
  it('are the RoleBindings and ClusterRoleBindings one step up, by scope and name, with their subjects as the plugin records them', () => {
    const { bindings, whole: complete } = roleBindingsOf(answer([
      node(CRB, 'everyone', -1, undefined, whole(['Group//system:authenticated'])),
      node(RB, 'b', -1, 'team', whole(['ServiceAccount/ci/runner', 'User//ada', 'Group//devs'])),
      node(RB, 'a', -1, 'team', whole([])),
      node('k8s:/pods', 'not-a-binding', 1),
    ]), live);

    expect(complete).toBe(true);
    expect(bindings.map((binding) => [binding.kind, binding.namespace, binding.name])).toEqual([['ClusterRoleBinding', '', 'everyone'], ['RoleBinding', 'team', 'a'], ['RoleBinding', 'team', 'b']]);
    expect(bindings[2]?.subjects).toEqual([{ kind: 'ServiceAccount', namespace: 'ci', name: 'runner' }, { kind: 'User', namespace: '', name: 'ada' }, { kind: 'Group', namespace: '', name: 'devs' }]);
    expect(bindings.map((binding) => binding.cut)).toEqual([false, false, false]);
  });

  it('keep a name that holds a slash whole', () => {
    const { bindings } = roleBindingsOf(answer([node(RB, 'a', -1, 'team', whole(['User//oidc:team/ada']))]), live);

    expect(bindings[0]?.subjects).toEqual([{ kind: 'User', namespace: '', name: 'oidc:team/ada' }]);
  });

  it('trust the plugin\'s flag and nothing inferred: a list of 64 that the flag says is whole is whole, and a short list that the flag says is cut is cut', () => {
    const sixtyFour = Array.from({ length: 64 }, (_, index) => `User//u${String(index)}`);
    const { bindings } = roleBindingsOf(answer([
      node(RB, 'exactly64', -1, 'team', whole(sixtyFour)),
      node(RB, 'oversized', -1, 'team', { subjects: ['User//ada'], subjectCount: 2, subjectsCut: true }),
      node(RB, 'noflag', -1, 'team', { subjects: ['User//ada'] }),
      node(RB, 'nofacts', -1, 'team', {}),
      node(RB, 'short', -1, 'team', whole(['User//ada'])),
    ]), live);

    expect(Object.fromEntries(bindings.map((binding) => [binding.name, binding.cut]))).toEqual({ exactly64: false, oversized: true, noflag: true, nofacts: true, short: false });
    expect(bindings.find((binding) => binding.name === 'oversized')?.count).toBe(2);
  });

  it('are cut for a subject the page cannot read, whatever the flag says', () => {
    const { bindings } = roleBindingsOf(answer([node(RB, 'odd', -1, 'team', { subjects: ['User//ada', 'garbage'], subjectCount: 2, subjectsCut: false })]), live);

    expect(bindings[0]).toMatchObject({ cut: true, subjects: [{ name: 'ada' }] });
  });

  it('are not the whole of what the host reads when its coverage is partial or its walk was cut', () => {
    expect(roleBindingsOf(answer([]), { coverage: 'partial' }).whole).toBe(false);
    expect(roleBindingsOf(answer([], { truncation: { truncated: true, causes: ['nodes'] } }), live).whole).toBe(false);
  });
});

describe('the bindings of a role, read through the graph', () => {
  const binding = vi.mocked(runtime.useBinding);
  const refresh = vi.fn(async () => undefined);
  const role = hostRecord({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'read', namespace: 'team', uid: 'u1' } }, 'row:read', 'k8s:rbac.authorization.k8s.io/roles');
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

  it('asks one step up `uses`, with the subjects of the bindings, and nothing else; nothing before the page holds the object', () => {
    renderHook(() => useBoundTo('kubernetes', role));
    expect(binding).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'graph',
      read: 'neighbourhood',
      request: expect.objectContaining({ target: { pluginID: 'kubernetes', route: role.route, reference: role.record.reference }, up: 1, down: 0, relationships: ['uses'], attributes: ['subjects', 'subjectCount', 'subjectsCut'] }),
    }));

    renderHook(() => useBoundTo('kubernetes', undefined));
    expect(binding).toHaveBeenLastCalledWith(undefined);
  });

  it('dates the answer of a graph that nothing keeps current', () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), { phase: 'ready', freshness: 'stale', asOf: '2026-12-20T10:00:00Z' });
    expect(renderHook(() => useBoundTo('kubernetes', role)).result.current.readAt).toBe(Date.parse('2026-12-20T10:00:00Z'));
  });

  it('is loading until the host answers, and keeps the answer it holds while the host reads again', () => {
    const { result } = renderHook(() => useBoundTo('kubernetes', role));
    expect(result.current.read).toEqual({ kind: 'loading' });

    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
    const again = renderHook(() => useBoundTo('kubernetes', role));
    expect(again.result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'a' }] } });
  });


  it.each([
    ['denied', 'denied'],
    ['failed', 'failed'],
    ['unavailable', 'failed'],
    ['not-found', 'unavailable'],
    ['replaced', 'changed'],
  ] as const)('says a binding that is %s as %s, never as no binding and never as a deleted role', (phase, failure) => {
    held(undefined, { phase, freshness: 'stale', coverage: 'unknown' });
    const { result } = renderHook(() => useBoundTo('kubernetes', role));

    expect(result.current.read).toEqual({ kind: 'failed', failure });
  });

  it.each(['denied', 'not-found', 'replaced'] as const)('drops the cached bindings at once when the host says %s after an answer, and a later transient failure does not bring them back', (phase) => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));
    expect(result.current.read.kind).toBe('ready');

    held(undefined, { phase, freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read.kind).toBe('failed');
    expect(result.current.read).not.toHaveProperty('value');

    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed' });
  });

  // The vendored runtime keeps the data of a graph view through `replaced`, a reset (loading) and a failure, and clears it only for a denial or a `not-found` status; its `data` is the same object until a new answer differs.
  it.each(['denied', 'not-found', 'replaced'] as const)('ignores the data the binding still carries after %s, through loading and a later failure, until a fresh answer is ready', (phase) => {
    const old = answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]);
    held(old, {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'a' }] } });

    held(old, { phase, freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).not.toHaveProperty('value');

    held(old, { phase: 'loading', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'loading' });

    held(old, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();
    expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed' });

    // `ready` with no delivery since the withdrawal (the generation has not moved) is no fresh answer: nothing is drawn, and nothing is asked of the host by this.
    held(old, {});
    rerender();
    expect(result.current.read).toEqual({ kind: 'loading' });
    expect(refresh).not.toHaveBeenCalled();

    // A delivery since the withdrawal is fresh, equal to the old data or not.
    delivered();
    held(old, {});
    rerender();
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'a' }] } });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows nothing of a same-generation `replaced` → `ready` status that brought no delivery, however often it renders, and shows the new delivery', () => {
    const old = answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]);
    held(old, {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));

    held(old, { phase: 'replaced', freshness: 'stale', coverage: 'unknown' });
    rerender();
    held(old, {});
    rerender();
    rerender();
    rerender();

    expect(result.current.read).toEqual({ kind: 'loading' });
    expect(refresh).not.toHaveBeenCalled();

    delivered();
    held(answer([node(RB, 'b', -1, 'team', whole(['User//grace']))]), {});
    rerender();
    expect(result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'b' }] } });
  });

  it('draws an equal answer that is a new delivery after a withdrawal: the data is the same object, the generation moved', () => {
    const old = answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]);
    held(old, {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));

    held(old, { phase: 'denied', freshness: 'stale', coverage: 'unknown' });
    rerender();
    delivered();
    held(old, {});
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'a' }] } });
  });

  it('shows a delivery that follows a denial at once when the host dropped the data, with no refresh of its own', () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));

    held(undefined, { phase: 'denied', freshness: 'stale', coverage: 'unknown' });
    rerender();
    delivered();
    held(answer([node(RB, 'b', -1, 'team', whole(['User//grace']))]), {});
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'ready', value: { bindings: [{ name: 'b' }] } });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps the last answer for a transient failure: failed or unavailable', () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));

    held(undefined, { phase: 'unavailable', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'failed', failure: 'failed', value: { bindings: [{ name: 'a' }] } });
  });

  it('says the last answer could not be refreshed when the host rejects the refresh, though the binding says nothing new', async () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    refresh.mockRejectedValueOnce(new Error('transport'));
    const { result } = renderHook(() => useBoundTo('kubernetes', role));
    expect(result.current.read.kind).toBe('ready');

    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(result.current.read).toMatchObject({ kind: 'failed', failure: 'failed', value: { bindings: [{ name: 'a' }] } });

    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });
    expect(result.current.read.kind).toBe('ready');
  });

  it('keeps the last answer beside a refresh that failed', () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', role));
    expect(result.current.read.kind).toBe('ready');

    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toMatchObject({ kind: 'failed', failure: 'failed', value: { bindings: [{ name: 'a' }] } });
  });

  it('reads again on the page\'s Refresh and when the role has a new revision, whatever the binding says of freshness', () => {
    const listeners = new Set<() => void>();
    const onRefresh = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const revised = (revision: string): runtime.HostRecord => ({ ...role, record: { ...role.record, sourceRevision: revision } });
    held(answer([]), { freshness: 'stale' });
    let current = revised('1');
    const { rerender } = renderHook(() => useBoundTo('kubernetes', current, onRefresh));

    act(() => {
      for (const listener of listeners) listener();
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    current = revised('2');
    rerender();
    expect(refresh).toHaveBeenCalledTimes(2);

    held(answer([]), {});
    refresh.mockClear();
    current = revised('3');
    rerender();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(1);
  });

  it('does not bring the old bindings back when the binding went away and the same object comes back with a failed read', () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    let current: runtime.HostRecord | undefined = role;
    const { result, rerender } = renderHook(() => useBoundTo('kubernetes', current));
    expect(result.current.read.kind).toBe('ready');

    current = undefined;
    held(undefined, { phase: 'idle', freshness: 'stale', coverage: 'unknown' });
    rerender();

    current = role;
    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    rerender();

    expect(result.current.read).toEqual({ kind: 'failed', failure: 'failed' });
  });

  it('hands the page\'s Refresh whether the host took the request: a refusal is a rejection, so the page does not announce a success', async () => {
    const listeners = new Set<() => Promise<void> | void>();
    const onRefresh = (listener: () => Promise<void> | void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    held(answer([]), {});
    refresh.mockRejectedValueOnce(new Error('declined'));
    renderHook(() => useBoundTo('kubernetes', role, onRefresh));

    const [listener] = [...listeners];
    await act(async () => {
      await expect(listener?.()).rejects.toThrow('declined');
    });
    await act(async () => {
      await expect(listener?.()).resolves.toBeUndefined();
    });
  });

  it('is not told a refresh failed by a late rejection of an earlier refresh that a newer one has outlived', async () => {
    held(answer([node(RB, 'a', -1, 'team', whole(['User//ada']))]), {});
    const first = Promise.withResolvers<undefined>();
    refresh.mockImplementationOnce(() => first.promise);
    const { result } = renderHook(() => useBoundTo('kubernetes', role));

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

    expect(result.current.read.kind).toBe('ready');
  });

  it('asks the host again on Retry', async () => {
    held(undefined, { phase: 'failed', freshness: 'stale', coverage: 'unknown' });
    const { result } = renderHook(() => useBoundTo('kubernetes', role));

    await act(async () => {
      result.current.retry();
      await Promise.resolve();
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
