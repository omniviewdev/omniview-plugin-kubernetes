import { jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPageGraph, infoOf, neighbourhoodOf, recordedOf, referenceOf  } from '../history/testing';
import type { OverviewList } from '../kinds/detail/overview';
import { usePolicySections } from '../kinds/networkpolicies/sections';
import { useServiceSections } from '../kinds/services/sections';
import { hostRecord } from '../kinds/testing';

import { INGRESS_TYPE } from './ingresses';
import { SERVICE_ENDPOINTS_ACTION } from './read';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn(), useBinding: vi.fn() }));

// What the Overviews of a Service and of a NetworkPolicy say of OTHER objects, put together from the graph, the backend and the host's history: which sections each has, and what each asks of whom. The graph, the backend and the history are the test's.

const calls = vi.mocked(runtime.callAction);
const graph = vi.mocked(runtime.useBinding);
const ready = { phase: 'ready', freshness: 'live', coverage: 'complete', source: { owner: 'graph', key: 'k' } } as runtime.DataState;
const pod = (name: string) => ({ resource: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a', type: 'k8s:/pods', scope: [], id: name } }, addressKey: name }, depth: 1, state: 'live', unresolved: false, attributes: { phase: 'Running', ready: true } });
const PODS = { nodes: [{ ...pod('web'), depth: 0 }, pod('web-a')], edges: [], coverage: { partial: false, unobserved: [], unobservedTotal: 0 }, truncation: { truncated: false, causes: [] } };

afterEach(cleanup);
beforeEach(() => {
  calls.mockReset();
  graph.mockReset();
  graph.mockReturnValue({ data: PODS, state: ready, generation: 1, refresh: vi.fn(async () => undefined) } as never);
});

const identified = (object: unknown, type: string): HostRecord => {
  const record = hostRecord(object, 'row:one', type);
  return { ...record, record: { ...record.record, reference: { ...record.record.reference, incarnation: 'u1' } } };
};
const service = (spec: unknown) => identified({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop' }, spec }, 'k8s:/services');
const ENDPOINTS = { state: 'ok', total: 1, ready: 1, notReady: 0, terminating: 0, slices: 1, truncated: false };
const ids = (sections: readonly { readonly id: string }[]) => sections.map((section) => section.id);

describe('the sections of a Service', () => {
  it('are its endpoints from the backend and the Pods its selector finds from the graph, and no Ingress until the host says what it records', async () => {
    calls.mockResolvedValue(jsonToValue({ endpoints: ENDPOINTS }));
    const record = service({ selector: { app: 'web' } });
    const { result } = renderHook(() => useServiceSections({ graph: undefined, pluginID: 'kubernetes', record }));
    await act(async () => Promise.resolve());

    expect(ids(result.current.sections)).toEqual(['endpoints', 'pods']);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls.mock.calls[0]?.[0].request.action).toBe(SERVICE_ENDPOINTS_ACTION);
    expect(graph).toHaveBeenCalledWith(expect.objectContaining({ read: 'neighbourhood', request: expect.objectContaining({ relationships: ['selects'], down: 1 }) }));
    expect(result.current.sections[1] as OverviewList).toMatchObject({ title: 'Selected Pods', count: 1 });
  });

  it('say that a Service with no selector selects no Pod, and open no graph binding for it', async () => {
    calls.mockResolvedValue(jsonToValue({ endpoints: ENDPOINTS }));
    const { result } = renderHook(() => useServiceSections({ graph: undefined, pluginID: 'kubernetes', record: service({ ports: [] }) }));
    await act(async () => Promise.resolve());

    // The page follows the graph (info and changes); it binds no collection.
    expect(graph.mock.calls.every(([binding]) => binding === undefined || binding.source === 'graph')).toBe(true);
    expect((result.current.sections[1] as OverviewList).rows[0]?.title).toMatchObject({ text: 'No selector' });
  });

  it('are no more than the Ingresses for an ExternalName Service, and nothing is asked of the backend or the graph: it selects no Pod and has no endpoints', async () => {
    const history = createPageGraph();
    const { result } = renderHook(() => useServiceSections({ graph: history.page, pluginID: 'kubernetes', record: service({ type: 'ExternalName', externalName: 'example.com' }) }));
    await act(async () => {
      history.readsOf('info')[0]?.answer(infoOf([recordedOf('k8s:/services'), recordedOf(INGRESS_TYPE)]));
      await Promise.resolve();
    });
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.answer(neighbourhoodOf([{ reference: referenceOf('k8s:/services', 'web'), depth: 0 }, { reference: referenceOf(INGRESS_TYPE, 'web'), depth: -1 }], [{ source: 1, target: 0, type: 'uses', label: 'routes to' }]));
      await Promise.resolve();
    });

    expect(calls).not.toHaveBeenCalled();
    // The page follows the graph (info and changes); it binds no collection.
    expect(graph.mock.calls.every(([binding]) => binding === undefined || binding.source === 'graph')).toBe(true);
    expect(ids(result.current.sections)).toEqual(['ingresses']);
    expect(result.current.sections[0]).toMatchObject({ title: 'Ingresses', count: 1 });
  });

  it('are none before the page holds the object, and nothing is asked', () => {
    const { result } = renderHook(() => useServiceSections({ graph: undefined, pluginID: 'kubernetes', record: undefined }));
    expect(result.current.sections).toEqual([]);
    expect(calls).not.toHaveBeenCalled();
    // The page follows the graph (info and changes); it binds no collection.
    expect(graph.mock.calls.every(([binding]) => binding === undefined || binding.source === 'graph')).toBe(true);
  });
});

describe('the section of a NetworkPolicy', () => {
  const policy = () => identified({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'p', namespace: 'shop' }, spec: { podSelector: {} } }, 'k8s:networking.k8s.io/networkpolicies');

  it('is the Pods its selector finds, from the graph, and the backend is asked nothing', () => {
    const { result } = renderHook(() => usePolicySections({ graph: undefined, pluginID: 'kubernetes', record: policy() }));

    expect(calls).not.toHaveBeenCalled();
    expect(graph).toHaveBeenCalledWith(expect.objectContaining({ read: 'neighbourhood', request: expect.objectContaining({ relationships: ['selects'], down: 1 }) }));
    expect(result.current.sections).toMatchObject([{ id: 'pods', title: 'Selected Pods', count: 1 }]);
  });

  it('says nothing about live following, whatever the binding\'s freshness says', () => {
    graph.mockReturnValue({ data: PODS, state: { ...ready, freshness: 'stale' }, generation: 1, refresh: vi.fn(async () => undefined) } as never);
    const { result } = renderHook(() => usePolicySections({ graph: undefined, pluginID: 'kubernetes', record: policy() }));

    expect((result.current.sections[0] as OverviewList).rows.map((row) => row.id)).not.toContain('snapshot');
  });
});
