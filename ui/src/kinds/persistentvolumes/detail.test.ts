import { describe, expect, it } from 'vitest';

import { rowsOf, summaryText } from '../detail/testing';
import { detailTarget } from '../index';
import { hostRecord } from '../testing';

import { persistentVolumeDefinition } from './definition';
import { persistentVolumeCommands, persistentVolumeOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, persistentVolumeDefinition.type);
const metadata = { name: 'pvc-1234', creationTimestamp: '2026-11-17T20:00:00Z', labels: { tier: 'data' }, annotations: { 'pv.kubernetes.io/provisioned-by': 'ebs.csi.aws.com' } };
const refsOf = (object: unknown) => persistentVolumeOverview(record(object)).details.flatMap((fact) => (fact.value.kind === 'ref' ? [fact.value.ref] : []));

describe('the page of a PersistentVolume', () => {
  const bound = {
    metadata,
    spec: {
      capacity: { storage: '10Gi' },
      accessModes: ['ReadWriteOnce'],
      persistentVolumeReclaimPolicy: 'Delete',
      storageClassName: 'fast',
      claimRef: { namespace: 'shop', name: 'data' },
      volumeMode: 'Filesystem',
      csi: { driver: 'ebs.csi.aws.com', volumeHandle: 'vol-0abc' },
      nodeAffinity: { required: { nodeSelectorTerms: [] } },
    },
    status: { phase: 'Bound' },
  };

  it('has the phase as its state, the capacity on the summary line and the facts of the volume', () => {
    const overview = persistentVolumeOverview(record(bound));
    expect(overview.state?.word).toBe('Bound');
    expect(summaryText(overview.summary)).toEqual(['10 GiB']);
    expect(rowsOf(overview)).toEqual([
      ['Capacity', '10 GiB'],
      ['Access modes', 'ReadWriteOnce'],
      ['Reclaim policy', 'Delete'],
      ['Storage class', 'fast'],
      ['Claim', 'shop/data'],
      ['Volume mode', 'Filesystem'],
      ['Source type', 'csi'],
    ]);
    expect(overview.labels.map((tag) => tag.key)).toEqual(['tier']);
    expect(overview.annotations.map((tag) => tag.key)).toEqual(['pv.kubernetes.io/provisioned-by']);
  });

  it('refers to the storage class and to the claim by its namespace and name, so that both are links', () => {
    expect(refsOf(bound)).toEqual([{ group: 'storage.k8s.io', kind: 'StorageClass', name: 'fast' }, { group: '', kind: 'PersistentVolumeClaim', name: 'data', namespace: 'shop' }]);
  });

  it('links the claim to the page of the PersistentVolumeClaim in its namespace, and the class to the page of the StorageClass', () => {
    const targets = persistentVolumeOverview(record(bound)).details.flatMap((fact) => (fact.value.kind === 'ref' ? [[fact.label, detailTarget(fact.value.ref)] as const] : []));
    expect(targets).toEqual([
      ['Storage class', { page: 'storageclass', params: { name: 'fast' } }],
      ['Claim', { page: 'persistentvolumeclaim', params: { namespace: 'shop', name: 'data' } }],
    ]);
  });

  it('says a claim whose reference leaves out its namespace or name as plain text, with no link that goes nowhere', () => {
    const named = (claimRef: unknown) => ({ metadata, spec: { claimRef } });
    expect(refsOf(named({ name: 'data' }))).toEqual([]);
    expect(rowsOf(persistentVolumeOverview(record(named({ name: 'data' }))))).toEqual([['Claim', '?/data']]);
    expect(refsOf(named({ namespace: 'shop' }))).toEqual([]);
    expect(rowsOf(persistentVolumeOverview(record(named({ namespace: 'shop' }))))).toEqual([['Claim', 'shop/?']]);
  });

  it('says only what an available volume states: no claim, no class, no source it does not have', () => {
    const overview = persistentVolumeOverview(record({ metadata, spec: { capacity: { storage: '1Gi' }, hostPath: { path: '/data' } }, status: { phase: 'Available' } }));
    expect(overview.state?.word).toBe('Available');
    expect(rowsOf(overview)).toEqual([['Capacity', '1 GiB'], ['Source type', 'hostPath']]);
  });

  it('reads an object of another shape as an empty volume, never an error', () => {
    expect(() => persistentVolumeOverview(record('not an object'))).not.toThrow();
    expect(persistentVolumeOverview(record(null)).details).toEqual([]);
  });

  it('is the page `persistentvolume`, by name alone', () => {
    expect(persistentVolumeDefinition.detail).toMatchObject({ page: 'persistentvolume', identity: ['name'], overview: persistentVolumeOverview, commands: persistentVolumeCommands });
  });
});
