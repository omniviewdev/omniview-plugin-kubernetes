import { describe, expect, it } from 'vitest';

import { column, type KindDefinition } from './definition';
import { listDefinition } from './list';
import { podDefinition } from './pods/definition';
import type { PodRow } from './pods/row';

import { detailTarget } from './index';

// The Columns chooser lists the columns the definition says exist; the list shows the ones it does not hide by default. A column the definition hides is passed to the table, not dropped from it.

const withColumns = (...columns: KindDefinition<PodRow>['columns']): KindDefinition<PodRow> => ({
  ...podDefinition,
  columns,
});

describe('list columns', () => {
  it('passes a defaultHidden column to the table, marked defaultHidden, in the definition order', () => {
    const list = listDefinition(
      withColumns(
        column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
        column('ready', 'Ready', 'fixed', 59, 'right', 'ratio'),
        column('node', 'Node', 'fixed', 180, 'left', 'text', { defaultHidden: true }),
        column('age', 'Age', 'fixed', 59, 'left', 'time'),
      ),
      detailTarget,
    );

    expect(list.columns.map((c) => [c.id, c.defaultHidden])).toEqual([
      ['name', undefined],
      ['namespace', undefined],
      ['ready', undefined],
      ['node', true],
      ['cpu', undefined],
      ['memory', undefined],
      ['age', undefined],
    ]);
  });

  it('says required for a required column, and nothing for the others', () => {
    const list = listDefinition(
      withColumns(
        column('name', 'Name', 'id', 160, 'left', 'text'),
        column('ready', 'Ready', 'fixed', 59, 'right', 'ratio', { required: true }),
        column('age', 'Age', 'fixed', 59, 'left', 'time'),
      ),
      detailTarget,
    );

    expect(list.columns.map((c) => [c.id, c.required])).toEqual([
      ['name', undefined],
      ['namespace', undefined],
      ['ready', true],
      ['cpu', undefined],
      ['memory', undefined],
      ['age', undefined],
    ]);
  });

  it('keeps the sort, width and cell of a hidden column, so that showing it needs nothing more', () => {
    const ip = listDefinition(podDefinition, detailTarget).columns.find(({ id }) => id === 'ip');

    expect(ip).toMatchObject({ header: 'IP', fit: 'fixed', width: 144, defaultHidden: true, sortKind: 'text' });
    expect(typeof ip?.sortKey).toBe('function');
    expect(typeof ip?.cell).toBe('function');
  });
});

describe('Pods list columns', () => {
  const list = listDefinition(podDefinition, detailTarget);

  it('shows Ready, Status, Restarts and Age with the identity and Namespace, and puts the rest in the chooser', () => {
    expect(list.columns.filter((c) => c.defaultHidden !== true).map((c) => c.id)).toEqual([
      'name',
      'namespace',
      'ready',
      'status',
      'restarts',
      'cpu',
      'memory',
      'age',
    ]);
    expect(list.columns.filter((c) => c.defaultHidden === true).map((c) => c.id)).toEqual([
      'node',
      'ip',
      'containers',
      'controlledBy',
      'qos',
    ]);
  });

  it('cannot hide the identity column', () => {
    expect(list.columns[0]).toMatchObject({ id: 'name', required: true });
  });
});
