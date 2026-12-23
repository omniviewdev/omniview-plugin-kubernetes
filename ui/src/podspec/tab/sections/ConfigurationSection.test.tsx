import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { configurationOf } from '../../configuration';
import { podSpecOf, type PodSpecDetail } from '../../object';
import { labPod } from '../../testing';
import { containerHeaders } from '../containerHeaders';

import { ConfigurationSection } from './ConfigurationSection';
import { matrixCell, matrixOf, renderSection, resolve } from './testing';

// The objects the containers of a Pod read, as a matrix of the objects by the containers: for each pair, a mark for each way the container reads the object (the environment by name and with every key, a mount, a Secret the Pod pulls its images with), each a
// glyph with its words. A name of an object is a link to its page.

afterEach(cleanup);

const draw = (spec: PodSpecDetail) =>
  renderSection(<ConfigurationSection model={configurationOf(spec, 'cv1')} containers={containerHeaders({ mode: 'template', spec, labels: {}, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined })} resolve={resolve} />);

const table = () => matrixOf('Objects read by each container');
const marks = (row: string, column: string) => within(matrixCell(table(), row, column)).getAllByRole('img');
const glyphOf = (mark: Element) => mark.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph');

describe('the objects the lab\'s Pod reads', () => {
  const SHOWCASE = podSpecOf(labPod('showcase').spec);

  it('is a row for each ConfigMap and each Secret a container reads, and a column for each container that reads one', () => {
    draw(SHOWCASE);
    expect(within(table()).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(['app-config', 'app-settings', 'flags', 'absent-secret', 'api-tls', 'app-db']);
    expect(within(table()).getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Objects', 'migrate', 'api']);
  });

  it('says how a container reads an object in a mark for each way, a glyph and its words: the environment by name, with every key, and a mount', () => {
    draw(SHOWCASE);
    expect(marks('flags', 'api').map((mark) => [glyphOf(mark), mark.getAttribute('aria-label')])).toEqual([
      ['square-terminal', 'Read by 1 variable'],
      ['select-all', 'All keys as variables, prefix FLAG_'],
    ]);
    expect(marks('app-config', 'api').map((mark) => [glyphOf(mark), mark.getAttribute('aria-label')])).toEqual([
      ['select-all', 'All keys as variables'],
      ['folder', 'Mounted at /etc/app'],
    ]);
    expect(marks('api-tls', 'api').map((mark) => [glyphOf(mark), mark.getAttribute('aria-label')])).toEqual([['folder', 'Mounted at /etc/tls/tls.crt']]);
  });

  it('counts the variables beside the glyph of the environment, and says an object that may be missing', () => {
    draw(SHOWCASE);
    const [env] = marks('app-db', 'api');
    expect(env).toHaveAccessibleName('Read by 2 variables');
    expect(env).toHaveTextContent('2');
    expect(marks('absent-secret', 'api')[0]).toHaveAccessibleName('All keys as variables, optional');
  });

  it('has a dash where a container does not read an object, named for the pair', () => {
    draw(SHOWCASE);
    expect(marks('app-config', 'migrate')[0]).toHaveAccessibleName('app-config, migrate: none');
    expect(marks('app-db', 'migrate')[0]).toHaveAccessibleName('Read by 1 variable');
  });

  it('has the name of each object as a link to its page', () => {
    draw(SHOWCASE);
    expect(within(table()).getByRole('link', { name: 'app-config' })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(within(table()).getByRole('link', { name: 'app-db' })).toHaveAttribute('href', '#/secret?namespace=cv1&name=app-db');
  });
});

describe('the objects of a Pod that is not the lab\'s', () => {
  it('is, for the Secret a Pod pulls its images with, the same mark in the column of every container', () => {
    draw(podSpecOf({ imagePullSecrets: [{ name: 'registry' }], initContainers: [{ name: 'i' }], containers: [{ name: 'a' }, { name: 'b' }] }));
    for (const container of ['i', 'a', 'b']) {
      const [pull] = marks('registry', container);
      expect(glyphOf(pull as Element)).toBe('download');
      expect(pull).toHaveAccessibleName('Pull secret');
    }
  });

  it('is nothing when no container reads an object', () => {
    const { container } = draw(podSpecOf({ containers: [{ name: 'a', env: [{ name: 'X', value: '1' }] }] }));
    expect(container).toBeEmptyDOMElement();
  });

  it('has a section that says Configuration, and no more than the matrix in it', () => {
    draw(podSpecOf({ containers: [{ name: 'a', envFrom: [{ configMapRef: { name: 'app' } }] }] }));
    expect(screen.getByRole('heading', { name: 'Configuration' })).toBeInTheDocument();
    expect(within(table()).getAllByRole('row')).toHaveLength(2);
  });
});
