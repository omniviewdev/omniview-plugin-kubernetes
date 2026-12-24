import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { replicationControllerDefinition } from './definition';
import { replicationControllerRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/replicationcontrollers-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/replicationcontrollers-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => replicationControllerDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = replicationControllerRow(hostRecord(object, undefined, replicationControllerDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.desired).toBe(Number(cell(cells, 'Desired')));
          expect(row.current).toBe(Number(cell(cells, 'Current')));
          expect(row.ready).toBe(Number(cell(cells, 'Ready')));
          expect(row.containers?.join(',')).toBe(cell(cells, 'Containers'));
          expect(row.images?.join(',')).toBe(cell(cells, 'Images'));
          expect(row.selector?.join(',')).toBe(cell(cells, 'Selector'));
          expect(row.status?.word).toBe(row.desired === 0 ? 'Scaled to zero' : 'Ready');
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
  expect(names).toEqual(expect.arrayContaining(['lists/legacy-web', 'lists/legacy-idle']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = replicationControllerRow(hostRecord('not an object', undefined, replicationControllerDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of replicationControllerDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});
