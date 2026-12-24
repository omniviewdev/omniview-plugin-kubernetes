import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { leaseDefinition } from './definition';
import { leaseRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/leases-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/leases-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => leaseDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = leaseRow(hostRecord(object, undefined, leaseDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.holder ?? '').toBe(cell(cells, 'Holder'));
          expect(row.renewedAt === undefined).toBe((object as { spec?: { renewTime?: string } }).spec?.renewTime === undefined);
        });

        it("Age: kubectl's age lies in the span our one unit stands for", () => {
          const [from, to] = ageWindow(compactAge(new Date(row.createdAt!), now).text);
          const printed = kubectlSeconds(cell(cells, 'Age'));
          expect(printed).toBeGreaterThanOrEqual(from - 1);
          expect(printed).toBeLessThan(to + 1);
        });
      });
    }
  });
}

it('the fixture holds the objects the golden is of', () => {
  const names = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => idOf(object)));
  expect(names).toEqual(expect.arrayContaining(['kube-system/kube-scheduler', 'lists/unheld']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = leaseRow(hostRecord('not an object', undefined, leaseDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of leaseDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says the holder, the renewal, the duration and the transitions of a held Lease, and a dash for each a Lease does not state', () => {
  const held = leaseRow(hostRecord({ metadata: { name: 'a', namespace: 'b' }, spec: { holderIdentity: 'node-1', leaseDurationSeconds: 40, leaseTransitions: 0, renewTime: '2026-12-24T07:00:00.000000Z', acquireTime: '2026-12-24T06:00:00.000000Z' } }, undefined, leaseDefinition.type));
  expect(field('duration').display(held)).toEqual({ kind: 'text', text: '40s', mono: true });
  expect(field('transitions').display(held)).toEqual({ kind: 'text', text: '0', mono: true });
  expect(field('renewed').display(held)).toEqual({ kind: 'age', at: Date.parse('2026-12-24T07:00:00Z') });
  const unheld = leaseRow(hostRecord({ metadata: { name: 'a', namespace: 'b' }, spec: {} }, undefined, leaseDefinition.type));
  for (const id of ['holder', 'renewed', 'duration', 'transitions', 'acquired']) {
    expect(field(id).display(unheld).kind, id).toBe('none');
  }
});

it('gives the holder a set width, and leaves Transitions to the chooser', () => {
  const columns = new Map(leaseDefinition.columns.map((column) => [column.id, column]));
  expect(columns.get('holder')).toMatchObject({ fit: 'fixed', width: 200 });
  expect(columns.get('transitions')?.defaultHidden).toBe(true);
});
