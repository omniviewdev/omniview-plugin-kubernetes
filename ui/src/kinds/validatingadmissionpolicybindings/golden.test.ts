import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { validatingAdmissionPolicyBindingDefinition } from './definition';
import { validatingAdmissionPolicyBindingRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/validatingadmissionpolicybindings-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/validatingadmissionpolicybindings-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => validatingAdmissionPolicyBindingDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = validatingAdmissionPolicyBindingRow(hostRecord(object, undefined, validatingAdmissionPolicyBindingDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.policy).toBe(cell(cells, 'PolicyName'));
          expect(row.params ?? '<unset>').toBe(cell(cells, 'ParamRef'));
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
  expect(names).toEqual(expect.arrayContaining(['fixture-replicas-binding.example.test']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = validatingAdmissionPolicyBindingRow(hostRecord('not an object', undefined, validatingAdmissionPolicyBindingDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of validatingAdmissionPolicyBindingDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says the actions, a narrowing by selector as such, parameters chosen by selector as such, and links the policy', () => {
  const row = validatingAdmissionPolicyBindingRow(hostRecord(golden.captures[0]!.rows[0]!.object, undefined, validatingAdmissionPolicyBindingDefinition.type));
  expect([row.actions, row.matches]).toEqual([['Deny', 'Audit'], 'By namespace selector']);
  expect(field('policy').display(row, (ref) => ({ page: ref.kind, params: {} }))).toMatchObject({ kind: 'ref', to: { page: 'ValidatingAdmissionPolicy' } });
  const bySelector = validatingAdmissionPolicyBindingRow(hostRecord({ metadata: { name: 'a' }, spec: { policyName: 'p', paramRef: { selector: {} } } }, undefined, validatingAdmissionPolicyBindingDefinition.type));
  expect(bySelector.params).toBe('By selector');
  expect(field('matches').display(bySelector).kind).toBe('none');
});
