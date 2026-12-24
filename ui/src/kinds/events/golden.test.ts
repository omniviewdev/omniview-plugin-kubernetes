import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { createRowSorter } from '../sort';
import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture, type CapturedObject } from '../testing';

import { eventDefinition } from './definition';
import { eventRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the Event object and the cells the server printed for it, taken together
// (fixtures/events-table.json, made by hack/kinds-capture/capture.mjs on a cluster that events-kinds.yaml fills). `kubectl get events -o wide` prints LAST SEEN TYPE REASON OBJECT SUBOBJECT SOURCE
// MESSAGE FIRST SEEN COUNT NAME. The Events are of both writers: core/v1's count and timestamps, and events.k8s.io's eventTime and series.

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/events-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => eventDefinition.fields.find((candidate) => candidate.id === id)!;
const resolve = () => ({ page: 'somewhere', params: {} });
const rowOf = (object: CapturedObject) => eventRow(hostRecord(object, undefined, eventDefinition.type));

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    /** An age of ours against the one kubectl printed: `<unknown>` is a time the object does not state. */
    const sameAge = (at: number | undefined, printed: string) => {
      if (printed === '<unknown>') {
        expect(at).toBeUndefined();
        return;
      }

      const [from, to] = ageWindow(compactAge(new Date(at!), now).text);
      expect(kubectlSeconds(printed)).toBeGreaterThanOrEqual(from - 1);
      expect(kubectlSeconds(printed)).toBeLessThan(to + 1);
    };

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = rowOf(object);

        it('says the type, reason, message, count and name that kubectl prints', () => {
          expect(row.type ?? '').toBe(cell(cells, 'Type'));
          expect(row.reason ?? '').toBe(cell(cells, 'Reason'));
          expect(row.message ?? '').toBe(cell(cells, 'Message'));
          expect(row.count).toBe(Number(cell(cells, 'Count')));
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace);
        });

        it('says the object as Kind/name, which kubectl prints with the kind in lower case', () => {
          const shown = field('object').display(row, resolve);
          expect(shown.kind).toBe('ref');
          const [kind, ...name] = (shown as { text: string }).text.split('/');
          expect(`${kind!.toLowerCase()}/${name.join('/')}`).toBe(cell(cells, 'Object'));
        });

        it("Last seen and First seen: kubectl's ages, and no time where it prints none", () => {
          sameAge(row.lastSeen, cell(cells, 'Last Seen'));
          sameAge(row.firstSeen, cell(cells, 'First Seen'));
        });
      });
    }
  });
}

const captured = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
const named = (name: string) => rowOf(captured.find((object) => object.metadata.name === name)!);

describe('the Events list', () => {
  it('holds both writers: a count, a series and a single observation, a Warning and an Event that states no type', () => {
    expect(captured.map((object) => object.metadata.name)).toEqual(expect.arrayContaining(['cart.counted', 'cart.series', 'cart.single', 'cart.bare', 'node.pressure', 'hello.knative']));
    expect(named('cart.series').count).toBe(12);
    expect(named('cart.series').lastSeen).toBe(Date.parse('2026-12-24T04:30:00Z'));
    expect(named('cart.single').lastSeen).toBe(Date.parse('2026-12-24T02:00:00Z'));
  });

  it('opens newest first, and an Event with no time is last', () => {
    expect(eventDefinition.list.defaultSort).toEqual({ id: 'lastSeen', direction: 'desc' });
    const sorted = createRowSorter(eventDefinition.fields, eventDefinition.list.defaultSort)(captured.map(rowOf));
    const times = sorted.map((row) => row.lastSeen);
    expect(times.at(-1)).toBeUndefined();
    const known = times.filter((time): time is number => time !== undefined);
    expect(known).toEqual(known.toSorted((a, b) => b - a));
  });

  it('marks a Warning, and draws Normal as information', () => {
    expect(field('type').display(named('cart.series'))).toEqual({ kind: 'status', label: 'Warning', role: 'attention' });
    expect(field('type').display(named('cart.counted'))).toEqual({ kind: 'status', label: 'Normal', role: 'info' });
    expect(field('type').display(named('cart.bare')).kind).toBe('none');
  });

  it('links the object of a built-in kind, and not one of a custom group whose Kind a built-in also has', () => {
    expect(field('object').display(named('cart.counted'), resolve)).toEqual({ kind: 'ref', text: 'Deployment/cart', to: { page: 'somewhere', params: {} } });
    expect(field('object').display(named('hello.knative'), resolve)).toEqual({ kind: 'ref', text: 'Service/hello' });
  });

  it('asks the registry for the object by its kind, name and namespace', () => {
    const asked: unknown[] = [];
    field('object').display(named('cart.counted'), (ref) => { asked.push(ref); return undefined; });
    field('object').display(named('node.pressure'), (ref) => { asked.push(ref); return undefined; });
    expect(asked).toEqual([
      { kind: 'Deployment', name: 'cart', namespace: 'events' },
      { kind: 'Node', name: 'k8slists-control-plane', namespace: undefined },
    ]);
  });

  it('filters by type, and reads an Event with no type as one that has none', () => {
    const type = eventDefinition.list.filters.fields.find((candidate) => candidate.id === 'type');
    if (type?.kind !== 'choice') throw new Error('Events have no type filter');
    expect(type.options.map((option) => option.value)).toEqual(['Warning', 'Normal']);
    expect(type.read(named('cart.series'))).toBe('Warning');
    expect(type.read(named('cart.bare'))).toBeUndefined();
    expect(eventDefinition.list.filters.pinned).toEqual(['type']);
  });

  it('shows every column the list is read for, with First seen and Source in the chooser', () => {
    expect(eventDefinition.columns.filter((column) => !column.defaultHidden).map((column) => column.id)).toEqual(['name', 'lastSeen', 'type', 'reason', 'object', 'count', 'message']);
    expect(eventDefinition.columns.filter((column) => column.defaultHidden).map((column) => column.id)).toEqual(['firstSeen', 'source']);
  });

  it('reads an object of another shape as an Event that says nothing, never an error', () => {
    const row = eventRow(hostRecord('not an object', undefined, eventDefinition.type));
    expect([row.type, row.reason, row.message, row.lastSeen, row.involved]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  // A cluster holds tens of thousands of Events: one row is derived once, and a list of them in the default order is made in well under a second.
  it('derives and sorts 50,000 Events in bounded time', () => {
    const hosts = Array.from({ length: 50_000 }, (_, index) => hostRecord(captured[index % captured.length]!, `event:${index}`, eventDefinition.type));
    const started = performance.now();
    createRowSorter(eventDefinition.fields, eventDefinition.list.defaultSort)(eventDefinition.model.rows(hosts));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
