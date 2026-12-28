import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { csiNodeDefinition } from './definition';
import { csiNodeOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/csinodes-detail.json'), 'utf8'));
const overviewOf = (name: string) => csiNodeOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, csiNodeDefinition.type));

describe('the page of a CSINode', () => {
  it('lists its drivers with a link to each', () => {
    const overview = overviewOf('fixture-node');
    expect(rowOf(overview, 'Drivers')).toBe('2');
    expect(overview.sections?.find((section) => section.id === 'drivers')).toMatchObject({ kind: 'list', count: 2 });
  });
  it('says it has none', () => {
    const overview = overviewOf('k8slists-control-plane');
    expect(rowOf(overview, 'Drivers')).toBe('0');
    expect(overview.sections).toEqual([]);
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => csiNodeOverview(hostRecord(object, undefined, csiNodeDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => csiNodeOverview(hostRecord('not an object', undefined, csiNodeDefinition.type))).not.toThrow();
  });

  it('is the page `csinode`', () => {
    expect(csiNodeDefinition.detail).toMatchObject({ page: 'csinode', identity: ['name'], overview: csiNodeOverview });
  });
});
