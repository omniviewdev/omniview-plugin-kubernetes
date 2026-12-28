import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { tableOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { limitRangeDefinition } from './definition';
import { limitRangeOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/limitranges-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/limitranges-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => limitRangeOverview(hostRecord(object, undefined, limitRangeDefinition.type), resolve);

describe('the page of a LimitRange', () => {
  it('says of each type and resource the defaults, the minimum, the maximum and the ratio', () => {
    const overview = pageOf({ metadata: { name: 'a', namespace: 'b' }, spec: { limits: [
      { type: 'Container', default: { cpu: '500m' }, defaultRequest: { cpu: '100m' }, min: { cpu: '50m', memory: '64Mi' }, max: { cpu: '1' }, maxLimitRequestRatio: { cpu: '10' } },
      { type: 'PersistentVolumeClaim', max: { storage: '1Gi' } },
    ] } });
    expect(tableOf(overview, 'limits')).toEqual([
      ['Applies to', 'Resource', 'Min', 'Max', 'Default', 'Default request', 'Ratio'],
      ['Container', 'cpu', '50m', '1', '500m', '100m', '10'],
      ['Container', 'memory', '64 MiB', '', '', '', ''],
      ['PersistentVolumeClaim', 'storage', '', '1 GiB', '', '', ''],
    ]);
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `limitrange`, by namespace and name, with Delete', () => {
    expect(limitRangeDefinition.detail).toMatchObject({ page: 'limitrange', identity: ['namespace', 'name'], overview: limitRangeOverview, hostDelete: true });
  });
});
