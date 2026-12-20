import { describe, expect, it } from 'vitest';

import type { KindRow } from './definition';
import { sameData, stableRows } from './stable';

type Row = KindRow & { readonly phase: string; readonly containers: ReadonlyArray<{ readonly name: string; readonly ready: boolean }> };

let owners = 0;
/** An owner of its own, so that no test meets the rows another handed over. */
const owner = () => `stable-rows-${String(++owners)}`;

const row = (name: string, uid: string, phase = 'Running', ready = true): Row => ({
  key: `row:${name}`,
  resourceReference: { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/pods', scope: [{ dimension: 'namespace', value: 'checkout' }], id: name }, incarnation: uid },
  name,
  namespace: 'checkout',
  nameTail: 0,
  createdAt: 1,
  phase,
  containers: [{ name: 'main', ready }],
});

describe('sameData', () => {
  it('says that plain data is the same when every field is, to any depth', () => {
    expect(sameData(row('a', 'u1'), row('a', 'u1'))).toBe(true);
    expect(sameData(row('a', 'u1'), row('a', 'u2'))).toBe(false);
    expect(sameData(row('a', 'u1'), row('a', 'u1', 'Failed'))).toBe(false);
    expect(sameData(row('a', 'u1'), row('a', 'u1', 'Running', false))).toBe(false);
  });

  it('tells a field that is absent from one that is undefined, and an array from an object', () => {
    expect(sameData({ a: undefined }, {})).toBe(false);
    expect(sameData({}, { a: undefined })).toBe(false);
    expect(sameData([], {})).toBe(false);
    expect(sameData([1, 2], [1, 2])).toBe(true);
    expect(sameData([1, 2], [1, 2, 3])).toBe(false);
  });

  it('says that what is not plain data is the same only as itself', () => {
    const run = () => undefined;
    class Mark {
      readonly at: number;
      constructor(at: number) {
        this.at = at;
      }
    }
    expect(sameData(run, run)).toBe(true);
    expect(sameData(() => undefined, () => undefined)).toBe(false);
    expect(sameData(new Mark(1), new Mark(1))).toBe(false);
    const mark = new Mark(1);
    expect(sameData({ mark }, { mark })).toBe(true);
  });
});

describe('stableRows', () => {
  it('hands over the rows of the first publication as they are', () => {
    const first = [row('a', 'u1'), row('b', 'u2')];

    expect(stableRows(owner(), first)).toBe(first);
  });

  it('keeps the row of an earlier publication for a row that says the same, and takes a new row for one that changed or is another object', () => {
    const name = owner();
    const first = [row('a', 'u1'), row('b', 'u2'), row('c', 'u3')];
    stableRows(name, first);

    const next = [row('a', 'u1'), row('b', 'u2-other'), row('c', 'u3', 'Failed'), row('d', 'u4')];
    const stable = stableRows(name, next);

    expect(stable[0]).toBe(first[0]);
    expect(stable[1]).toBe(next[1]);
    expect(stable[2]).toBe(next[2]);
    expect(stable[3]).toBe(next[3]);
    expect(stable.map((member) => member.name)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives the rows it was given when none of them stood for an earlier one, and the same array for the same array', () => {
    const name = owner();
    stableRows(name, [row('a', 'u1')]);
    const changed = [row('a', 'u1', 'Failed')];

    const stable = stableRows(name, changed);

    expect(stable).toBe(changed);
    expect(stableRows(name, changed)).toBe(stable);
  });

  it('keeps the row of the first publication through the ones that follow, as the rows they carry are the same objects', () => {
    const name = owner();
    const first = [row('a', 'u1'), row('b', 'u2')];
    stableRows(name, first);
    const second = [row('a', 'u1'), row('b', 'u2')];
    stableRows(name, second);

    // A member changes, and the rows of the others are those of the second publication, which stood for the first.
    const third = [second[0]!, row('b', 'u2', 'Failed')];
    const stable = stableRows(name, third);

    expect(stable[0]).toBe(first[0]);
    expect(stable[1]).toBe(third[1]);
    // And a publication of rows that all stand for the first still gives its objects.
    const fourth = [second[0]!, third[1]!];
    expect(stableRows(name, fourth)[0]).toBe(first[0]);
  });

  it('compares a list with its own earlier publication and no other: another list is no earlier publication', () => {
    const one = owner();
    const other = owner();
    const first = [row('a', 'u1')];
    stableRows(one, first);

    const second = [row('a', 'u1')];

    expect(stableRows(other, second)).toBe(second);
    expect(stableRows(one, [row('a', 'u1')])[0]).toBe(first[0]);
  });

  it('lets a row go when its member is no more, and finds it again as a new row', () => {
    const name = owner();
    const first = [row('a', 'u1'), row('b', 'u2')];
    stableRows(name, first);
    const second = [row('b', 'u2')];
    stableRows(name, second);

    const returned = [row('a', 'u1'), row('b', 'u2')];
    const stable = stableRows(name, returned);

    expect(stable[0]).toBe(returned[0]);
    expect(stable[1]).toBe(first[1]);
  });
});
