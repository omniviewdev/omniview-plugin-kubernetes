import { describe, expect, it } from 'vitest';

import { admit, documentOf, EMPTY, layoutFrom, markMigrated, type TableV1 } from './table';

// What the table of all the connections kept before the host kept the columns of every table (`table.v1`), which is read once to be moved: what a stored value may be before anything reads it or writes over it, what the one operation on it makes
// of it, and what the choices it holds make of a layout of the kit's table.

const ready = (value: unknown): TableV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the document was not read: ${admitted.why}`);
  }

  return admitted.document;
};

describe('what the store holds', () => {
  it('reads the first choice of each column and keeps all that it cannot read where it was: an entry with no choice, no id, a repeated one, one that is not an object, and the members it does not know; a later version, and what is not the shape of this one, are not read', () => {
    const stored = [{ id: 'tags', hidden: false, width: 120 }, { id: 'tags', hidden: true }, { id: 'later', hidden: true }, { id: 'region' }, { hidden: true }, 'broken', null];
    const read = ready({ version: 1, columns: stored, kept: { deep: 1 } });
    expect([...read.hidden]).toEqual([['tags', false], ['later', true]]);
    expect(read.migrated).toBe(false);
    expect(documentOf(read)).toEqual({ version: 1, columns: stored, kept: { deep: 1 } });
    expect(admit(undefined)).toEqual({ kind: 'ready', document: EMPTY });
    expect(admit({ version: 2, columns: 'garbage' })).toEqual({ kind: 'unreadable', why: 'newer' });
    for (const value of [null, [], 'text', {}, { version: 0, columns: [] }, { version: 1, columns: null }, { version: 1, columns: {} }]) {
      expect(admit(value)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }
  });

  it('says it was moved in a member of its own and changes nothing else: every entry and every member it does not know stay as they were, and it is said once', () => {
    const start = ready({ version: 1, columns: [{ id: 'later', hidden: true, width: 90 }, { id: 'tags', hidden: false }, 'broken'], kept: true });
    const done = markMigrated(start);
    if (typeof done === 'string') {
      throw new Error(done);
    }

    expect(done.migrated).toBe(true);
    expect(documentOf(done)).toEqual({ version: 1, columns: [{ id: 'later', hidden: true, width: 90 }, { id: 'tags', hidden: false }, 'broken'], kept: true, migrated: true });
    expect(ready(documentOf(done)).migrated).toBe(true);
    expect(markMigrated(done)).toBe(done);
    // Anything but `true` is not a mark.
    expect(ready({ version: 1, columns: [], migrated: 'yes' }).migrated).toBe(false);
  });
});

describe('what the choices make of a layout of the table', () => {
  it('names the columns the picker offered that were chosen, in the table\'s own order whatever the order of the choices, and the ones that were hidden; a column with no choice is left out, so that it has the default its column declares', () => {
    expect(layoutFrom(new Map([['opened', false], ['tags', false], ['region', true]]))).toEqual({ order: ['region', 'tags', 'opened'], hidden: ['region'] });
    expect(layoutFrom(new Map([['status', true], ['version', true], ['region', true]]))).toEqual({ order: ['status', 'version', 'region'], hidden: ['status', 'version', 'region'] });
    expect(layoutFrom(new Map([['pinned', false]]))).toEqual({ order: ['pinned'] });
  });

  it('leaves out the connection and its buttons, which were never the person\'s to choose, and every column a later build wrote; with no choice left it is no layout', () => {
    expect(layoutFrom(new Map([['name', true], ['actions', true], ['later', false], ['platform', true]]))).toEqual({ order: ['platform'], hidden: ['platform'] });
    expect(layoutFrom(new Map([['name', true], ['actions', true], ['later', false]]))).toBeUndefined();
    expect(layoutFrom(new Map())).toBeUndefined();
  });
});
