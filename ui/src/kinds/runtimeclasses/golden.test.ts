import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture, type CapturedObject } from '../testing';

import { runtimeClassDefinition } from './definition';
import { runtimeClassRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the RuntimeClass object and the cells the server printed for it, taken together
// (fixtures/runtimeclasses-table.json, made by hack/kinds-capture/capture.mjs on a cluster that class-kinds.yaml fills). `kubectl get runtimeclasses` prints NAME HANDLER AGE. A RuntimeClass lives in
// no namespace, so the object has none and the row has none.

type RuntimeClassObject = CapturedObject & { readonly handler: string };
type RuntimeClassCapture = Omit<Capture, 'rows'> & { readonly rows: ReadonlyArray<{ readonly cells: Capture['rows'][number]['cells']; readonly object: RuntimeClassObject }> };

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/runtimeclasses-table.json'), 'utf8')) as { captures: readonly RuntimeClassCapture[] };

const field = (id: string) => runtimeClassDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number | boolean)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = runtimeClassRow(hostRecord(object, undefined, runtimeClassDefinition.type));

        it('Handler: the handler kubectl prints', () => {
          expect(field('handler').display(row)).toEqual({ kind: 'text', text: cell(cells, 'Handler'), mono: true });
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

it('the fixture holds a class with an overhead and a node selector and one with neither', () => {
  const objects = golden.captures.flatMap((capture) => capture.rows.map(({ object }) => object));
  expect(objects.map(idOf).sort()).toEqual(['gvisor', 'kata']);
  expect(objects.find((object) => object.metadata.name === 'gvisor')).toMatchObject({ overhead: { podFixed: { cpu: '250m' } }, scheduling: { nodeSelector: { sandbox: 'gvisor' } } });
});
