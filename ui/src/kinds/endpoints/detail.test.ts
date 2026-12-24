import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rowOf, tableOf } from '../detail/testing';
import { hostRecord, idOf, type Capture } from '../testing';

import { endpointsDefinition } from './definition';
import { endpointsOverview } from './detail';

// The captured objects are the ones of the list's golden (fixtures/endpoints-table.json): one response of a real API server.
const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/endpoints-table.json'), 'utf8')) as { captures: readonly Capture[] };
const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const resolve = (ref: { kind: string; name: string }) => ({ page: ref.kind.toLowerCase(), params: { name: ref.name } });
const pageOf = (object: unknown) => endpointsOverview(hostRecord(object, undefined, endpointsDefinition.type), resolve);

const pod = (name: string) => ({ kind: 'Pod', name, namespace: 'b' });

describe('the page of an Endpoints object', () => {
  it('links the Service and lists each address with its state, Pod and Node', () => {
    const overview = pageOf({ metadata: { name: 'web', namespace: 'b' }, subsets: [{
      addresses: [{ ip: '10.0.0.1', nodeName: 'node-1', targetRef: pod('web-1') }],
      notReadyAddresses: [{ ip: '10.0.0.2', targetRef: pod('web-2') }],
      ports: [{ name: 'http', port: 8080, protocol: 'TCP' }],
    }] });
    expect(overview.details.find((fact) => fact.label === 'Service')?.cell).toMatchObject({ kind: 'ref', text: 'web', to: { page: 'service' } });
    expect(rowOf(overview, 'Ports')).toBe('http 8080/TCP');
    expect(tableOf(overview, 'addresses')).toEqual([
      ['Address', 'State', 'Target', 'Node'],
      ['10.0.0.1', 'Ready', 'Pod web-1', 'node-1'],
      ['10.0.0.2', 'Not ready', 'Pod web-2', ''],
    ]);
  });

  it('says the ports of each address where they differ', () => {
    const overview = pageOf({ metadata: { name: 'web', namespace: 'b' }, subsets: [
      { addresses: [{ ip: '10.0.0.1' }], ports: [{ port: 80 }] },
      { addresses: [{ ip: '10.0.0.2' }], ports: [{ port: 81 }] },
    ] });
    expect(tableOf(overview, 'addresses')?.map((row) => row.at(-1))).toEqual(['Ports', '80/TCP', '81/TCP']);
  });

  it('says that it lists no address', () => {
    expect(pageOf({ metadata: { name: 'web', namespace: 'b' } }).sections).toMatchObject([{ id: 'addresses', kind: 'list', rows: [{ title: { text: 'No addresses' } }] }]);
  });

  it.each(objects.map((object) => [idOf(object), object] as const))('draws %s of the cluster', (_id, object) => {
    expect(() => pageOf(object)).not.toThrow();
  });

  it('is the page `endpoints-object`, by namespace and name, with Delete', () => {
    expect(endpointsDefinition.detail).toMatchObject({ page: 'endpoints-object', identity: ['namespace', 'name'], overview: endpointsOverview, hostDelete: true });
  });
});
