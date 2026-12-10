import { describe, expect, it } from 'vitest';

import { rowsOf, summaryText } from '../detail/testing';
import { detailTarget } from '../index';
import { hostRecord } from '../testing';

import { persistentVolumeClaimDefinition } from './definition';
import { persistentVolumeClaimCommands, persistentVolumeClaimOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, persistentVolumeClaimDefinition.type);
const metadata = { name: 'data', namespace: 'shop', creationTimestamp: '2026-11-17T20:00:00Z', labels: { app: 'db' }, annotations: { 'volume.kubernetes.io/storage-provisioner': 'ebs.csi.aws.com' } };

describe('the page of a PersistentVolumeClaim', () => {
  const bound = {
    metadata,
    spec: { volumeName: 'pvc-1234', storageClassName: 'fast', accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem', resources: { requests: { storage: '10Gi' } } },
    status: { phase: 'Bound', capacity: { storage: '10Gi' } },
  };

  it('has the phase as its state, the capacity on the summary line and the facts of the claim', () => {
    const overview = persistentVolumeClaimOverview(record(bound));
    expect(overview.state?.word).toBe('Bound');
    expect(summaryText(overview.summary)).toEqual(['10 GiB']);
    expect(rowsOf(overview)).toEqual([
      ['Volume', 'pvc-1234'],
      ['Storage class', 'fast'],
      ['Capacity', '10 GiB'],
      ['Requested', '10 GiB'],
      ['Access modes', 'ReadWriteOnce'],
      ['Volume mode', 'Filesystem'],
    ]);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['app']);
    expect(overview.annotations.map((tag) => tag.key)).toEqual(['volume.kubernetes.io/storage-provisioner']);
  });

  it('refers to the volume and the class, so that both are links to the pages of the plugin', () => {
    const refs = persistentVolumeClaimOverview(record(bound)).details.flatMap((fact) => (fact.value.kind === 'ref' ? [fact.value.ref] : []));
    expect(refs).toEqual([{ group: '', kind: 'PersistentVolume', name: 'pvc-1234' }, { group: 'storage.k8s.io', kind: 'StorageClass', name: 'fast' }]);
  });

  it('links the Volume field to the page of the PersistentVolume, by its name alone, and the class to the page of the StorageClass', () => {
    const targets = persistentVolumeClaimOverview(record(bound)).details.flatMap((fact) => (fact.value.kind === 'ref' ? [[fact.label, detailTarget(fact.value.ref)] as const] : []));
    expect(targets).toEqual([
      ['Volume', { page: 'persistentvolume', params: { name: 'pvc-1234' } }],
      ['Storage class', { page: 'storageclass', params: { name: 'fast' } }],
    ]);
  });

  it('says only what a pending claim states: no volume, no capacity, no summary', () => {
    const overview = persistentVolumeClaimOverview(record({ metadata, spec: { resources: { requests: { storage: '1Gi' } } }, status: { phase: 'Pending' } }));
    expect(overview.state?.word).toBe('Pending');
    expect(overview.summary).toEqual([]);
    expect(rowsOf(overview)).toEqual([['Requested', '1 GiB']]);
  });

  it('reads an object of another shape as an empty claim, never an error', () => {
    expect(() => persistentVolumeClaimOverview(record('not an object'))).not.toThrow();
    expect(persistentVolumeClaimOverview(record(null)).details).toEqual([]);
  });

  it('is the page `persistentvolumeclaim`, by namespace and name', () => {
    expect(persistentVolumeClaimDefinition.detail).toMatchObject({ page: 'persistentvolumeclaim', identity: ['namespace', 'name'], overview: persistentVolumeClaimOverview, commands: persistentVolumeClaimCommands });
  });
});
