import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataState } from '../certs/testing';
import { hostRecord } from '../kinds/testing';

import { useRulesRevision } from './useRulesRevision';
import type { WorkloadSelection } from './workloadRead';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), useBinding: vi.fn() }));

// The review of what a workload's account may do is read by the plugin's backend and followed by the host: this hook is the page's word that the rules moved on. It reads the same review as the Permissions tab, for a window of one target, and tells only the
// revision of the rules the answer was made from.

const binding = vi.mocked(runtime.useBinding);
const refresh = vi.fn<() => Promise<void>>();
const record = hostRecord({ kind: 'Deployment', metadata: { name: 'cart', namespace: 'shop', uid: 'u1', resourceVersion: '27' } }, 'cart', 'k8s:apps/deployments');
record.record.reference.incarnation = 'u1';
const shop: WorkloadSelection = { scope: 'namespace', namespace: 'shop' };

type Delivery = { readonly data?: unknown; readonly state: runtime.DataState; readonly generation?: number };
const deliver = ({ data, state, generation = 1 }: Delivery) => binding.mockReturnValue({ data: data === undefined ? undefined : runtime.jsonToValue(data as never), state, generation, refresh } as never);
const answer = (rulesRevision = 'rbac-a', followsAll = true) => ({ rulesRevision, followsAll, scope: 'namespace', rows: [] });
const mount = (over: { readonly record?: runtime.HostRecord | undefined; readonly selection?: WorkloadSelection } = {}) =>
  renderHook((props: { readonly record: runtime.HostRecord | undefined; readonly selection: WorkloadSelection }) => useRulesRevision({ pluginID: 'kubernetes', record: props.record, version: '27', selection: props.selection }),
    { initialProps: { record: 'record' in over ? over.record : record, selection: over.selection ?? shop } });

beforeEach(() => {
  binding.mockReset();
  refresh.mockReset().mockResolvedValue(undefined);
  deliver({ state: dataState('loading') });
});
afterEach(cleanup);

describe('the rules the review was read from', () => {
  it('names nothing before the page holds the record', () => {
    const { result } = mount({ record: undefined });

    expect(binding).toHaveBeenLastCalledWith(undefined);
    expect(result.current).toMatchObject({ revision: undefined, following: false, pending: false });
  });

  it('is a read binding of the workload review for the object at its version, in the selected scope, with a window of one target and no filter of the Permissions tab', () => {
    mount({ selection: { scope: 'namespaces', namespaces: ['shop', 'ops'] } });

    const asked = binding.mock.lastCall![0] as runtime.ReadBinding;
    expect(asked).toMatchObject({ source: 'read', plugin: 'kubernetes', action: 'kubernetes.workload-rbac-permissions.v1', target: { route: record.route, reference: record.record.reference } });
    expect(runtime.valueToJSON(asked.params!)).toEqual({ resourceVersion: '27', pageSize: 1, scope: 'namespaces', namespaces: ['shop', 'ops'] });
  });

  it('names the same read again for the same object and scope, and another for another scope', () => {
    const { rerender } = mount();
    const first = binding.mock.lastCall![0];
    rerender({ record, selection: shop });
    expect(binding.mock.lastCall![0]).toBe(first);
    rerender({ record, selection: { scope: 'cluster' } });
    expect(runtime.valueToJSON((binding.mock.lastCall![0] as runtime.ReadBinding).params!)).toMatchObject({ scope: 'cluster' });
  });

  it('tells the revision of an answer the host says is ready, and that it follows when the host keeps it current', () => {
    deliver({ data: answer('rbac-a'), state: dataState('ready') });
    const { result } = mount();

    expect(result.current).toMatchObject({ revision: 'rbac-a', following: true, pending: false });
  });

  it('says the answer is a snapshot when the host does not keep it current, and still tells its revision', () => {
    deliver({ data: answer('rbac-a'), state: dataState('ready', { freshness: 'stale' }) });
    const { result } = mount();

    expect(result.current).toMatchObject({ revision: 'rbac-a', following: false, pending: false });
  });

  it.each(['loading', 'failed', 'unavailable', 'denied', 'not-found', 'replaced'] as const)('tells no revision, and no following, while the host says %s', (phase) => {
    deliver({ data: answer('rbac-a'), state: dataState(phase) });
    const { result } = mount();

    expect(result.current).toMatchObject({ revision: undefined, following: false, pending: phase === 'loading' });
    expect(result.current.withdrawn !== undefined).toBe(phase !== 'loading' && phase !== 'unavailable');
  });

  it('says the answer is a snapshot when the review reads kinds that the host does not follow, and still tells its revision', () => {
    deliver({ data: answer('rbac-a', false), state: dataState('ready') });
    const { result } = mount();

    expect(result.current).toMatchObject({ revision: 'rbac-a', following: false, pending: false });
    deliver({ data: { rulesRevision: 'rbac-a', rows: [] }, state: dataState('ready') });
    expect(mount().result.current.following).toBe(false);
  });

  it('tells the delivery the revision came from', () => {
    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 7 });
    expect(mount().result.current.generation).toBe(7);
    deliver({ state: dataState('loading') });
    expect(mount().result.current.generation).toBeUndefined();
  });

  it.each([
    ['denied', {}, 'denied'],
    ['not-found', {}, 'removed'],
    ['replaced', {}, 'changed'],
    // The host reports an action's refusal as a failed run (`PROVIDER_ERROR`), so a failure that is not provably a failed read may be one.
    ['failed', { error: { code: 'PROVIDER_ERROR', message: 'x' } }, 'failed'],
    ['failed', { error: { code: 'FORBIDDEN', message: 'x' } }, 'failed'],
    ['failed', {}, 'failed'],
  ] as const)('says the grants must be withdrawn when the host says %s %j', (phase, over, why) => {
    deliver({ data: answer('rbac-a'), state: dataState(phase, over as Partial<runtime.DataState>) });
    expect(mount().result.current).toMatchObject({ withdrawn: why, revision: undefined, following: false });
  });

  it.each([['UNAVAILABLE'], ['TIMEOUT'], ['RESOURCE_LIMIT']])('does not withdraw them for a failed read that is only that (%s): they are a snapshot', (code) => {
    deliver({ data: answer('rbac-a'), state: dataState('failed', { error: { code, message: 'x' } }) });
    expect(mount().result.current).toMatchObject({ withdrawn: undefined, following: false });
    deliver({ data: answer('rbac-a'), state: dataState('unavailable') });
    expect(mount().result.current.withdrawn).toBeUndefined();
  });

  it('keeps the grants withdrawn until the host delivers again, whatever state the runtime holds in between', () => {
    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 1 });
    const { result, rerender } = mount();
    expect(result.current.withdrawn).toBeUndefined();

    deliver({ data: answer('rbac-a'), state: dataState('denied'), generation: 1 });
    rerender({ record, selection: shop });
    expect(result.current.withdrawn).toBe('denied');

    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 1 });
    rerender({ record, selection: shop });
    expect(result.current).toMatchObject({ withdrawn: 'denied', revision: undefined });

    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 2 });
    rerender({ record, selection: shop });
    expect(result.current).toMatchObject({ withdrawn: undefined, revision: 'rbac-a', following: true });
  });

  it.each([
    ['loading', {}],
    ['unavailable', {}],
    ['failed', { error: { code: 'UNAVAILABLE', message: 'x' } }],
    ['failed', { error: { code: 'TIMEOUT', message: 'x' } }],
    ['ready', {}],
  ] as const)('keeps the grants withdrawn through %s %j until the generation moves past the withdrawal', (phase, over) => {
    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 3 });
    const { result, rerender } = mount();
    deliver({ data: answer('rbac-a'), state: dataState('denied'), generation: 3 });
    rerender({ record, selection: shop });
    expect(result.current.withdrawn).toBe('denied');

    deliver({ data: answer('rbac-a'), state: dataState(phase, over as Partial<runtime.DataState>), generation: 3 });
    rerender({ record, selection: shop });
    expect(result.current).toMatchObject({ withdrawn: 'denied', revision: undefined, following: false });

    // A later run that fails for a transient reason, or is loading again, releases nothing either.
    deliver({ data: answer('rbac-a'), state: dataState('loading'), generation: 3 });
    rerender({ record, selection: shop });
    expect(result.current.withdrawn).toBe('denied');

    deliver({ data: answer('rbac-b'), state: dataState('ready'), generation: 4 });
    rerender({ record, selection: shop });
    expect(result.current).toMatchObject({ withdrawn: undefined, revision: 'rbac-b', generation: 4 });
  });

  it('tells no revision for an answer that does not say one', () => {
    deliver({ data: { rows: [] }, state: dataState('ready') });
    expect(mount().result.current.revision).toBeUndefined();
    deliver({ data: { rulesRevision: 7 }, state: dataState('ready') });
    expect(mount().result.current.revision).toBeUndefined();
  });

  it('does not tell what the host took back until it delivers again', () => {
    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 1 });
    const { result, rerender } = mount();
    expect(result.current.revision).toBe('rbac-a');

    deliver({ data: answer('rbac-a'), state: dataState('denied'), generation: 1 });
    rerender({ record, selection: shop });
    expect(result.current.revision).toBeUndefined();

    // The runtime keeps the data through the withdrawal: a ready state on the same generation is not a new answer.
    deliver({ data: answer('rbac-a'), state: dataState('ready'), generation: 1 });
    rerender({ record, selection: shop });
    expect(result.current.revision).toBeUndefined();

    deliver({ data: answer('rbac-b'), state: dataState('ready'), generation: 2 });
    rerender({ record, selection: shop });
    expect(result.current).toMatchObject({ revision: 'rbac-b', following: true });
  });

  it('asks the host to read again, and is no failure of the page when the host declines', async () => {
    deliver({ data: answer(), state: dataState('ready') });
    const { result } = mount();

    await act(async () => { result.current.refresh(); });
    expect(refresh).toHaveBeenCalledTimes(1);

    refresh.mockRejectedValueOnce(new Error('too soon'));
    await act(async () => { result.current.refresh(); });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
