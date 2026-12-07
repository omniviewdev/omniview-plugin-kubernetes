import { describe, expect, it } from 'vitest';

import { rowsOf, summaryText } from '../detail/testing';
import { hostRecord } from '../testing';

import { storageClassDefinition } from './definition';
import { storageClassCommands, storageClassOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, storageClassDefinition.type);
const metadata = { name: 'fast', creationTimestamp: '2026-11-17T20:00:00Z', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } };

describe('the page of a StorageClass', () => {
  it('says the provisioner on the summary line and the policies of the class, and that it is the default one', () => {
    const overview = storageClassOverview(record({ metadata, provisioner: 'ebs.csi.aws.com', reclaimPolicy: 'Delete', volumeBindingMode: 'WaitForFirstConsumer', allowVolumeExpansion: true }));
    expect(overview.state).toBeUndefined();
    expect(summaryText(overview.summary)).toEqual(['ebs.csi.aws.com']);
    expect(rowsOf(overview)).toEqual([
      ['Provisioner', 'ebs.csi.aws.com'],
      ['Reclaim policy', 'Delete'],
      ['Binding mode', 'WaitForFirstConsumer'],
      ['Volume expansion', 'Allowed'],
      ['Default class', 'Yes'],
    ]);
  });

  it('says no Default row for a class that is not the default one, and Not allowed for an expansion the object omits', () => {
    const overview = storageClassOverview(record({ metadata: { name: 'slow' }, provisioner: 'x' }));
    expect(rowsOf(overview)).toEqual([['Provisioner', 'x'], ['Volume expansion', 'Not allowed']]);
  });

  it('reads an object of another shape as an empty class, never an error', () => {
    expect(() => storageClassOverview(record('not an object'))).not.toThrow();
    expect(storageClassOverview(record(null)).summary).toEqual([]);
  });

  it('is the page `storageclass`, by name alone', () => {
    expect(storageClassDefinition.detail).toMatchObject({ page: 'storageclass', identity: ['name'], overview: storageClassOverview, commands: storageClassCommands });
  });
});
