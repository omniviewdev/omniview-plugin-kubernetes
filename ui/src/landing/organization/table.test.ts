import { describe, expect, it } from 'vitest';

import { choicesIn, layoutFrom, saysNothing } from './table';

// What the table of all the connections kept before the host kept the columns of every table (`table.v1`), which is only READ, to be carried over: what a stored value says of the columns the person chose, and what those choices make of a layout of the
// kit's table. Nothing writes the document any more.

describe('what the store holds', () => {
  it('reads the first choice of each column and leaves out all that it cannot read: an entry with no choice, no id, a repeated one and one that is not an object, and the members it does not know', () => {
    const stored = [{ id: 'tags', hidden: false, width: 120 }, { id: 'tags', hidden: true }, { id: 'later', hidden: true }, { id: 'region' }, { hidden: true }, 'broken', null];
    expect([...choicesIn({ version: 1, columns: stored, kept: { deep: 1 } })]).toEqual([['tags', false], ['later', true]]);
  });

  it('reads no choice from a document it does not read: nothing stored, a later version (which is never interpreted), and what is not the shape of this one', () => {
    expect([...choicesIn(undefined)]).toEqual([]);
    expect([...choicesIn({ version: 2, columns: [{ id: 'tags', hidden: false }] })]).toEqual([]);
    for (const value of [null, [], 'text', {}, { version: 0, columns: [] }, { version: 1, columns: null }, { version: 1, columns: {} }]) {
      expect([...choicesIn(value)]).toEqual([]);
    }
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

describe('a layout that says nothing', () => {
  it('is one with no column in its order, none hidden and no width: the host takes such a list out of its document', () => {
    for (const layout of [{}, { order: [] }, { hidden: [], widths: {} }, { order: undefined, hidden: undefined, widths: undefined }]) {
      expect(saysNothing(layout)).toBe(true);
    }

    for (const layout of [{ order: ['name'] }, { hidden: ['tags'] }, { widths: { tags: 120 } }, { order: ['name'], hidden: [], widths: {} }]) {
      expect(saysNothing(layout)).toBe(false);
    }
  });
});
