import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { volumeAttachmentDefinition } from './definition';
import { volumeAttachmentOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/volumeattachments-detail.json'), 'utf8'));
const overviewOf = (name: string) => volumeAttachmentOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, volumeAttachmentDefinition.type));

describe('the page of a VolumeAttachment', () => {
  it('says who attaches what where, and that it is not attached', () => {
    const overview = overviewOf('csi-fixture-attachment');
    expect(rowOf(overview, 'Attacher')).toBe('blocks.csi.example.test');
    expect(rowOf(overview, 'PersistentVolume')).toBe('pv-fixture');
    expect(rowOf(overview, 'Node')).toBe('k8slists-control-plane');
    expect(rowOf(overview, 'Attached')).toBe('No');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => volumeAttachmentOverview(hostRecord(object, undefined, volumeAttachmentDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => volumeAttachmentOverview(hostRecord('not an object', undefined, volumeAttachmentDefinition.type))).not.toThrow();
  });

  it('is the page `volumeattachment`', () => {
    expect(volumeAttachmentDefinition.detail).toMatchObject({ page: 'volumeattachment', identity: ['name'], overview: volumeAttachmentOverview });
  });
});
