import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { flowSchemaDefinition } from './definition';
import { flowSchemaRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/flowschemas-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/flowschemas-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => flowSchemaDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = flowSchemaRow(hostRecord(object, undefined, flowSchemaDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.priorityLevel).toBe(cell(cells, 'PriorityLevel'));
          expect(row.precedence).toBe(Number(cell(cells, 'MatchingPrecedence')));
          expect(row.distinguisher ?? '<none>').toBe(cell(cells, 'DistinguisherMethod'));
          expect(row.missingLevel === undefined ? '?' : row.missingLevel ? 'True' : 'False').toBe(cell(cells, 'MissingPL'));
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
  expect(names).toEqual(expect.arrayContaining(['exempt', 'fixture-dangling']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = flowSchemaRow(hostRecord('not an object', undefined, flowSchemaDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of flowSchemaDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('links the priority level, and says nothing of it being missing before the server has judged', () => {
  const row = flowSchemaRow(hostRecord({ metadata: { name: 'a' }, spec: { priorityLevelConfiguration: { name: 'exempt' } } }, undefined, flowSchemaDefinition.type));
  expect(field('priorityLevel').display(row, (ref) => ({ page: ref.kind, params: { name: ref.name } }))).toEqual({ kind: 'ref', text: 'exempt', to: { page: 'PriorityLevelConfiguration', params: { name: 'exempt' } } });
  expect(field('missingLevel').display(row).kind).toBe('none');
});

it('leaves Conditions to the chooser: Missing PL says what they say', () => {
  expect(flowSchemaDefinition.columns.find(({ id }) => id === 'conditions')?.defaultHidden).toBe(true);
});
