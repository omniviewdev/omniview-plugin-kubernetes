import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { csiDriverDefinition } from './definition';
import { csiDriverRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/csidrivers-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/csidrivers-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => csiDriverDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = csiDriverRow(hostRecord(object, undefined, csiDriverDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(String(row.attach)).toBe(cell(cells, 'AttachRequired'));
          expect(String(row.podInfo)).toBe(cell(cells, 'PodInfoOnMount'));
          expect(String(row.storageCapacity)).toBe(cell(cells, 'StorageCapacity'));
          expect(String(row.republish)).toBe(cell(cells, 'RequiresRepublish'));
          expect(row.modes?.join(',')).toBe(cell(cells, 'Modes'));
          const audiences = cell(cells, 'TokenRequests');
          expect(row.tokenRequests).toBe(audiences === '<unset>' ? 0 : audiences.split(',').length);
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
  expect(names).toEqual(expect.arrayContaining(['blocks.csi.example.test', 'files.csi.example.test']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = csiDriverRow(hostRecord('not an object', undefined, csiDriverDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of csiDriverDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});
