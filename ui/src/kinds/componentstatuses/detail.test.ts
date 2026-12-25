import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { componentStatusDefinition } from './definition';
import { componentStatusOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/componentstatuses-detail.json'), 'utf8'));
const overviewOf = (name: string) => componentStatusOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, componentStatusDefinition.type));

describe('the page of a ComponentStatus', () => {
  it('says its state and message, and that the API is deprecated', () => {
    const overview = overviewOf('etcd-0');
    expect(rowOf(overview, 'Status')).toBe('Healthy');
    expect(rowOf(overview, 'Message')).toBe('ok');
    expect(rowOf(overview, 'API')).toBe('Deprecated since Kubernetes 1.19');
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => componentStatusOverview(hostRecord(object, undefined, componentStatusDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => componentStatusOverview(hostRecord('not an object', undefined, componentStatusDefinition.type))).not.toThrow();
  });

  it('is the page `componentstatus`', () => {
    expect(componentStatusDefinition.detail).toMatchObject({ page: 'componentstatus', identity: ['name'], overview: componentStatusOverview });
  });
});
