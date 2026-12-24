import type { SignalEventRow, SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it, vi } from 'vitest';

import { warningsOf, WARNINGS_SHOWN } from './warnings';

const event = (kind: string, namespace: string, name: string, apiVersion = 'v1', reason = 'BackOff'): SignalEventRow => ({
  id: [`uid-${name}-${reason}`, apiVersion, kind, namespace, name].join('\n'),
  at: Date.UTC(2026, 11, 24, 12), severity: 'warning', reason, message: `about ${name}`, count: 3, subject: name,
});

const read = (answer: Partial<SignalEvents> = {}): SignalEvents => ({ phase: 'ready', error: undefined, events: [], incomplete: false, refresh: () => undefined, ...answer });

describe('the recent warnings of the Overview', () => {
  it('names each warning by its reason and its object, and links to the page of the object', () => {
    const { rows } = warningsOf(read({ events: [event('Pod', 'shop', 'api-1')] }), undefined);
    expect(rows[0]).toMatchObject({
      title: 'BackOff \u00b7 Pod api-1 \u00b7 3 times',
      detail: 'shop \u00b7 about api-1',
      at: Date.UTC(2026, 11, 24, 12),
      to: { page: 'pod', params: { namespace: 'shop', name: 'api-1' } },
    });
  });

  it('leads to the objects only: there is no list of Events to go to', () => {
    const warnings = warningsOf(read({ events: [event('Pod', 'shop', 'api-1')] }), undefined);
    expect(warnings).not.toHaveProperty('all');
  });

  it('links nothing to the page of a kind of another API group that has the same name', () => {
    const { rows } = warningsOf(read({ events: [event('Service', 'shop', 'api', 'serving.knative.dev/v1'), event('Node', '', 'node-1')] }), undefined);
    expect(rows[0]?.to).toBeUndefined();
    expect(rows[1]?.detail).toBe('about node-1');
    expect(rows[1]?.to).toMatchObject({ params: { name: 'node-1' } });
  });

  it('has one row for each object: its newest warning with that warning\'s own count, and how many other warnings the object has', () => {
    const events = [
      { ...event('Pod', 'shop', 'broken', 'v1', 'Failed'), message: 'Error: ImagePullBackOff', count: 12 },
      event('Pod', 'shop', 'api'),
      { ...event('Pod', 'shop', 'broken', 'v1', 'ErrImagePull'), at: Date.UTC(2026, 11, 24, 11), count: 5 },
      { ...event('Pod', 'shop', 'broken', 'v1', 'BackOff'), at: Date.UTC(2026, 11, 24, 10), count: undefined },
      // Another object of the same name: of another kind, and of another namespace.
      event('Service', 'shop', 'broken'),
      event('Pod', 'other', 'broken'),
    ];
    const { rows } = warningsOf(read({ events }), undefined);
    expect(rows.map((row) => [row.title, row.detail, row.at])).toEqual([
      ['Failed \u00b7 Pod broken \u00b7 12 times', 'shop \u00b7 + 2 other warnings \u00b7 Error: ImagePullBackOff', Date.UTC(2026, 11, 24, 12)],
      ['BackOff \u00b7 Pod api \u00b7 3 times', 'shop \u00b7 about api', Date.UTC(2026, 11, 24, 12)],
      ['BackOff \u00b7 Service broken \u00b7 3 times', 'shop \u00b7 about broken', Date.UTC(2026, 11, 24, 12)],
      ['BackOff \u00b7 Pod broken \u00b7 3 times', 'other \u00b7 about broken', Date.UTC(2026, 11, 24, 12)],
    ]);
    expect(warningsOf(read({ events: events.slice(0, 3) }), undefined).rows[0]?.detail).toBe('shop \u00b7 + 1 other warning \u00b7 Error: ImagePullBackOff');
  });

  it('shows ten objects however many warnings one of them has', () => {
    const loud = Array.from({ length: 200 }, (_, index) => event('Pod', 'shop', 'broken', 'v1', `r-${String(index)}`));
    const quiet = Array.from({ length: 20 }, (_, index) => event('Pod', 'shop', `p-${String(index)}`));
    const { rows } = warningsOf(read({ events: [...loud, ...quiet] }), undefined);
    expect(rows).toHaveLength(10);
    expect(rows[1]?.title).toContain('Pod p-0');
  });

  it('holds the newest few, and says no total: a long session holds the warnings of the newest objects only', () => {
    const events = Array.from({ length: 500 }, (_, index) => event('Pod', 'shop', `p-${String(index)}`));
    const warnings = warningsOf(read({ events }), undefined);
    expect(warnings.rows).toHaveLength(WARNINGS_SHOWN);
    expect(warnings).not.toHaveProperty('count');
  });

  it('is narrowed to the namespaces chosen, and keeps what lives in no namespace', () => {
    const events = [event('Pod', 'shop', 'a'), event('Pod', 'other', 'b'), event('Node', '', 'n')];
    const { rows } = warningsOf(read({ events }), { kind: 'oneOf', namespaces: ['shop'] });
    expect(rows.map((row) => row.title)).toEqual(['BackOff \u00b7 Pod a \u00b7 3 times', 'BackOff \u00b7 Node n \u00b7 3 times']);
  });

  it('never says none for what it does not know', () => {
    const say = (answer: Partial<SignalEvents>) => warningsOf(read(answer), undefined);
    expect(say({}).note).toBe('No warnings.');
    expect(say({ phase: 'loading' }).note).toBe('Loading warnings.');
    expect(say({ phase: 'error', error: { type: 't', title: 't', status: 403, detail: 'x', code: 'FORBIDDEN' } })).toMatchObject({ note: 'You do not have permission to read the events of this cluster.', retry: undefined });
    const refresh = vi.fn();
    const failed = say({ phase: 'error', error: { type: 't', title: 't', status: 500, detail: 'x', code: 'UNAVAILABLE' }, refresh });
    expect(failed.note).toBe('Warnings could not be read.');
    expect(failed.retry).toBe(refresh);
    expect(say({ incomplete: true }).note).toBe('Not all events were read.');
    expect(say({ incomplete: true, events: [event('Pod', 'shop', 'a')] }).note).toBe('Not all events were read.');
  });

  it('says of which the events may not be read: of the one namespace that is asked', () => {
    const denied = read({ phase: 'error', error: { type: 't', title: 't', status: 403, detail: 'x', code: 'FORBIDDEN' } });
    expect(warningsOf(denied, { kind: 'oneOf', namespaces: ['shop'] }).note).toBe('You do not have permission to read the events of this namespace.');
    expect(warningsOf(denied, { kind: 'oneOf', namespaces: ['shop', 'other'] }).note).toBe('You do not have permission to read the events of this cluster.');
  });

  const state = (message: 'stopped' | 'following'): SignalEventRow => ({ id: 'stream-state', at: Date.UTC(2026, 11, 24, 13), severity: 'info', reason: 'Session', message });

  it('says that the warnings are not followed, in the heading where the rows would hide a note, and takes it back when they are again', () => {
    const events = [state('stopped'), event('Pod', 'shop', 'api')];
    const stopped = warningsOf(read({ events }), undefined);
    expect(stopped.title).toBe('Recent warnings \u00b7 not followed, trying again');
    expect(stopped.note).toBeUndefined();
    expect(stopped.rows.map((row) => row.title)).toEqual(['BackOff \u00b7 Pod api \u00b7 3 times']);
    expect(warningsOf(read({ events: [state('following'), event('Pod', 'shop', 'api')] }), undefined).title).toBe('Recent warnings');
    expect(warningsOf(read({ events: [state('stopped')] }), undefined).note).toBe('Warnings are not being followed. Trying again.');
  });

  it('keeps its rows in their places while the person is on them: what is new waits, and a row says the newest of its object', () => {
    const before = warningsOf(read({ events: [event('Pod', 'shop', 'a'), event('Pod', 'shop', 'b'), event('Pod', 'shop', 'gone')] }), undefined).rows;
    const later = [
      event('Pod', 'shop', 'new'),
      { ...event('Pod', 'shop', 'b', 'v1', 'Failed'), at: Date.UTC(2026, 11, 24, 13), count: 9 },
      event('Pod', 'shop', 'b'),
      event('Pod', 'shop', 'a'),
    ];
    const held = warningsOf(read({ events: later }), undefined, before).rows;
    expect(held.map((row) => row.title)).toEqual(['BackOff \u00b7 Pod a \u00b7 3 times', 'Failed \u00b7 Pod b \u00b7 9 times', 'BackOff \u00b7 Pod gone \u00b7 3 times']);
    expect(held.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(warningsOf(read({ events: later }), undefined).rows.map((row) => row.title)[0]).toBe('BackOff \u00b7 Pod new \u00b7 3 times');
    // What may no longer be read is not kept on screen.
    expect(warningsOf(read({ phase: 'error', error: { type: 't', title: 't', status: 403, detail: 'x', code: 'FORBIDDEN' } }), undefined, before).rows).toEqual([]);
  });
});
