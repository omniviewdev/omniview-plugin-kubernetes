import { describe, expect, it } from 'vitest';

import { rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { storageClassDefinition } from './definition';
import { storageClassOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, storageClassDefinition.type);
const metadata = { name: 'fast', creationTimestamp: '2026-11-17T20:00:00Z', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } };

describe('the page of a StorageClass', () => {
  it('says the provisioner and the policies of the class, and that it is the default one', () => {
    const overview = storageClassOverview(record({ metadata, provisioner: 'ebs.csi.aws.com', reclaimPolicy: 'Delete', volumeBindingMode: 'WaitForFirstConsumer', allowVolumeExpansion: true }));
    expect(overview.state).toBeUndefined();
    expect(rowsOf(overview)).toEqual([
      ['Provisioner', 'ebs.csi.aws.com'],
      ['Reclaim policy', 'Delete'],
      ['Binding mode', 'WaitForFirstConsumer'],
      ['Volume expansion', 'Allowed'],
      ['Default class', 'Yes'],
    ]);
  });

  it('says that a class is not the default one, and Not allowed for an expansion the object omits', () => {
    const overview = storageClassOverview(record({ metadata: { name: 'slow' }, provisioner: 'x' }));
    expect(rowsOf(overview)).toEqual([['Provisioner', 'x'], ['Volume expansion', 'Not allowed'], ['Default class', 'No']]);
  });

  it('reads the default flag from either spelling of its annotation, and only the word true', () => {
    const flag = (annotations: Record<string, string>) => rowsOf(storageClassOverview(record({ metadata: { name: 'c', annotations }, provisioner: 'x' }))).find(([label]) => label === 'Default class')?.[1];
    expect(flag({ 'storageclass.beta.kubernetes.io/is-default-class': 'true' })).toBe('Yes');
    expect(flag({ 'storageclass.kubernetes.io/is-default-class': 'false' })).toBe('No');
  });

  it('shows the provisioner\'s own parameters as written, sorted, and the mount options; nothing when there are none', () => {
    const overview = storageClassOverview(record({ metadata, provisioner: 'x', parameters: { type: 'gp3', encrypted: 'true' }, mountOptions: ['debug', 'nfsvers=4'] }));
    expect(overview.sections).toMatchObject([{ kind: 'card', id: 'parameters', title: 'Parameters', rows: [{ label: 'encrypted', value: { text: 'true' } }, { label: 'type', value: { text: 'gp3' } }] }]);
    expect(rowsOf(overview).find(([label]) => label === 'Mount options')?.[1]).toBe('debug, nfsvers=4');
    expect(storageClassOverview(record({ metadata, provisioner: 'x' })).sections).toEqual([]);
  });

  it('is used by the claims and volumes one step up the history, which the host must follow, and by no Pod', () => {
    expect(storageClassDefinition.detail.usedBy).toMatchObject({ up: 1, follows: ['k8s:/persistentvolumeclaims', 'k8s:/persistentvolumes'] });
  });

  it('reads an object of another shape as an empty class, never an error', () => {
    expect(() => storageClassOverview(record('not an object'))).not.toThrow();
  });

  it('is the page `storageclass`, by name alone', () => {
    expect(storageClassDefinition.detail).toMatchObject({ page: 'storageclass', identity: ['name'], overview: storageClassOverview });
  });
});
