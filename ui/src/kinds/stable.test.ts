import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import type { KindRow } from './definition';
import { sameData, sameEvidence, stableRows } from './stable';
import { hostRecord } from './testing';

type Row = KindRow & { readonly phase: string; readonly containers: ReadonlyArray<{ readonly name: string; readonly ready: boolean }> };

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

/** The record a row is made from: what the row says, and the labels it does not. */
const record = (name: string, uid: string, labels: Record<string, string> = {}, revision?: string): HostRecord => {
  const made = hostRecord({ metadata: { name, namespace: 'checkout', labels }, status: { phase: 'Running' } }, `row:${name}`);
  made.record.reference.incarnation = uid;
  if (revision !== undefined) made.record.sourceRevision = revision;
  return made;
};

/** A publication: the rows and the records they are made from, in the same order. */
const publication = (members: ReadonlyArray<readonly [Row, HostRecord]>) => ({ rows: members.map(([made]) => made), records: members.map(([, source]) => source) });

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

describe('sameEvidence', () => {
  it('says that a record is the evidence of itself, and of another that says the same', () => {
    const first = record('a', 'u1', { app: 'one' });

    expect(sameEvidence(first, first)).toBe(true);
    expect(sameEvidence(first, record('a', 'u1', { app: 'one' }))).toBe(true);
  });

  it('says that a record that changed in what a row does not say, or is another object, is other evidence', () => {
    const first = record('a', 'u1', { app: 'one' });

    expect(sameEvidence(first, record('a', 'u1', { app: 'two' }))).toBe(false);
    expect(sameEvidence(first, record('a', 'u2', { app: 'one' }))).toBe(false);
    expect(sameEvidence(first, { ...record('a', 'u1', { app: 'one' }), targetId: 'another-target' })).toBe(false);
  });

  it('takes the source revision for the version of the object: the same revision is the same evidence, and another revision is not', () => {
    // Revisions that are said are not compared with the bodies: a version of an object is one.
    expect(sameEvidence(record('a', 'u1', { app: 'one' }, 'native:1'), record('a', 'u1', { app: 'one' }, 'native:1'))).toBe(true);
    expect(sameEvidence(record('a', 'u1', { app: 'one' }, 'native:1'), record('a', 'u1', { app: 'one' }, 'native:2'))).toBe(false);
    // A record that says none is compared by what it holds.
    expect(sameEvidence(record('a', 'u1', { app: 'one' }), record('a', 'u1', { app: 'one' }, 'native:2'))).toBe(true);
    expect(sameEvidence(record('a', 'u1', { app: 'one' }), record('a', 'u1', { app: 'two' }, 'native:2'))).toBe(false);
  });
});

describe('stableRows', () => {
  it('hands over the rows of a publication that follows no other as they are, and the same array for the same array', () => {
    const first = publication([[row('a', 'u1'), record('a', 'u1')], [row('b', 'u2'), record('b', 'u2')]]);

    const stable = stableRows(first.rows, first.records);

    expect(stable).toBe(first.rows);
    expect(stableRows(first.rows, first.records)).toBe(stable);
  });

  it('keeps the row of the publication before for a member whose row and record say the same, and takes a new row for one that changed in either, or is another object', () => {
    const before = publication([
      [row('a', 'u1'), record('a', 'u1', { app: 'one' })],
      [row('b', 'u2'), record('b', 'u2')],
      [row('c', 'u3'), record('c', 'u3')],
      [row('d', 'u4'), record('d', 'u4', { app: 'one' })],
    ]);

    const next = publication([
      [row('a', 'u1'), record('a', 'u1', { app: 'one' }, 'native:1')],
      [row('b', 'u2-other'), record('b', 'u2-other')],
      [row('c', 'u3', 'Failed'), record('c', 'u3')],
      [row('d', 'u4'), record('d', 'u4', { app: 'two' }, 'native:2')],
      [row('e', 'u5'), record('e', 'u5')],
    ]);
    const stable = stableRows(next.rows, next.records, before);

    expect(stable[0]).toBe(before.rows[0]);
    expect(stable.slice(1)).toEqual(next.rows.slice(1));
    expect(stable[1]).toBe(next.rows[1]);
    expect(stable[2]).toBe(next.rows[2]);
    // The row says the same and the record does not: the labels are what a filter and the facts of the row read, and the row that stands for the member reads the record it was made from.
    expect(stable[3]).toBe(next.rows[3]);
    expect(stable[4]).toBe(next.rows[4]);
  });

  it('compares nothing when no publication goes before it: a change is no hand-over, and the rows it carries are the rows of the records that changed', () => {
    const before = publication([[row('a', 'u1'), record('a', 'u1')]]);
    stableRows(before.rows, before.records);
    const change = publication([[row('a', 'u1'), record('a', 'u1')]]);

    expect(stableRows(change.rows, change.records)).toBe(change.rows);
  });

  it('keeps the row of the hand-over through the publications that follow it, as the rows they carry are the rows it stood for', () => {
    const before = publication([[row('a', 'u1'), record('a', 'u1')], [row('b', 'u2'), record('b', 'u2')]]);
    const snapshot = publication([[row('a', 'u1'), record('a', 'u1')], [row('b', 'u2'), record('b', 'u2')]]);
    stableRows(snapshot.rows, snapshot.records, before);

    // A member changes: the rows of the others are those the snapshot made, which stood for the rows before it.
    const change = publication([[snapshot.rows[0]!, snapshot.records[0]!], [row('b', 'u2', 'Failed'), record('b', 'u2')]]);
    const stable = stableRows(change.rows, change.records);

    expect(stable[0]).toBe(before.rows[0]);
    expect(stable[1]).toBe(change.rows[1]);
  });

  it('lets a row go when its member is no more, and finds it again as a new row at the next hand-over', () => {
    const before = publication([[row('a', 'u1'), record('a', 'u1')], [row('b', 'u2'), record('b', 'u2')]]);
    const without = publication([[row('b', 'u2'), record('b', 'u2')]]);
    const second = stableRows(without.rows, without.records, before);

    const returned = publication([[row('a', 'u1'), record('a', 'u1')], [row('b', 'u2'), record('b', 'u2')]]);
    const stable = stableRows(returned.rows, returned.records, { rows: second, records: without.records });

    expect(stable[0]).toBe(returned.rows[0]);
    expect(stable[1]).toBe(before.rows[1]);
  });
});
