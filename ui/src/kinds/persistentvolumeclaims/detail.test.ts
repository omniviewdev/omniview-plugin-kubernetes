import { describe, expect, it } from 'vitest';

import { rowsOf } from '../detail/testing';
import { detailTarget } from '../index';
import { hostRecord } from '../testing';

import { persistentVolumeClaimDefinition } from './definition';
import { persistentVolumeClaimOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, persistentVolumeClaimDefinition.type);
const metadata = { name: 'data', namespace: 'shop', creationTimestamp: '2026-11-17T20:00:00Z', labels: { app: 'db' }, annotations: { 'volume.kubernetes.io/storage-provisioner': 'ebs.csi.aws.com' } };

describe('the page of a PersistentVolumeClaim', () => {
  const bound = {
    metadata,
    spec: { volumeName: 'pvc-1234', storageClassName: 'fast', accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem', resources: { requests: { storage: '10Gi' } } },
    status: { phase: 'Bound', capacity: { storage: '10Gi' } },
  };

  it('has the phase as its state, the facts of the claim', () => {
    const overview = persistentVolumeClaimOverview(record(bound));
    expect(overview.state?.word).toBe('Bound');
    expect(rowsOf(overview)).toEqual([
      ['Volume', 'pvc-1234'],
      ['Storage class', 'fast'],
      ['Capacity', '10 GiB'],
      ['Requested', '10 GiB'],
      ['Access modes', 'ReadWriteOnce'],
      ['Volume mode', 'Filesystem'],
      ['Provisioner', 'ebs.csi.aws.com'],
    ]);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['app']);
    expect(overview.annotations.map((tag) => tag.key)).toEqual(['volume.kubernetes.io/storage-provisioner']);
  });

  it('refers to the volume and the class, so that both are links to the pages of the plugin', () => {
    const refs: Array<{ readonly kind: string; readonly name: string; readonly namespace?: string | undefined }> = [];
    persistentVolumeClaimOverview(record(bound), (ref) => { refs.push(ref); return undefined; });
    expect(refs).toEqual([{ kind: 'PersistentVolume', name: 'pvc-1234' }, { kind: 'StorageClass', name: 'fast' }]);
  });

  it('links the Volume field to the page of the PersistentVolume, by its name alone, and the class to the page of the StorageClass', () => {
    const targets = persistentVolumeClaimOverview(record(bound), detailTarget).details.flatMap((fact) => (fact.cell.kind === 'ref' ? [[fact.label, fact.cell.to] as const] : []));
    expect(targets).toEqual([
      ['Volume', { page: 'persistentvolume', params: { name: 'pvc-1234' } }],
      ['Storage class', { page: 'storageclass', params: { name: 'fast' } }],
    ]);
  });

  it('says only what a pending claim states: no volume, no capacity', () => {
    const overview = persistentVolumeClaimOverview(record({ metadata, spec: { resources: { requests: { storage: '1Gi' } } }, status: { phase: 'Pending' } }));
    expect(overview.state?.word).toBe('Pending');
    expect(rowsOf(overview)).toEqual([['Requested', '1 GiB'], ['Provisioner', 'ebs.csi.aws.com']]);
  });

  it('says where a claim was made from and which Node a late binding chose, and who made and keeps it, and links the Node and the owner', () => {
    const overviewHost = record({
        metadata: {
          ...metadata,
          annotations: { 'volume.beta.kubernetes.io/storage-provisioner': 'old.csi', 'volume.kubernetes.io/selected-node': 'node-a', 'meta.helm.sh/release-name': 'shop' },
          labels: { 'app.kubernetes.io/managed-by': 'Helm', 'helm.sh/chart': 'db-1.2.3' },
          ownerReferences: [{ kind: 'StatefulSet', name: 'db', controller: true }],
        },
        spec: { storageClassName: 'fast', dataSourceRef: { kind: 'VolumeSnapshot', name: 'nightly' }, resources: { requests: { storage: '1Gi' } } },
        status: { phase: 'Pending' },
    });
    const overview = persistentVolumeClaimOverview(overviewHost);
    expect(rowsOf(overview)).toEqual([
      ['Storage class', 'fast'],
      ['Requested', '1 GiB'],
      ['Provisioner', 'old.csi'],
      ['Selected node', 'node-a'],
      ['Created from', 'VolumeSnapshot nightly'],
      ['Managed by', 'Helm'],
      ['Helm release', 'shop'],
      ['Owner', 'StatefulSet db'],
    ]);
    const refs: Array<{ readonly kind: string; readonly name: string; readonly namespace?: string | undefined }> = [];
    persistentVolumeClaimOverview(overviewHost, (ref) => { refs.push(ref); return undefined; });
    expect(refs).toEqual([{ kind: 'StorageClass', name: 'fast' }, { kind: 'Node', name: 'node-a' }, { kind: 'StatefulSet', name: 'db', namespace: 'shop' }]);
  });

  it('prefers the data source reference to the older field, and takes the older field when it is the only one', () => {
    const both = persistentVolumeClaimOverview(record({ metadata, spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'old' }, dataSourceRef: { kind: 'VolumeSnapshot', name: 'new' } }, status: { phase: 'Pending' } }));
    expect(rowsOf(both).find(([label]) => label === 'Created from')?.[1]).toBe('VolumeSnapshot new');
    const older = persistentVolumeClaimOverview(record({ metadata, spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'old' } }, status: { phase: 'Pending' } }));
    expect(rowsOf(older).find(([label]) => label === 'Created from')?.[1]).toBe('PersistentVolumeClaim old');
  });

  it('reads an object of another shape as an empty claim, never an error', () => {
    expect(() => persistentVolumeClaimOverview(record('not an object'))).not.toThrow();
    expect(persistentVolumeClaimOverview(record(null)).details).toEqual([]);
  });

  it('is the page `persistentvolumeclaim`, by namespace and name', () => {
    expect(persistentVolumeClaimDefinition.detail).toMatchObject({ page: 'persistentvolumeclaim', identity: ['namespace', 'name'], overview: persistentVolumeClaimOverview });
  });
});
