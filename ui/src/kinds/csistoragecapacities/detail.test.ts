import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { csiStorageCapacityDefinition } from './definition';
import { csiStorageCapacityOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/csistoragecapacities-detail.json'), 'utf8'));
const overviewOf = (name: string) => csiStorageCapacityOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, csiStorageCapacityDefinition.type));

describe('the page of a CSIStorageCapacity', () => {
  it('says the class, the capacity, the largest volume and where', () => {
    const overview = overviewOf('lists/fixture-zone-a');
    expect(rowOf(overview, 'Storage class')).toBe('standard');
    expect(rowOf(overview, 'Capacity')).toBe('100 GiB');
    expect(rowOf(overview, 'Maximum volume size')).toBe('10 GiB');
    expect(rowOf(overview, 'Node topology')).toBe('topology.kubernetes.io/zone=a');
  });
  it('says nothing of a capacity the driver did not state', () => {
    const overview = overviewOf('lists/fixture-unsaid');
    expect(rowOf(overview, 'Capacity')).toBeUndefined();
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => csiStorageCapacityOverview(hostRecord(object, undefined, csiStorageCapacityDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => csiStorageCapacityOverview(hostRecord('not an object', undefined, csiStorageCapacityDefinition.type))).not.toThrow();
  });

  it('is the page `csistoragecapacity`', () => {
    expect(csiStorageCapacityDefinition.detail).toMatchObject({ page: 'csistoragecapacity', identity: ['namespace', 'name'], overview: csiStorageCapacityOverview });
  });
});
