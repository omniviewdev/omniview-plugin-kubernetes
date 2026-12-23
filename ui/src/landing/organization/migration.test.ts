import { describe, expect, it } from 'vitest';

import { isObject } from '../../kinds/object';

import { admit, dismiss, documentOf, EMPTY, operations, recorded, type MigrationV1, type Operation } from './migration';

// The record of the import (`migration.ts`): how it is read, what its operations make of it, and that they return what they do not know as it was. No page, no host.

const ready = (value: unknown): MigrationV1 => {
  const admitted = admit(value);
  if (admitted.kind !== 'ready') {
    throw new Error(`the record was not read: ${admitted.why}`);
  }

  return admitted.document;
};
const why = (value: unknown) => {
  const admitted = admit(value);
  return admitted.kind === 'unreadable' ? admitted.why : 'ready';
};
const made = (operation: Operation, current: MigrationV1): MigrationV1 => {
  const next = operation(current);
  if (typeof next === 'string') {
    throw new Error(next);
  }

  return next;
};

describe('the import record', () => {
  it('reads by shape: nothing stored is an empty record, a later version is newer, anything that is not this version\'s shape is malformed, and what it does not know is carried', () => {
    expect(documentOf(ready(undefined))).toEqual({ version: 1, imported: {} });
    const stored = { version: 1, dismissed: true, at: 5, later: [1], imported: { connections: { a: ['pin', 'tags'] }, folders: { f: 'g' } } };
    const held = ready(stored);
    expect([held.dismissed, held.done, held.marks.get('a')]).toEqual([true, true, ['pin', 'tags']]);
    expect(documentOf(held)).toEqual(stored);
    const bad = [null, 'x', 7, [], {}, { version: 1, imported: [] }, { version: 1, imported: { connections: [] } }, { version: 1, imported: { connections: { a: 'pin' } } }];
    expect([{ version: 2, imported: 7 }, ...bad].map(why)).toEqual(['newer', ...bad.map(() => 'malformed')]);
  });

  it('records a mark for an old id once, with when it is given and none when it is not (the record is then not done), and nothing for what has it: an old id that is `__proto__` is a key like another', () => {
    const first = made(recorded([['pin', ['a', '__proto__', 'a']]], 9), EMPTY);
    const connections: unknown = first.imported.connections;
    expect([first.marks.get('a'), first.marks.get('__proto__'), first.carried.at]).toEqual([['pin'], ['pin'], 9]);
    expect([isObject(connections) && Object.hasOwn(connections, '__proto__'), Object.getPrototypeOf(connections) === Object.prototype]).toEqual([true, true]);
    expect(ready(JSON.parse(JSON.stringify(documentOf(first)))).marks.get('__proto__')).toEqual(['pin']);
    expect(recorded([['pin', ['a', '__proto__']]], 10)(first)).toBe(first);
    const more = made(recorded([['tags', ['a', 'b']], ['pin', ['a']], ['note', ['b', 'b']]], 11), first);
    expect([more.marks.get('a'), more.marks.get('b'), more.carried.at]).toEqual([['pin', 'tags'], ['tags', 'note'], 11]);
    expect([made(recorded([['recent', ['a']]]), EMPTY).done, made(recorded([['recent', ['a']]]), more).carried.at]).toEqual([false, 11]);
  });

  it('returns every member it does not know, at the depth it was found, through every operation there is', () => {
    const stored = { version: 1, later: { deep: [[1, { a: null }]] }, imported: { folders: { f1: 'g1' }, views: ['v1'], connections: { a: ['pin', 'future'] } } };
    const connections = (list: Record<string, unknown>) => ({ ...stored, imported: { ...stored.imported, connections: list } });
    const cases: Record<string, ReadonlyArray<readonly [Operation, unknown]>> = {
      dismiss: [[dismiss, { ...stored, dismissed: true }]],
      recorded: [
        [recorded([['pin', ['b']]], 7), { ...connections({ a: ['pin', 'future'], b: ['pin'] }), at: 7 }],
        [recorded([['tags', ['a']], ['note', ['a', 'b']]], 8), { ...connections({ a: ['pin', 'future', 'tags', 'note'], b: ['note'] }), at: 8 }],
      ],
    };
    // An operation added to `operations` is added here: this test is what holds it to returning what it does not know.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(operations).sort());
    for (const samples of Object.values(cases)) {
      for (const [operation, written] of samples) {
        expect(JSON.parse(JSON.stringify(documentOf(made(operation, ready(stored)))))).toStrictEqual(written);
      }
    }
    const closed = made(dismiss, ready(stored));
    expect([closed.dismissed, dismiss(closed) === closed]).toEqual([true, true]);
  });
});
