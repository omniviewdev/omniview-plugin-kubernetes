import { describe, expect, it } from 'vitest';

import { rowsOf } from '../detail/testing';
import { hostRecord } from '../testing';

import { runtimeClassDefinition } from './definition';
import { runtimeClassOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, runtimeClassDefinition.type);
const metadata = { name: 'gvisor', creationTimestamp: '2026-11-17T20:00:00Z' };

describe('the page of a RuntimeClass', () => {
  it('says the handler, the overhead each Pod is charged, the node selector and the number of tolerations of its scheduling', () => {
    const overview = runtimeClassOverview(record({
      metadata, handler: 'runsc', overhead: { podFixed: { cpu: '250m', memory: '120Mi' } },
      scheduling: { nodeSelector: { sandbox: 'gvisor' }, tolerations: [{ key: 'sandbox', operator: 'Equal', value: 'gvisor', effect: 'NoSchedule' }] },
    }));
    expect(overview.state).toBeUndefined();
    expect(rowsOf(overview)).toEqual([['Handler', 'runsc'], ['Pod overhead', 'cpu 250m, memory 120Mi'], ['Node selector', 'sandbox=gvisor'], ['Tolerations', '1']]);
  });

  it('says only the handler for a class that states nothing else', () => {
    expect(rowsOf(runtimeClassOverview(record({ metadata, handler: 'kata-qemu' })))).toEqual([['Handler', 'kata-qemu']]);
  });

  it('reads an object of another shape as an empty class, never an error', () => {
    expect(() => runtimeClassOverview(record('not an object'))).not.toThrow();
    expect(runtimeClassOverview(record(null)).details).toEqual([]);
  });

  it('is the page `runtimeclass` by name alone, with the card of what uses it', () => {
    expect(runtimeClassDefinition.detail).toMatchObject({ page: 'runtimeclass', identity: ['name'], overview: runtimeClassOverview, usedBy: true });
  });
});
