import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { validatingAdmissionPolicyDefinition } from './definition';
import { validatingAdmissionPolicyRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/validatingadmissionpolicies-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/validatingadmissionpolicies-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => validatingAdmissionPolicyDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = validatingAdmissionPolicyRow(hostRecord(object, undefined, validatingAdmissionPolicyDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.validations).toBe(Number(cell(cells, 'Validations')));
          expect(row.paramKind ?? '<unset>').toBe(cell(cells, 'ParamKind'));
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
  expect(names).toEqual(expect.arrayContaining(['fixture-replicas.example.test']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = validatingAdmissionPolicyRow(hostRecord('not an object', undefined, validatingAdmissionPolicyDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of validatingAdmissionPolicyDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says what it matches as group/resource and what it does when it cannot be evaluated', () => {
  const row = validatingAdmissionPolicyRow(hostRecord(golden.captures[0]!.rows[0]!.object, undefined, validatingAdmissionPolicyDefinition.type));
  expect([row.failurePolicy, row.matches]).toEqual(['Fail', ['example.test/widgets']]);
});
