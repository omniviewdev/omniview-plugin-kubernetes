import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { priorityLevelConfigurationDefinition } from './definition';
import { priorityLevelConfigurationRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/prioritylevelconfigurations-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/prioritylevelconfigurations-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => priorityLevelConfigurationDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = priorityLevelConfigurationRow(hostRecord(object, undefined, priorityLevelConfigurationDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.type).toBe(cell(cells, 'Type'));
          const printed = (value: number | undefined) => (value === undefined ? '<none>' : String(value));
          expect(printed(row.shares)).toBe(cell(cells, 'NominalConcurrencyShares'));
          expect(printed(row.queues)).toBe(cell(cells, 'Queues'));
          expect(printed(row.handSize)).toBe(cell(cells, 'HandSize'));
          expect(printed(row.queueLength)).toBe(cell(cells, 'QueueLengthLimit'));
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
  expect(names).toEqual(expect.arrayContaining(['exempt', 'catch-all', 'global-default']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = priorityLevelConfigurationRow(hostRecord('not an object', undefined, priorityLevelConfigurationDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of priorityLevelConfigurationDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it("says an Exempt level's shares apart from a Limited one's, and the percentages with their sign", () => {
  const exempt = priorityLevelConfigurationRow(hostRecord({ metadata: { name: 'exempt' }, spec: { type: 'Exempt', exempt: { nominalConcurrencyShares: 0, lendablePercent: 50 } } }, undefined, priorityLevelConfigurationDefinition.type));
  expect(field('shares').display(exempt).kind).toBe('none');
  expect(field('exemptShares').display(exempt)).toEqual({ kind: 'text', text: '0', mono: true });
  expect(field('lendable').display(exempt)).toEqual({ kind: 'text', text: '50%', mono: true });
  const limited = priorityLevelConfigurationRow(hostRecord({ metadata: { name: 'l' }, spec: { type: 'Limited', limited: { borrowingLimitPercent: 0, limitResponse: { type: 'Reject' } } } }, undefined, priorityLevelConfigurationDefinition.type));
  expect(field('borrowing').display(limited)).toEqual({ kind: 'text', text: '0%', mono: true });
  expect(limited.limitResponse).toBe('Reject');
  expect(field('lendable').display(limited).kind).toBe('none');
});
