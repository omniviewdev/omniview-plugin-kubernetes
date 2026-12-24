import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { mutatingWebhookConfigurationDefinition } from './definition';
import { mutatingWebhookConfigurationRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/mutatingwebhookconfigurations-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/mutatingwebhookconfigurations-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => mutatingWebhookConfigurationDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = mutatingWebhookConfigurationRow(hostRecord(object, undefined, mutatingWebhookConfigurationDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.webhooks).toBe(Number(cell(cells, 'Webhooks')));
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
  expect(names).toEqual(expect.arrayContaining(['fixture-mutating']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = mutatingWebhookConfigurationRow(hostRecord('not an object', undefined, mutatingWebhookConfigurationDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of mutatingWebhookConfigurationDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says the Services its webhooks call as namespace/name, and each failure policy and side effect in the order of the webhooks', () => {
  const row = mutatingWebhookConfigurationRow(hostRecord(golden.captures[0]!.rows.find(({ object }) => object.metadata.name === 'fixture-mutating')!.object, undefined, mutatingWebhookConfigurationDefinition.type));
  expect([row.webhooks, row.services, row.failurePolicies, row.sideEffects]).toEqual([2, ['lists/defaulter'], ['Ignore', 'Fail'], ['None', 'NoneOnDryRun']]);
});
