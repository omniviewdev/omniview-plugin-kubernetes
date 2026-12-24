import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compactAge } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { ageWindow, hostRecord, idOf, kubectlSeconds, type Capture } from '../testing';

import { volumeAttachmentDefinition } from './definition';
import { volumeAttachmentRow } from './row';

// The oracle is kubectl: each fixture row is one response of the API server (kube-apiserver v1.34.0 on kind), the object and the cells the server printed for it, taken together
// (fixtures/volumeattachments-table.json, made by hack/kinds-capture/capture.mjs on a cluster that lists-kinds.yaml fills).

const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/volumeattachments-table.json'), 'utf8')) as { captures: readonly Capture[] };

const field = (id: string) => volumeAttachmentDefinition.fields.find((candidate) => candidate.id === id)!;

for (const capture of golden.captures) {
  describe(`kubectl, ${capture.label}`, () => {
    const now = Date.parse(capture.serverDate);
    const cell = (cells: readonly (string | number)[], name: string) => String(cells[capture.columns.indexOf(name)]);

    for (const { cells, object } of capture.rows) {
      describe(idOf(object), () => {
        const row = volumeAttachmentRow(hostRecord(object, undefined, volumeAttachmentDefinition.type));

        it('says what kubectl prints', () => {
          expect(row.name).toBe(cell(cells, 'Name'));
          expect(row.namespace).toBe(object.metadata.namespace ?? '');
          expect(row.attacher).toBe(cell(cells, 'Attacher'));
          expect(row.volume).toBe(cell(cells, 'PV'));
          expect(row.node).toBe(cell(cells, 'Node'));
          expect(String(row.attached)).toBe(cell(cells, 'Attached'));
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
  expect(names).toEqual(expect.arrayContaining(['csi-fixture-attachment']));
});

it('reads an object of another shape as one that says nothing, never an error', () => {
  const row = volumeAttachmentRow(hostRecord('not an object', undefined, volumeAttachmentDefinition.type));
  expect(row.name).toBe('');
  for (const { id } of volumeAttachmentDefinition.columns) {
    expect(() => field(id).display(row), id).not.toThrow();
  }
});

it('says the attach error, links the volume and the node, and does not call an unreported attachment No', () => {
  const failed = volumeAttachmentRow(hostRecord({ metadata: { name: 'a' }, spec: { nodeName: 'n', source: { persistentVolumeName: 'pv' } }, status: { attached: false, attachError: { message: 'timed out' } } }, undefined, volumeAttachmentDefinition.type));
  expect(failed.attachError).toBe('timed out');
  const resolve = (ref: { kind: string }) => ({ page: ref.kind, params: {} });
  expect(field('volume').display(failed, resolve)).toEqual({ kind: 'ref', text: 'pv', to: { page: 'PersistentVolume', params: {} } });
  expect(field('node').display(failed, resolve)).toEqual({ kind: 'ref', text: 'n', to: { page: 'Node', params: {} } });
  expect(field('attached').display(volumeAttachmentRow(hostRecord({ metadata: { name: 'a' } }, undefined, volumeAttachmentDefinition.type))).kind).toBe('none');
});

it('gives the attacher, the volume and the node set widths: left to take what is left they shrink to their headers', () => {
  const widths = volumeAttachmentDefinition.columns.filter(({ id }) => ['attacher', 'volume', 'node'].includes(id)).map(({ id, fit, width }) => [id, fit, width]);
  expect(widths).toEqual([['attacher', 'fixed', 160], ['volume', 'fixed', 200], ['node', 'fixed', 180]]);
});
