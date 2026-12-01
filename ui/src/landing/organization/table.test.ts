import { describe, expect, it } from 'vitest';

import { allColumns } from '../collection';

import { bytesOf } from './schema';
import { admit, documentOf, EMPTY, forget, layoutOf, setHidden, type Operation, type TableV1 } from './table';

// The person's choice of columns (`table.v1`): what a stored value may be before anything draws it or writes over it, what the operations make of it, what a layout makes of the table's columns, and the size of the most this build writes.

const ready = (value: unknown): TableV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.document;
};
const made = (operation: Operation, current: TableV1): TableV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};
const catalog = allColumns({ plugin: 'kubernetes', menu: 'menu', open: () => undefined });
const shown = (choices: ReadonlyArray<readonly [string, boolean]> = [], sorted = 'name') => layoutOf(catalog, new Map(choices), sorted).columns.map((column) => column.id);
const DEFAULT = ['name', 'status', 'version', 'region', 'actions'];

describe('what the store holds', () => {
  it('reads the first choice of each column and keeps all that it cannot read where it was: an entry with no choice, no id, a repeated one, one that is not an object, and the members it does not know; a later version, and what is not the shape of this one, are never read', () => {
    const stored = [{ id: 'tags', hidden: false, width: 120 }, { id: 'tags', hidden: true }, { id: 'later', hidden: true }, { id: 'region' }, { hidden: true }, 'broken', null];
    const read = ready({ version: 1, columns: stored, kept: { deep: 1 } });
    expect([...read.hidden]).toEqual([['tags', false], ['later', true]]);
    expect(documentOf(read)).toEqual({ version: 1, columns: stored, kept: { deep: 1 } });
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
    expect(admit({ version: 2, columns: 'garbage' })).toEqual({ kind: 'unreadable', why: 'newer' });
    for (const value of [null, [], 'text', {}, { version: 0, columns: [] }, { version: 1, columns: null }, { version: 1, columns: {} }]) {
      expect(admit(value)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }
  });

  it('writes the choice into the entry of the column as it is now, with every member that entry has, and into a new entry after the others when there is none; a choice already made changes nothing, and forgetting takes out the choices of the columns it is given and no other entry', () => {
    const start = ready({ version: 1, columns: [{ id: 'later', hidden: true, width: 90 }, { id: 'tags', hidden: false, width: 120 }, 'broken'], kept: true });
    const next = made(setHidden('tags', true), made(setHidden('region', true), start));
    expect(documentOf(next)).toEqual({ version: 1, columns: [{ id: 'later', hidden: true, width: 90 }, { id: 'tags', hidden: true, width: 120 }, 'broken', { id: 'region', hidden: true }], kept: true });
    expect(setHidden('region', true)(next)).toBe(next);
    expect(documentOf(made(forget(['tags', 'region', 'platform']), next))).toEqual({ version: 1, columns: [{ id: 'later', hidden: true, width: 90 }, 'broken'], kept: true });
    expect(forget(['platform'])(next)).toBe(next);
  });

  it('writes at most one entry for each column this build has, under 300 bytes when every one says `hidden: false`, the longest', () => {
    const everyone = layoutOf(catalog, new Map(), 'name').offered.map((column) => column.id);
    const worst = everyone.reduce((current, id) => made(setHidden(id, false), current), EMPTY);
    expect(worst.stored).toHaveLength(everyone.length);
    expect(bytesOf(documentOf(worst))).toBeLessThan(300);
  });
});

describe('what the choices make of the table\'s columns', () => {
  it('starts with the mock\'s four and the buttons, shows what is chosen in the table\'s own order whatever the order of the choices, and has the connection and the buttons whatever is said of them; a column with no choice, one this build does not have and one that agrees with its default change nothing', () => {
    expect(shown()).toEqual(DEFAULT);
    expect(shown([['opened', false], ['tags', false], ['region', true]])).toEqual(['name', 'status', 'version', 'tags', 'opened', 'actions']);
    expect(shown([['status', true], ['version', true], ['region', true]])).toEqual(['name', 'actions']);
    expect(shown([['name', true], ['actions', true], ['later', false], ['platform', true], ['region', false]])).toEqual(DEFAULT);
    expect(shown([['status', true], ['version', true]], 'status')).toEqual(['name', 'status', 'region', 'actions']);
    expect(layoutOf(catalog, new Map(), 'name').custom).toBe(false);
    expect(layoutOf(catalog, new Map([['region', false], ['tags', true]]), 'name').custom).toBe(false);
    expect(layoutOf(catalog, new Map([['region', true]]), 'name').custom).toBe(true);
    expect(layoutOf(catalog, new Map([['tags', false]]), 'name').custom).toBe(true);
  });
});
