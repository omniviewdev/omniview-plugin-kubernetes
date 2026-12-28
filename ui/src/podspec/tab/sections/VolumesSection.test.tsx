import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { podSpecOf, type PodSpecDetail } from '../../object';
import { labPod } from '../../testing';
import { volumesModel } from '../../volumes';
import { volumeUseOf } from '../../volumeUse';
import { containerHeaders } from '../containerHeaders';

import { matrixCell, matrixOf, renderSection } from './testing';
import { VolumesSection } from './VolumesSection';

// The volumes of a Pod whose containers share them, as a matrix of the volumes by the containers: for each pair, a mark for each place the container mounts the volume, a lock where it can only read and a pencil where it can write, with no text: a path is wider than the column it would make, so the words of the mark say it.

afterEach(cleanup);

const draw = (spec: PodSpecDetail) => {
  const model = volumeUseOf(spec, 'cv1');
  if (model === undefined) {
    throw new TypeError('no volumes to draw');
  }

  return renderSection(<VolumesSection model={model} containers={containerHeaders({ mode: 'template', spec, labels: {}, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined })} />);
};

const table = () => matrixOf('Volumes mounted by each container');
const marks = (row: string, column: string) => within(matrixCell(table(), row, column)).getAllByRole('img');
const glyphOf = (mark: Element) => mark.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph');

describe('the volumes of the lab\'s Pod', () => {
  const SHOWCASE = podSpecOf(labPod('showcase').spec);

  it('is a row for each volume of the Pod, and a column for each container that mounts one', () => {
    draw(SHOWCASE);
    expect(screen.getByRole('heading', { name: 'Volumes' })).toBeInTheDocument();
    expect(within(table()).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(['config', 'tls', 'www', 'scratch', 'logs', 'data']);
    expect(within(table()).getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Volumes', 'api', 'worker']);
  });

  // The Overview's table of volumes and this matrix say the same facts of the same volumes, and the one model (`volumes.ts`) says both: the rows are its volumes in its order, the count is its count, and the glyph beside a name is the glyph its Type column draws.
  it('is the volumes of the Overview\'s table, in its order and with its count: the one model says both', () => {
    draw(SHOWCASE);
    const overview = volumesModel(SHOWCASE, 'cv1');
    expect(within(table()).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(overview.rows.filter((row) => row.first).map((row) => row.volume));
    const count = screen.getByRole('heading', { name: 'Volumes' }).closest('[data-ov-part="lane"]')?.querySelector('[data-ov-part="count-box"]');
    expect(count).toHaveTextContent(String(overview.count));
  });

  it('has beside the name of each volume the glyph that the Overview\'s Type column draws for its kind', () => {
    draw(SHOWCASE);
    for (const row of volumesModel(SHOWCASE, 'cv1').rows.filter((candidate) => candidate.first)) {
      const head = within(table()).getAllByRole('rowheader').find((candidate) => candidate.textContent === row.volume);
      expect(head?.querySelector(`[data-ov-glyph="${row.mark.icon}"]`), row.volume).not.toBeNull();
    }
  });

  it('says each mount as a glyph that says whether the container can write there, with the path in the words for a screen reader and for the tip and none drawn, so the columns stay as narrow as their marks', () => {
    draw(SHOWCASE);
    const [readOnly] = marks('config', 'api');
    expect(glyphOf(readOnly as Element)).toBe('lock');
    expect(readOnly).toHaveTextContent('');
    expect(readOnly).toHaveAccessibleName('/etc/app, Read only');
    const [writable] = marks('scratch', 'worker');
    expect(glyphOf(writable as Element)).toBe('pencil');
    expect(writable).toHaveTextContent('');
    expect(writable).toHaveAccessibleName('/tmp, Read and write');
  });

  it('says the path inside a volume that a container mounts, in the words of the mount', () => {
    draw(SHOWCASE);
    expect(marks('tls', 'api')[0]).toHaveAccessibleName('/etc/tls/tls.crt, Read only, sub path tls.crt');
  });

  it('has a dash for a volume a container does not mount, named for the pair', () => {
    draw(SHOWCASE);
    expect(marks('config', 'worker')[0]).toHaveAccessibleName('config, worker: none');
  });

  it('has the glyph of the kind of a volume beside its name', () => {
    const { container } = draw(SHOWCASE);
    const row = within(table()).getAllByRole('rowheader').find((head) => head.textContent === 'www');
    expect(row?.querySelector('[data-ov-glyph="folder"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-ov-part="row-header"] [data-ov-glyph]')).toHaveLength(6);
  });
});

describe('the volumes of a Pod that is not the lab\'s', () => {
  it('is a mark for each place a container mounts a volume, and a row of dashes for a volume that nothing mounts', () => {
    draw(
      podSpecOf({
        volumes: [{ name: 'data', emptyDir: {} }, { name: 'unused', emptyDir: {} }],
        containers: [{ name: 'x', volumeMounts: [{ name: 'data', mountPath: '/b' }, { name: 'data', mountPath: '/a', readOnly: true }] }, { name: 'y', volumeMounts: [{ name: 'data', mountPath: '/c' }] }],
      }),
    );
    expect(marks('data', 'x').map((mark) => [glyphOf(mark), mark.getAttribute('aria-label')])).toEqual([['pencil', '/b, Read and write'], ['lock', '/a, Read only']]);
    expect(marks('unused', 'x')[0]).toHaveAccessibleName('unused, x: none');
    expect(marks('unused', 'y')[0]).toHaveAccessibleName('unused, y: none');
  });
});
