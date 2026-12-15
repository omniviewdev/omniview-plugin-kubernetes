import { createHistoryDouble, jsonToValue, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { infoOf, neighbourhoodOf, recordedOf, referenceOf } from '../history/testing';
import type { OverviewList } from '../kinds/detail/overview';
import { useIngressClassSections } from '../kinds/ingressclasses/sections';
import { usePolicySections } from '../kinds/networkpolicies/sections';
import { useServiceSections } from '../kinds/services/sections';
import { hostRecord } from '../kinds/testing';

import { INGRESS_TYPE } from './ingresses';
import { POLICY_PODS_ACTION, SERVICE_NETWORK_ACTION } from './read';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn() }));

// What the Overviews of a Service, of a NetworkPolicy and of an IngressClass say of OTHER objects, put together from the backend and the host's history: which sections each has, and what each asks of whom. The backend and the history are the test's.

const calls = vi.mocked(runtime.callAction);
afterEach(cleanup);
beforeEach(() => {
  calls.mockReset();
});

const identified = (object: unknown, type: string): HostRecord => {
  const record = hostRecord(object, 'row:one', type);
  return { ...record, record: { ...record.record, reference: { ...record.record.reference, incarnation: 'u1' } } };
};
const service = (spec: unknown) => identified({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop' }, spec }, 'k8s:/services');
const PODS = { state: 'ok', total: 1, ready: 1, truncated: false, items: [{ name: 'web-a', phase: 'Running', ready: true, containers: '1/1' }] };
const ENDPOINTS = { state: 'ok', total: 1, ready: 1, notReady: 0, terminating: 0, slices: 1, truncated: false };
const ids = (sections: readonly { readonly id: string }[]) => sections.map((section) => section.id);

describe('the sections of a Service', () => {
  it('are its endpoints, the Pods its selector finds and no Ingress until the host says what it records', async () => {
    calls.mockResolvedValue(jsonToValue({ pods: PODS, endpoints: ENDPOINTS }));
    const { result } = renderHook(() => useServiceSections({ history: undefined, pluginID: 'kubernetes', record: service({ selector: { app: 'web' } }) }));
    await act(async () => Promise.resolve());

    expect(ids(result.current)).toEqual(['endpoints', 'pods']);
    expect(calls.mock.calls[0]?.[0].request.action).toBe(SERVICE_NETWORK_ACTION);
    const pods = result.current[1] as OverviewList;
    expect(pods).toMatchObject({ title: 'Selected Pods', count: 1 });
  });

  it('are no more than the Ingresses for an ExternalName Service, and the backend is asked nothing: it selects no Pod and has no endpoints', async () => {
    const history = createHistoryDouble();
    const { result } = renderHook(() => useServiceSections({ history: history.host, pluginID: 'kubernetes', record: service({ type: 'ExternalName', externalName: 'example.com' }) }));
    await act(async () => {
      history.readsOf('info')[0]?.answer(infoOf([recordedOf('k8s:/services'), recordedOf(INGRESS_TYPE)]));
      await Promise.resolve();
    });
    await act(async () => {
      history.readsOf('neighbourhood')[0]?.answer(neighbourhoodOf([{ reference: referenceOf('k8s:/services', 'web'), depth: 0 }, { reference: referenceOf(INGRESS_TYPE, 'web'), depth: -1 }], [{ source: 1, target: 0, type: 'uses', label: 'routes to' }]));
      await Promise.resolve();
    });

    expect(calls).not.toHaveBeenCalled();
    expect(ids(result.current)).toEqual(['ingresses']);
    expect(result.current[0]).toMatchObject({ title: 'Ingresses', count: 1 });
  });

  it('are none before the page holds the object, and nothing is asked', () => {
    const { result } = renderHook(() => useServiceSections({ history: undefined, pluginID: 'kubernetes', record: undefined }));
    expect(result.current).toEqual([]);
    expect(calls).not.toHaveBeenCalled();
  });
});

describe('the section of a NetworkPolicy', () => {
  it('is the Pods its selector finds, asked of the backend for the policy', async () => {
    calls.mockResolvedValue(jsonToValue({ pods: PODS }));
    const record = identified({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'p', namespace: 'shop' }, spec: { podSelector: {} } }, 'k8s:networking.k8s.io/networkpolicies');
    const { result } = renderHook(() => usePolicySections({ history: undefined, pluginID: 'kubernetes', record }));
    await act(async () => Promise.resolve());

    expect(calls.mock.calls[0]?.[0].request.action).toBe(POLICY_PODS_ACTION);
    expect(result.current).toMatchObject([{ id: 'pods', title: 'Selected Pods', count: 1 }]);
  });
});

describe('the section of an IngressClass', () => {
  it('is none without a history, and the Ingresses that name the class with one', async () => {
    const record = identified({ apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: { name: 'nginx' }, spec: { controller: 'x' } }, 'k8s:networking.k8s.io/ingressclasses');
    expect(renderHook(() => useIngressClassSections({ history: undefined, pluginID: 'kubernetes', record })).result.current).toEqual([]);

    const history = createHistoryDouble();
    const { result } = renderHook(() => useIngressClassSections({ history: history.host, pluginID: 'kubernetes', record }));
    await act(async () => {
      history.readsOf('info')[0]?.answer(infoOf([recordedOf('k8s:networking.k8s.io/ingressclasses'), recordedOf(INGRESS_TYPE)]));
      await Promise.resolve();
    });
    expect(result.current).toMatchObject([{ id: 'ingresses', title: 'Used by' }]);
    expect(history.readsOf('neighbourhood')[0]?.request.reference).toBe(record.record.reference);
  });
});
