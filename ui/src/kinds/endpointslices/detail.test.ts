import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rowOf, tableOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { endpointSliceDefinition } from './definition';
import { endpointSliceOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/endpointslices-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/endpointslices-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => endpointSliceOverview(hostRecord(object, undefined, endpointSliceDefinition.type), resolve);
const captured = (id: string) => pageOf(objects.find((object) => idOf(object) === id)!);

describe('the page of an EndpointSlice', () => {
  it('links the Service its label names and each endpoint to its Pod', () => {
    const overview = captured('kube-system/metrics-server-2d2km');
    expect([rowOf(overview, 'Address type'), rowOf(overview, 'Ports')]).toEqual(['IPv4', 'https 10250/TCP']);
    expect(overview.details.find((fact) => fact.label === 'Service')?.cell).toMatchObject({ kind: 'ref', text: 'metrics-server', to: { page: 'service' } });
    expect(tableOf(overview, 'endpoints')?.[1]).toEqual(['10.244.0.61', 'Ready', expect.stringMatching(/^Pod metrics-server-/), 'ui-next-k2b2-control-plane', '']);
  });

  it('tells ready, not ready, terminating and not known apart, with the zone', () => {
    const at = (ip: string, conditions?: unknown, more?: object) => ({ addresses: [ip], ...(conditions === undefined ? {} : { conditions }), ...more });
    const overview = pageOf({ metadata: { name: 'a', namespace: 'b' }, endpoints: [
      at('10.0.0.1', { ready: true }, { zone: 'zone-a' }),
      at('10.0.0.2', { ready: false, serving: false, terminating: false }),
      at('10.0.0.3', { ready: false, serving: true, terminating: true }),
      at('10.0.0.4', { ready: false, serving: false, terminating: true }),
      at('10.0.0.5'),
    ] });
    expect(tableOf(overview, 'endpoints')?.[0]).toEqual(['Address', 'State', 'Target', 'Node', 'Zone']);
    expect(tableOf(overview, 'endpoints')?.slice(1).map((row) => [row[1], row[4]])).toEqual([['Ready', 'zone-a'], ['Not ready', ''], ['Terminating, still serving', ''], ['Terminating', ''], ['Not known', '']]);
  });

  it('says that it lists no endpoint, and that it has no port', () => {
    const overview = pageOf({ metadata: { name: 'a', namespace: 'b' }, addressType: 'IPv4', endpoints: null, ports: null });
    expect(rowOf(overview, 'Ports')).toBe('None');
    expect(overview.sections).toMatchObject([{ id: 'endpoints', kind: 'list', rows: [{ title: { text: 'No endpoints' } }] }]);
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `endpointslice`, by namespace and name, with Delete', () => {
    expect(endpointSliceDefinition.detail).toMatchObject({ page: 'endpointslice', identity: ['namespace', 'name'], overview: endpointSliceOverview, hostDelete: true });
  });
});
