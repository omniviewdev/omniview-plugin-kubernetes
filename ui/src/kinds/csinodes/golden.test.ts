import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { csiNodeDefinition } from './definition';
import { csiNodeRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/csinodes-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/csinodes-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => csiNodeDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = csiNodeRow(hostRecord(object, undefined, csiNodeDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.drivers).toBe(Number(cell(cells, 'Drivers')));
          expect(row.driverNames?.length ?? 0).toBe(row.drivers);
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
  expect(names).toEqual(expect.arrayContaining(['fixture-node', 'k8slists-control-plane']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = csiNodeRow(hostRecord('not an object', undefined, csiNodeDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of csiNodeDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('names the drivers, counts the ones with a volume limit and says each topology key once', () => {
  const row = csiNodeRow(hostRecord({ metadata: { name: 'n' }, spec: { drivers: [{ name: 'a', topologyKeys: ['zone'], allocatable: { count: 1 } }, { name: 'b', topologyKeys: ['zone', 'rack'] }] } }, undefined, csiNodeDefinition.type));
  expect([row.driverNames, row.allocatable, row.topology]).toEqual([['a', 'b'], 1, ['zone', 'rack']]);
});
