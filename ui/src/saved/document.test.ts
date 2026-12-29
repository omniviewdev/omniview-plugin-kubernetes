import { describe, expect, it } from 'vitest';

import { bytesOf, readDocument, readRecordDocument } from './document';

// What a stored value is read as, whoever keeps it: by its shape, with no limit.

describe.each([
  { read: readDocument, held: ['a', 7, null] as unknown, none: [] as unknown, wrong: [{}, 'a', 7, true, null] },
  { read: readRecordDocument, held: { a: 1, b: null } as unknown, none: {} as unknown, wrong: [[], 'a', 7, true, null] },
])('$read.name', ({ read, held, none, wrong }) => {
  it('hands on what is under the member as it was, item by item, and carries every other member but the version', () => {
    const later = { deep: [{ x: 1 }] };
    expect(read({ version: 1, items: held, later }, 'items', 1)).toEqual({ kind: 'document', held, carried: { later } });
    expect(read({ version: 1, later }, 'items', 1)).toEqual({ kind: 'document', held: none, carried: { later } });
    expect(read(undefined, 'items', 1)).toEqual({ kind: 'empty' });
  });

  it('does not interpret a later version, whatever else it says, nor what is not the shape of this one', () => {
    for (const value of [{ version: 2, items: held }, { version: 99, items: 'garbage' }]) {
      expect(read(value, 'items', 1)).toEqual({ kind: 'unreadable', why: 'newer' });
    }

    for (const value of [null, [], 'text', 7, {}, { items: held }, { version: '1' }, { version: 0 }, { version: 1.5 }, ...wrong.map((items) => ({ version: 1, items }))]) {
      expect(read(value, 'items', 1)).toEqual({ kind: 'unreadable', why: 'malformed' });
    }
  });
});

describe('bytesOf', () => {
  it('counts the bytes of the JSON text, not its characters', () => {
    expect([bytesOf({}), bytesOf('a'), bytesOf('€'), bytesOf('"')]).toEqual([2, 3, 5, 4]);
  });
});
