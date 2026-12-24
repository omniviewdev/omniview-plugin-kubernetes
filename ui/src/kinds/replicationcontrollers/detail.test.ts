import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { replicationControllerDefinition } from './definition';
import { replicationControllerOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/replicationcontrollers-detail.json'), 'utf8'));
const overviewOf = (name: string) => replicationControllerOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, replicationControllerDefinition.type));

describe('the page of a ReplicationController', () => {
  it('says its replicas, images and selector', () => {
    const overview = overviewOf('lists/legacy-web');
    expect(rowOf(overview, 'Replicas')).toBe('2/2 ready');
    expect(rowOf(overview, 'Selector')).toBe('app=legacy-web');
    expect(overview.state?.word).toBe('Ready');
    expect(rowOf(overview, 'Images')).toBe('registry.k8s.io/pause:3.10');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => replicationControllerOverview(hostRecord(object, undefined, replicationControllerDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => replicationControllerOverview(hostRecord('not an object', undefined, replicationControllerDefinition.type))).not.toThrow();
  });

  it('is the page `replicationcontroller`', () => {
    expect(replicationControllerDefinition.detail).toMatchObject({ page: 'replicationcontroller', identity: ['namespace', 'name'], overview: replicationControllerOverview });
  });
});
