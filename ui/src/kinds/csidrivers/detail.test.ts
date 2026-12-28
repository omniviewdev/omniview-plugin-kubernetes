import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { csiDriverDefinition } from './definition';
import { csiDriverOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/csidrivers-detail.json'), 'utf8'));
const overviewOf = (name: string) => csiDriverOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, csiDriverDefinition.type));

describe('the page of a CSIDriver', () => {
  it('says what the driver needs', () => {
    const overview = overviewOf('files.csi.example.test');
    expect(rowOf(overview, 'Attach required')).toBe('No');
    expect(rowOf(overview, 'Pod info on mount')).toBe('Yes');
    expect(rowOf(overview, 'Storage capacity')).toBe('Yes');
    expect(rowOf(overview, 'Filesystem group policy')).toBe('File');
    expect(rowOf(overview, 'Modes')).toBe('Persistent, Ephemeral');
    expect(rowOf(overview, 'Token audiences')).toBe('example.test');
    expect(rowOf(overview, 'Requires republish')).toBe('Yes');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => csiDriverOverview(hostRecord(object, undefined, csiDriverDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => csiDriverOverview(hostRecord('not an object', undefined, csiDriverDefinition.type))).not.toThrow();
  });

  it('is the page `csidriver`', () => {
    expect(csiDriverDefinition.detail).toMatchObject({ page: 'csidriver', identity: ['name'], overview: csiDriverOverview });
  });
});
