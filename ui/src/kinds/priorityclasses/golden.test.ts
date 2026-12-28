import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture, type CapturedObject } from '../testing';

import { priorityClassDefinition } from './definition';
import { priorityClassRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the PriorityClass object and the cells the server printed for it, taken together
// (fixtures/priorityclasses-table.json, made by hack/kinds-capture/capture.mjs on a cluster that class-kinds.yaml fills). `kubectl get priorityclasses` prints NAME VALUE GLOBAL-DEFAULT AGE (and
// PREEMPTIONPOLICY wide). A PriorityClass lives in no namespace, so the object has none and the row has none.

type PriorityClassObject = CapturedObject & { readonly value: number; readonly globalDefault?: boolean; readonly preemptionPolicy?: string };
type PriorityClassCapture = Omit<Capture, 'rows'> & { readonly rows: ReadonlyArray<{ readonly cells: Capture['rows'][number]['cells']; readonly object: PriorityClassObject }> };

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/priorityclasses-table.json'), 'utf8')) as { captures: readonly PriorityClassCapture[] };

const field = (id: string) => priorityClassDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number | boolean)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = priorityClassRow(hostRecord(object, undefined, priorityClassDefinition.type));

        it('Value: the number kubectl prints, grouped', () => {
          expect(row.value).toBe(Number(cell(cells, 'Value')));
          expect(field('value').display(row)).toEqual({ kind: 'text', text: Number(cell(cells, 'Value')).toLocaleString('en-US'), mono: true });
        });

        it('Global default: Yes or No for the true or false kubectl prints, though the API leaves out a false', () => {
          expect(field('globalDefault').display(row)).toEqual({ kind: 'text', text: cell(cells, 'Global-Default') === 'true' ? 'Yes' : 'No' });
        });

        it('Preemption policy: what kubectl prints wide', () => {
          expect(row.preemptionPolicy).toBe(cell(cells, 'PreemptionPolicy'));
        });

        it("Age: kubectl's age lies in the span our one unit stands for", () => {
          const [from, to] = ageWindow(compactAge(new Date(row.createdAt!), now).text);
          const printed = kubectlSeconds(cell(cells, 'Age'));
          expect(printed).toBeGreaterThanOrEqual(from - 1);
          expect(printed).toBeLessThan(to + 1);
        });

        it('Name: the identity kubectl prints, in no namespace and with no generated tail', () => {
          expect(row.name).toBe(object.metadata.name);
          expect(object.metadata.namespace).toBeUndefined();
          expect(row.namespace).toBe('');
          expect(row.nameTail).toBe(0);
        });
      });
    }
  });
}

it('the fixture holds the cluster\'s two classes and one that never preempts', () => {
  const names = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => idOf(object)));
  expect(names).toEqual(expect.arrayContaining(['system-cluster-critical', 'system-node-critical', 'batch-low', 'interactive']));
  expect(golden.captures.flatMap((capture) => capture.rows).find(({ object }) => object.metadata.name === 'batch-low')?.object).toMatchObject({ preemptionPolicy: 'Never' });
});
