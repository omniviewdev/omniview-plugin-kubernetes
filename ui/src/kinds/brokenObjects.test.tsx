import type { SignalEvents } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { render, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { KindSections } from './definition';
import { deploymentDefinition } from './deployments/definition';
import { nodeOverview } from './nodes/detail';
import { useMakingProblem } from '../pod/overview/making';
import { detailTarget } from './index';
import { nodeDefinition } from './nodes/definition';
import { persistentVolumeClaimDefinition } from './persistentvolumeclaims/definition';
import { hostRecord } from './testing';

// The pages of a broken Deployment, Node and claim say what is wrong before anything else.

const events = vi.hoisted(() => ({ asked: [] as unknown[], heard: [] as unknown[] }));
// The workload's Pods are read and none is there: what its own conditions say is what is left to show.
const listed = vi.hoisted(() => ({ target: { error: null }, collection: { data: [] as unknown[], state: { phase: 'ready' } } }));
vi.mock('./useKindRows', async (importActual) => ({
  ...(await importActual<typeof import('./useKindRows')>()),
  useKindSource: () => listed,
}));
// The page's own listing of a workload's Pods (usage, rollout) is not what is under test here.
vi.mock('./detail/useWorkloadObjects', () => ({ useWorkloadObjects: () => ({ phase: 'reading', pods: [], sets: [] }) }));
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

    expect(problem(nodeOverview(node('False'), resolve).sections)).toMatchObject({ priority: 1, rows: [{ word: 'KubeletNotReady', role: 'error', subject: 'Ready', detail: 'network not ready' }] });
    expect(problem(nodeOverview(node('True'), resolve).sections)).toBeUndefined();
  });

  // The page mounts what the sections give it, which is where they read.
  const workloadOf = (record: ReturnType<typeof hostRecord>) => {
    let read: KindSections = { sections: [] };
    function Page() {
      read = deploymentDefinition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown: record, record, target: undefined });
      return <>{read.layer}</>;
    }

    render(<Page />);
    return read.sections;
  };

  it('says why a Deployment is not available', () => {
    const record = hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { replicas: 2 }, status: { conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }] } }, undefined, 'k8s:apps/deployments');

    expect(problem(workloadOf(record))).toMatchObject({ title: 'Problem', rows: [{ word: 'MinimumReplicasUnavailable', subject: 'Available' }] });
  });

  it('calls no Problem what a Deployment does as it should: paused, or still rolling out', () => {
    const of = (...conditions: object[]) => problem(workloadOf(hostRecord({ metadata: { name: 'web', namespace: 'shop' }, spec: { replicas: 2 }, status: { conditions } }, undefined, 'k8s:apps/deployments')));
    const unavailable = { type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable' };

    expect(of({ type: 'Progressing', status: 'Unknown', reason: 'DeploymentPaused' })).toBeUndefined();
    expect(of(unavailable, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetCreated' })).toBeUndefined();
    expect(of(unavailable, { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' })).toBeUndefined();
    expect(of(unavailable, { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' })).toMatchObject({ title: 'Problems', count: 2 });
  });

  const claim = (phase: string, spec: object = { storageClassName: 'fast' }) => hostRecord({ metadata: { name: 'data', namespace: 'shop' }, spec, status: { phase } }, undefined, 'k8s:/persistentvolumeclaims');
  const sectionsOf = (record: ReturnType<typeof claim>) => renderHook(() => persistentVolumeClaimDefinition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown: record, record, target: undefined })).result.current.sections;

  it('says why a claim waits, from what the cluster last said of it', () => {
    events.heard = [{ id: 'old', at: 1, severity: 'warning', reason: 'Other', message: 'older' }, { id: 'new', at: 2, severity: 'warning', reason: 'ProvisioningFailed', message: 'storageclass.storage.k8s.io "fast" not found' }];

    expect(problem(sectionsOf(claim('Pending')))).toMatchObject({ priority: 1, rows: [{ word: 'Pending', role: 'attention', subject: 'fast', detail: 'storageclass.storage.k8s.io "fast" not found' }] });
  });

  it('names the check that says the same of a claim, so that it is not listed beside it', () => {
    events.heard = [{ id: 'new', at: 2, severity: 'warning', reason: 'ProvisioningFailed', message: 'no storage class' }];

    expect(problem(sectionsOf(claim('Pending')))).toMatchObject({ covers: ['kubernetes/claim.no-volume'] });
    expect(problem(sectionsOf(claim('Lost')))).toMatchObject({ covers: ['kubernetes/claim.lost'] });
  });

  it('names the checks that say the same of a Node', () => {
    const conditions = [
      { type: 'Ready', status: 'Unknown', reason: 'NodeStatusUnknown' },
      { type: 'DiskPressure', status: 'True', reason: 'KubeletHasDiskPressure' },
      { type: 'MemoryPressure', status: 'False', reason: 'KubeletHasSufficientMemory' },
    ];
    const node = (of: object[]) => problem(nodeDefinition.detail!.overview!(hostRecord({ metadata: { name: 'worker' }, status: { conditions: of } }, undefined, 'k8s:/nodes'), detailTarget).sections ?? []);

    expect(node(conditions)).toMatchObject({ covers: ['kubernetes/node.not-ready', 'kubernetes/node.pressure'] });
    expect(node(conditions.slice(0, 1))).toMatchObject({ covers: ['kubernetes/node.not-ready'] });
  });

  it('calls no Problem a claim that waits as it should, or one nothing was said of yet', () => {
    events.heard = [];
    expect(problem(sectionsOf(claim('Pending')))).toBeUndefined();
    events.heard = [{ id: 'a', at: 1, severity: 'info', reason: 'WaitForFirstConsumer', message: 'waiting for first consumer to be created before binding' }];
    expect(problem(sectionsOf(claim('Pending')))).toBeUndefined();
  });

  it('lets what was said last win: a claim that waits for its consumer again is no problem', () => {
    const failed = { id: 'f', at: 1, severity: 'warning', reason: 'ProvisioningFailed', message: 'quota exceeded' };
    const waits = { id: 'w', at: 2, severity: 'info', reason: 'WaitForFirstConsumer', message: 'waiting for first consumer to be created before binding' };

    events.heard = [failed, waits];
    expect(problem(sectionsOf(claim('Pending')))).toBeUndefined();
    events.heard = [waits, { ...failed, at: 3 }];
    expect(problem(sectionsOf(claim('Pending')))).toMatchObject({ rows: [{ detail: 'quota exceeded' }] });
    // A provisioner says that it is at work beside what fails, so that says nothing against it.
    events.heard = [failed, { id: 'e', at: 2, severity: 'info', reason: 'ExternalProvisioning', message: 'waiting for a volume to be created' }];
    expect(problem(sectionsOf(claim('Pending')))).toMatchObject({ rows: [{ detail: 'quota exceeded' }] });
  });

  it('says a claim without a class has none, and asks nothing of a bound claim', () => {
    events.heard = [{ id: 'a', at: 1, severity: 'info', reason: 'FailedBinding', message: 'no persistent volumes available for this claim and no storage class is set' }];
    events.asked.length = 0;
    expect(problem(sectionsOf(claim('Pending', {})))).toMatchObject({ rows: [{ subject: 'None' }] });
    expect(events.asked.at(-1)).toMatchObject({ signal: 'events', enabled: true });

    expect(problem(sectionsOf(claim('Bound')))).toBeUndefined();
    expect(events.asked.at(-1)).toMatchObject({ enabled: false });
  });

  it('says why a container that is still being made is not there yet, from the cluster\'s warnings', () => {
    const record = hostRecord({ metadata: { name: 'web', namespace: 'shop' } });
    const creating = { word: 'ContainerCreating', subject: 'app' };
    const made = (heard: unknown[], making: typeof creating | undefined) => {
      events.heard = heard;
      return renderHook(() => useMakingProblem('kubernetes', record, making)).result.current;
    };
    const mount = { id: 'm', at: 2, severity: 'warning', reason: 'FailedMount', message: 'MountVolume.SetUp failed for volume "conf" : configmap "conf" not found' };

    expect(made([mount], creating)).toEqual({ key: 'making', word: 'ContainerCreating', role: 'attention', subject: 'app', detail: mount.message, note: mount.message, at: 2 });
    expect(made([{ ...mount, severity: 'info' }, { ...mount, reason: 'FailedScheduling' }], creating)).toBeUndefined();
    expect(made([mount], undefined)).toBeUndefined();
    expect(events.asked.at(-1)).toMatchObject({ enabled: false });
  });
});
