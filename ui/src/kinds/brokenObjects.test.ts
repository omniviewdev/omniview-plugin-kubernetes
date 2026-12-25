import type { SignalEvents } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { deploymentOverview } from './deployments/detail';
import { nodeOverview } from './nodes/detail';
import { persistentVolumeClaimDefinition } from './persistentvolumeclaims/definition';
import { hostRecord } from './testing';

// The pages of a broken Deployment, Node and claim say what is wrong before anything else.

const events = vi.hoisted(() => ({ asked: [] as unknown[], heard: [] as unknown[] }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useSignalEvents: (options: unknown) => {
    events.asked.push(options);
    return { phase: 'ready', error: undefined, events: events.heard, incomplete: false, refresh: () => undefined } as unknown as SignalEvents;
  },
}));

const problem = (sections: ReadonlyArray<{ readonly id: string }> | undefined) => sections?.find((section) => section.id === 'problem');
const resolve = () => undefined;

describe('the page of a broken object', () => {
  it('says why a Node is not ready, and nothing of one that is', () => {
    const node = (status: string) => hostRecord({ metadata: { name: 'worker' }, status: { conditions: [{ type: 'Ready', status, reason: 'KubeletNotReady', message: 'network not ready' }] } }, undefined, 'k8s:/nodes');

    expect(problem(nodeOverview(node('False'), resolve).sections)).toMatchObject({ priority: 1, rows: [{ lead: { label: 'KubeletNotReady', role: 'error' }, title: { text: 'Ready' }, detail: 'network not ready' }] });
    expect(problem(nodeOverview(node('True'), resolve).sections)).toBeUndefined();
  });

  it('says why a Deployment is not available', () => {
    const record = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { replicas: 2 }, status: { conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' }, { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' }] } }, undefined, 'k8s:apps/deployments');

    expect(problem(deploymentOverview(record, resolve).sections)).toMatchObject({ title: 'Problem', rows: [{ lead: { label: 'MinimumReplicasUnavailable' }, title: { text: 'Available' } }] });
  });

  const claim = (phase: string, spec: object = { storageClassName: 'fast' }) => hostRecord({ metadata: { name: 'data', namespace: 'shop' }, spec, status: { phase } }, undefined, 'k8s:/persistentvolumeclaims');
  const sectionsOf = (record: ReturnType<typeof claim>) => renderHook(() => persistentVolumeClaimDefinition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown: record, record, target: undefined })).result.current.sections;

  it('says why a claim waits, from what the cluster last said of it', () => {
    events.heard = [{ id: 'old', at: 1, severity: 'warning', reason: 'Other', message: 'older' }, { id: 'new', at: 2, severity: 'warning', reason: 'ProvisioningFailed', message: 'storageclass.storage.k8s.io "fast" not found' }];

    expect(problem(sectionsOf(claim('Pending')))).toMatchObject({ priority: 1, rows: [{ lead: { label: 'Pending', role: 'attention' }, title: { text: 'Storage class fast' }, detail: 'storageclass.storage.k8s.io "fast" not found' }] });
  });

  it('says a claim without a class has none, keeps the row one shape before any event, and asks nothing of a bound claim', () => {
    events.heard = [];
    events.asked.length = 0;
    expect(problem(sectionsOf(claim('Pending', {})))).toMatchObject({ rows: [{ title: { text: 'No storage class' }, detail: 'No event yet.' }] });
    expect(events.asked.at(-1)).toMatchObject({ signal: 'events', enabled: true });

    expect(problem(sectionsOf(claim('Bound')))).toBeUndefined();
    expect(events.asked.at(-1)).toMatchObject({ enabled: false });
  });
});
