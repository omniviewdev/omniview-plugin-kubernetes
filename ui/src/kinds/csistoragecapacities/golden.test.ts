import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { hostRecord, idOf, type Capture } from '../testing';

import { csiStorageCapacityDefinition } from './definition';
import { csiStorageCapacityRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/csistoragecapacities-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/csistoragecapacities-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => csiStorageCapacityDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = csiStorageCapacityRow(hostRecord(object, undefined, csiStorageCapacityDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          // kubectl has no printer for the kind (NAME, CREATED AT): the other columns are held to the object.
          expect(row.createdAt).toBe(Date.parse(cell(cells, 'Created At')));
          expect(row.storageClass).toBe((object as { storageClassName?: string }).storageClassName);
        });
      });
    }
  });
}

it('the fixture holds the objects the golden is of', () => {
  const names = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => idOf(object)));
  expect(names).toEqual(expect.arrayContaining(['lists/fixture-zone-a', 'lists/fixture-unsaid']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = csiStorageCapacityRow(hostRecord('not an object', undefined, csiStorageCapacityDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of csiStorageCapacityDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says the capacity in bytes, a dash where the driver states none, and links the class', () => {
  const row = (capacity: string | undefined) => csiStorageCapacityRow(hostRecord({ metadata: { name: 'a', namespace: 'b' }, storageClassName: 'fast', ...(capacity === undefined ? {} : { capacity }) }, undefined, csiStorageCapacityDefinition.type));
  expect(field('capacity').display(row('100Gi'))).toEqual({ kind: 'quantity', value: 100 * 1024 ** 3, unit: 'bytes' });
  expect(field('capacity').display(row('0'))).toEqual({ kind: 'quantity', value: 0, unit: 'bytes' });
  expect(field('capacity').display(row(undefined)).kind).toBe('none');
  expect(field('storageClass').display(row(undefined), (ref) => ({ page: ref.kind, params: {} }))).toEqual({ kind: 'ref', text: 'fast', to: { page: 'StorageClass', params: {} } });
});
