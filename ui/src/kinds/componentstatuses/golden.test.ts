import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { hostRecord, idOf, type Capture } from '../testing';

import { componentStatusDefinition } from './definition';
import { componentStatusRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/componentstatuses-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/componentstatuses-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => componentStatusDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = componentStatusRow(hostRecord(object, undefined, componentStatusDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.status?.word).toBe(cell(cells, 'Status'));
          expect(row.message ?? '').toBe(cell(cells, 'Message'));
          expect(row.error ?? '').toBe(cell(cells, 'Error'));
        });
      });
    }
  });
}

it('the fixture holds the objects the golden is of', () => {
  const names = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => idOf(object)));
  expect(names).toEqual(expect.arrayContaining(['scheduler', 'controller-manager', 'etcd-0']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = componentStatusRow(hostRecord('not an object', undefined, componentStatusDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of componentStatusDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says Unhealthy and the error of a component that does not answer, and nothing of one with no Healthy condition', () => {
  const down = componentStatusRow(hostRecord({ metadata: { name: 'etcd-1' }, conditions: [{ type: 'Healthy', status: 'False', error: 'connection refused' }] }, undefined, componentStatusDefinition.type));
  expect(field('status').display(down)).toEqual({ kind: 'status', label: 'Unhealthy', role: 'error' });
  expect(down.error).toBe('connection refused');
  expect(field('status').display(componentStatusRow(hostRecord({ metadata: { name: 'x' } }, undefined, componentStatusDefinition.type))).kind).toBe('none');
});
