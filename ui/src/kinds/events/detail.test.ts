import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf, rowsOf } from '../detail/testing';
import { hostRecord, idOf, type CapturedObject } from '../testing';

import { eventDefinition } from './definition';
import { eventOverview } from './detail';

const record = (object: unknown) => hostRecord(object, undefined, eventDefinition.type);
const metadata = { name: 'cart.counted', namespace: 'shop', creationTimestamp: '2026-11-17T20:00:00Z' };
const event = {
  metadata, type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container', count: 4,
  involvedObject: { apiVersion: 'v1', kind: 'Pod', name: 'cart-0', namespace: 'shop' },
  source: { component: 'kubelet' }, firstTimestamp: '2026-11-17T20:00:00Z', lastTimestamp: '2026-11-17T21:00:00Z',
};

describe('the page of an Event', () => {
  it('says its type, reason, object, count, times, source and the whole message', () => {
    const overview = eventOverview(record(event), () => ({ page: 'pod', params: { namespace: 'shop', name: 'cart-0' } }));
    expect(overview.state).toEqual({ word: 'Warning', role: 'attention' });
    expect(rowsOf(overview)).toEqual([
      ['Type', 'Warning'],
      ['Reason', 'BackOff'],
      ['Object', 'Pod/cart-0'],
      ['Count', '4'],
      ['First seen', 'at 2026-11-17T20:00:00.000Z'],
      ['Last seen', 'at 2026-11-17T21:00:00.000Z'],
      ['Source', 'kubelet'],
      ['Message', 'Back-off restarting failed container'],
    ]);
    expect(overview.details.find((fact) => fact.label === 'Object')?.cell).toMatchObject({ to: { page: 'pod' } });
  });

  it('leaves out what the Event does not state', () => {
    expect(rowsOf(eventOverview(record({ metadata })))).toEqual([['Count', '1']]);
  });

  it('is the page `event` by namespace and name', () => {
    expect(eventDefinition.detail).toMatchObject({ page: 'event', identity: ['namespace', 'name'], overview: eventOverview, hostDelete: true });
  });
});

// Every Event of a real cluster (hack/kinds-capture/capture-detail.mjs), field for field.
type EventObject = CapturedObject & { readonly type?: string; readonly reason?: string; readonly message?: string; readonly involvedObject: { readonly kind: string; readonly name: string } };

describe('the Events of a real cluster', () => {
  const golden = parseDetailFixture<EventObject>(readFileSync(path.join(import.meta.dirname, 'fixtures/events-detail.json'), 'utf8'));

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('%s says its object, reason, type and message', (_id, object) => {
    const overview = eventOverview(record(object));
    expect(rowOf(overview, 'Object')).toBe(`${object.involvedObject.kind}/${object.involvedObject.name}`);
    expect(rowOf(overview, 'Reason')).toBe(object.reason);
    expect(rowOf(overview, 'Type')).toBe(object.type);
    expect(rowOf(overview, 'Message')).toBe(object.message?.trim());
  });
});
