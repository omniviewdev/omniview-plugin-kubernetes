import type { TileVisual, VisualSource } from '@omniviewdev/kit';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answerObjects, choose, layOutTables, matrixOf, podSubject, renderTab, templateOf, within } from './testing';

// What a container looks like is the window's to say, not the page's: the store resolves the visual of each container (the logo of its image's project, a rule a person wrote) under the key of the part it is of, and every place the tab draws a container asks it
// the same question. A container of a Pod and a container of the template of a workload are both parts, so a template's containers wear what a Pod's do, in the list, in the header and in the names of the matrices.
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

beforeEach(() => {
  answerObjects();
});

afterEach(cleanup);

const GRAFANA = '/_/visuals/grafana.png';
const DEPLOYMENT = '/_/visuals/deployment.png';

/** The window's store, holding what a test says it holds. */
const storeOf = (held: Readonly<Record<string, TileVisual>>): VisualSource => ({ get: (key) => held[key], subscribe: () => () => undefined });
const image = (src: string): TileVisual => ({ src, mode: 'image' });

const logos = (within_: HTMLElement): readonly string[] => [...within_.querySelectorAll('img')].map((picture) => picture.getAttribute('src') ?? '');

const deployment = (addressKey: string | undefined) =>
  templateOf(
    {
      containers: [
        { name: 'grafana', image: 'docker.io/grafana/grafana:13.3.0', envFrom: [{ configMapRef: { name: 'app-config' } }] },
        { name: 'sidecar', image: 'quay.io/kiwigrid/k8s-sidecar:2.14.3', envFrom: [{ configMapRef: { name: 'app-config' } }] },
      ],
      initContainers: [{ name: 'migrate', image: 'docker.io/grafana/grafana:13.3.0' }],
    },
    {},
    {},
    addressKey,
  );

describe('the glyph of a container of a Pod', () => {
  const held = { 'res:address:lab#container/api': image(GRAFANA) };

  it('is the visual the store holds for it, in the list and in the header', () => {
    renderTab(podSubject('showcase', 'address:lab'), { visuals: storeOf(held) });
    expect(logos(screen.getByRole('tab', { name: /: api, / }))).toEqual([GRAFANA]);
    expect(logos(screen.getByRole('tab', { name: /: worker, / }))).toEqual([]);
    expect(logos(screen.getByRole('group', { name: 'api container' }))).toEqual([GRAFANA]);
  });
});

describe('the glyph of a container of a template', () => {
  const held = {
    'res:address:deploy#container/grafana': image(GRAFANA),
    'res:address:deploy#initContainer/migrate': image(GRAFANA),
    'res:address:deploy': image(DEPLOYMENT),
  };

  it('is the visual the store holds for the part of the workload, in the list and in the header, the same as the container of a Pod', () => {
    renderTab(deployment('address:deploy'), { visuals: storeOf(held) });
    choose(/: grafana/);
    expect(logos(screen.getByRole('tab', { name: /: grafana/ }))).toEqual([GRAFANA]);
    expect(logos(screen.getByRole('tab', { name: /: migrate/ }))).toEqual([GRAFANA]);
    expect(logos(screen.getByRole('tab', { name: /: sidecar/ }))).toEqual([]);
    expect(logos(screen.getByRole('group', { name: 'grafana container' }))).toEqual([GRAFANA]);
    choose(/: sidecar/);
    expect(logos(screen.getByRole('group', { name: 'sidecar container' }))).toEqual([]);
  });

  it('is the visual of the workload itself for the template entry, which stands for the workload\'s Pods', () => {
    renderTab(deployment('address:deploy'), { visuals: storeOf(held) });
    expect(logos(screen.getByRole('tab', { name: /^Template/ }))).toEqual([DEPLOYMENT]);
  });

  it('is the visual the store holds in the names of the rows and the columns of the matrices of the template', () => {
    renderTab(deployment('address:deploy'), { visuals: storeOf(held) });
    choose(/^Template/);
    const security = within(matrixOf('Controls of each container'));
    expect(logos(security.getByRole('rowheader', { name: 'grafana' }))).toEqual([GRAFANA]);
    expect(logos(security.getByRole('rowheader', { name: 'sidecar' }))).toEqual([]);
    const configuration = within(matrixOf('Objects read by each container'));
    expect(logos(configuration.getByRole('columnheader', { name: 'grafana' }))).toEqual([GRAFANA]);
  });

  it('is the generic container until the page has read the workload and the store knows its address', () => {
    renderTab(deployment(undefined), { visuals: storeOf(held) });
    expect(logos(screen.getByRole('tab', { name: /: grafana/ }))).toEqual([]);
    expect(logos(screen.getByRole('tab', { name: /^Template/ }))).toEqual([]);
  });
});
