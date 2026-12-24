import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { leaseDefinition } from './definition';
import { leaseOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/leases-detail.json'), 'utf8'));
const overviewOf = (name: string) => leaseOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, leaseDefinition.type));

describe('the page of a Lease', () => {
  it('says who holds it and for how long', () => {
    const overview = overviewOf('kube-node-lease/k8slists-control-plane');
    expect(rowOf(overview, 'Holder')).toBe('k8slists-control-plane');
    expect(rowOf(overview, 'Lease duration')).toBe('40s');
  });
  it('says no holder of a Lease nobody holds', () => {
    const overview = overviewOf('lists/unheld');
    expect(rowOf(overview, 'Holder')).toBeUndefined();
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => leaseOverview(hostRecord(object, undefined, leaseDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => leaseOverview(hostRecord('not an object', undefined, leaseDefinition.type))).not.toThrow();
  });

  it('is the page `lease`', () => {
    expect(leaseDefinition.detail).toMatchObject({ page: 'lease', identity: ['namespace', 'name'], overview: leaseOverview });
  });
});
