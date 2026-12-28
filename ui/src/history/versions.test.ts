import { describe, expect, it } from 'vitest';

import { momentText } from './format';
import { at, versionOf } from './testing';
import { comparisonOf, entriesOf, factRows, labelRows, rowsOf, type RowsInput } from './versions';
import { HISTORY } from './words';

// The versions of one object as the list draws them: where each sits, what it is called, what it says changed, and what is said of the time nobody observed.

const T1 = at('2026-12-02T10:00:00Z');
const GAP_FROM = at('2026-12-02T20:00:00Z');
const GAP_TO = at('2026-12-03T09:00:00Z');
const T3 = at('2026-12-04T10:00:00Z');
const START = at('2026-12-01T00:00:00Z');

/** Newest first: a restart, a version found after a gap, and the first. */
const V1 = versionOf({ from: T1, to: GAP_TO, toGap: GAP_FROM, endReason: 'changed', attributes: { phase: 'Pending', restarts: 0 } });
const V2 = versionOf({ from: GAP_TO, fromGap: GAP_FROM, to: T3, endReason: 'changed', labels: { app: 'web' }, attributes: { phase: 'Running', restarts: 0 } });
const V3 = versionOf({ from: T3, labels: { app: 'web', tier: 'frontend' }, attributes: { phase: 'Running', restarts: 1 } });

const input = (over: Partial<RowsInput> = {}): RowsInput => ({ versions: [V3, V2, V1], gaps: [], historyStart: START, complete: true, sensitive: false, ...over });

const kindsOf = (rows: ReturnType<typeof rowsOf>['rows']): string[] => rows.map((row) => row.kind);

describe('the rows of the list', () => {
  it('are newest first, with a version found after a gap sitting just above the gap and the gap above the older version, and the start of the history last', () => {
    const { rows } = rowsOf(input());

    expect(kindsOf(rows)).toEqual(['change', 'change', 'gap', 'change', 'start']);
    expect(rows[2]).toMatchObject({ kind: 'gap', span: { from: GAP_FROM, to: GAP_TO } });
    expect(rows[4]).toMatchObject({ kind: 'start', at: START });
    expect(rows[4]).toEqual({ kind: 'start', id: 'start', at: START });
  });

  it('has one row for a stretch that the coverage and a version both name, with ends a moment apart, and keeps the version above it', () => {
    // The coverage says when the population was seen again; the version, when the host noticed the change a few milliseconds before.
    const seenAgain = String(BigInt(GAP_TO) + 5_000n);

    const { rows } = rowsOf(input({ gaps: [{ from: GAP_FROM, to: seenAgain }] }));

    expect(kindsOf(rows)).toEqual(['change', 'change', 'gap', 'change', 'start']);
    expect(rows[2]).toMatchObject({ kind: 'gap', span: { from: GAP_FROM, to: seenAgain } });
  });

  it('gives a version found after a gap no time of its own, only the stretch it must have begun in, and gives a seen one its time', () => {
    const [newest, found] = rowsOf(input()).rows;

    expect(newest).toMatchObject({ kind: 'change', at: T3 });
    expect(found).toMatchObject({ kind: 'change', between: { from: GAP_FROM, to: GAP_TO } });
    expect(found).not.toHaveProperty('at');
  });

  it('calls a version by what happened in it, in the words of the plugin, and says what changed in chips', () => {
    const [restart, running, first] = rowsOf(input()).rows.filter((row) => row.kind === 'change');

    expect(restart).toMatchObject({ title: HISTORY.titles.restarted, change: 'updated' });
    expect(restart).toMatchObject({ chips: expect.arrayContaining([{ text: 'Restarts 0 \u2192 1', tone: 'changed' }, { text: '+ tier=frontend', tone: 'added' }]) as unknown });
    expect(running).toMatchObject({ title: 'Running', chips: expect.arrayContaining([{ text: 'Phase Pending \u2192 Running', tone: 'changed' }, { text: '+ app=web', tone: 'added' }]) as unknown });
    // The oldest version of a history that is all loaded is the first thing it saw, never "created": the object may be older than the history.
    expect(first).toMatchObject({ title: 'Pending', change: 'first-seen', chips: [{ text: 'Phase Pending', tone: 'info' }, { text: 'Restarts 0', tone: 'info' }] });
  });

  it('names a scale, a change of ready replicas, an image and the labels when that is all that changed', () => {
    const before = versionOf({ from: T1, to: GAP_TO, endReason: 'changed', labels: { a: '1' }, attributes: { desiredReplicas: 2, readyReplicas: 2, primaryImage: 'web:1' } });
    const scaled = versionOf({ from: GAP_TO, to: T3, endReason: 'changed', labels: { a: '1' }, attributes: { desiredReplicas: 3, readyReplicas: 2, primaryImage: 'web:1' } });
    const ready = versionOf({ from: T3, to: at('2026-12-05T10:00:00Z'), endReason: 'changed', labels: { a: '1' }, attributes: { desiredReplicas: 3, readyReplicas: 3, primaryImage: 'web:1' } });
    const image = versionOf({ from: at('2026-12-05T10:00:00Z'), to: at('2026-12-06T10:00:00Z'), endReason: 'changed', labels: { a: '1' }, attributes: { desiredReplicas: 3, readyReplicas: 3, primaryImage: 'web:2' } });
    const labelled = versionOf({ from: at('2026-12-06T10:00:00Z'), labels: { a: '2' }, attributes: { desiredReplicas: 3, readyReplicas: 3, primaryImage: 'web:2' } });

    const titles = rowsOf(input({ versions: [labelled, image, ready, scaled, before] })).rows.flatMap((row) => (row.kind === 'change' ? [row.title] : []));

    expect(titles).toEqual([HISTORY.titles.labels, HISTORY.titles.image, HISTORY.titles.ready('3'), HISTORY.titles.scaled('3'), HISTORY.titles.recorded]);
  });

  it('says no image changed when only one of two versions holds the image versions, as at the upgrade that added them', () => {
    const images = { images: ['docker.io/library/nginx'] };
    const without = versionOf({ from: T1, to: T3, endReason: 'changed', attributes: images });
    const withThem = versionOf({ from: T3, attributes: { ...images, imageReferences: ['docker.io/library/nginx:1.25'] } });

    for (const versions of [[withThem, without], [{ ...without, from: T3, to: '' }, { ...withThem, from: T1, to: T3 }]]) {
      const [row] = rowsOf(input({ versions })).rows;

      expect(row).toMatchObject({ title: HISTORY.titles.updated });
      expect(row?.kind === 'change' && row.chips).toBeFalsy();
    }
  });

  it('says a label whose value is not recorded as a label, by its key, and never as a label that is gone or empty', () => {
    const was = versionOf({ from: T1, to: T3, endReason: 'changed', withheldLabels: ['owner'] });
    const now = versionOf({ from: T3, withheldLabels: ['owner', 'token'] });

    const [row] = rowsOf(input({ versions: [now, was] })).rows;

    expect(row).toMatchObject({ chips: [{ text: '+ token', tone: 'added' }] });
  });

  it('puts the removal of the object above its last version, at the time it was removed, or says when it must have been', () => {
    const removed = versionOf({ from: T1, to: T3, endReason: 'removed', attributes: { phase: 'Running' } });
    const lost = versionOf({ from: T1, to: GAP_TO, toGap: GAP_FROM, endReason: 'absent', attributes: { phase: 'Running' } });

    const seen = rowsOf(input({ versions: [removed], gaps: [], historyStart: '' })).rows;
    const unseen = rowsOf(input({ versions: [lost], historyStart: '' })).rows;

    expect(seen.map((row) => row.kind === 'change' && row.change)).toEqual(['removed', 'first-seen']);
    expect(seen[0]).toMatchObject({ title: HISTORY.titles.removed, at: T3 });
    expect(unseen[0]).toMatchObject({ change: 'removed', between: { from: GAP_FROM, to: GAP_TO } });
  });

  it('calls the first version of a new object with the name of one that was removed "recreated", and does not compare the two', () => {
    const old = versionOf({ from: T1, to: T3, endReason: 'recreated', incarnation: 'uid-1', attributes: { phase: 'Running' } });
    const fresh = versionOf({ from: T3, incarnation: 'uid-2', attributes: { phase: 'Pending' } });

    const { rows, chosen } = rowsOf(input({ versions: [fresh, old] }));

    expect(rows[0]).toMatchObject({ change: 'created', title: HISTORY.titles.recreated, chips: [{ text: 'Phase Pending', tone: 'info' }] });
    expect(rows.map((row) => row.kind)).not.toContain('removed');
    expect(chosen.get(rows[0]?.id ?? '')?.entry).toMatchObject({ recreated: true, previous: undefined });
  });

  it('claims no first version and no start of the history while older versions remain to be loaded, and leaves out the stretches that belong to them', () => {
    const older = { from: at('2026-12-01T01:00:00Z'), to: at('2026-12-01T02:00:00Z') };

    const partial = rowsOf(input({ complete: false, gaps: [older] })).rows;
    const whole = rowsOf(input({ complete: true, gaps: [older] })).rows;

    expect(kindsOf(partial)).toEqual(['change', 'change', 'gap', 'change']);
    expect(partial[3]).toMatchObject({ change: 'updated' });
    expect(kindsOf(whole)).toEqual(['change', 'change', 'gap', 'change', 'gap', 'start']);
  });

  it('folds a stretch of less than a second at the very start of the history into the start of the history, and draws no row for it', () => {
    const seen = String(BigInt(START) + 354_000n);

    const { rows } = rowsOf(input({ versions: [versionOf({ from: seen, attributes: { phase: 'Running' } })], gaps: [{ from: START, to: seen }] }));

    expect(kindsOf(rows)).toEqual(['change', 'start']);
    expect(rows[1]).toMatchObject({ kind: 'start', at: START, text: HISTORY.startAfterGap('354 ms') });
  });

  it('keeps a stretch at the start of a second or more as a row, exactly as recorded, and says nothing more of the start', () => {
    const seen = String(BigInt(START) + 1_000_000n);

    const { rows } = rowsOf(input({ versions: [versionOf({ from: seen, attributes: { phase: 'Running' } })], gaps: [{ from: START, to: seen }] }));

    expect(kindsOf(rows)).toEqual(['change', 'gap', 'start']);
    expect(rows[1]).toMatchObject({ kind: 'gap', span: { from: START, to: seen } });
    expect(rows[2]).toMatchObject({ kind: 'start', at: START });
    expect(rows[2]).toEqual({ kind: 'start', id: 'start', at: START });
  });

  it('keeps a stretch of less than a second that is not at the start of the history, and one at the start of a list that has more to load', () => {
    const noon = at('2026-12-02T12:00:00Z');
    const middle = { from: noon, to: String(BigInt(noon) + 354_000n) };
    const seen = String(BigInt(START) + 354_000n);

    expect(kindsOf(rowsOf(input({ gaps: [middle] })).rows)).toEqual(['change', 'change', 'gap', 'gap', 'change', 'start']);
    expect(kindsOf(rowsOf(input({ versions: [versionOf({ from: seen, attributes: { phase: 'Running' } })], gaps: [{ from: START, to: seen }], complete: false })).rows)).toEqual(['change']);
  });

  it('draws a kind that records identity and relationships only with no chips and no facts it does not have', () => {
    const [newest] = rowsOf(input({ sensitive: true })).rows;

    expect(newest).toMatchObject({ title: HISTORY.titles.updated });
    expect(newest).not.toHaveProperty('chips', expect.anything() as unknown);
  });

  it('has no rows and no first version for an object with no version', () => {
    expect(rowsOf(input({ versions: [] }))).toMatchObject({ rows: [], first: undefined });
  });
});

describe('what a version recorded', () => {
  it('lists the facts in the plugin\'s words, the ones a person looks for first, and the labels by key, with the ones recorded by name only last', () => {
    const version = versionOf({ from: T1, labels: { b: '2', a: '1' }, withheldLabels: ['token'], attributes: { restarts: 3, phase: 'Running', ready: true, mystery: 'x' } });

    expect(factRows(version)).toEqual([
      { label: 'Phase', value: 'Running', lastKnown: false },
      { label: 'Restarts', value: '3', lastKnown: true },
      { label: 'Ready', value: 'Yes', lastKnown: false },
      { label: 'mystery', value: 'x', lastKnown: false },
    ]);
    expect(labelRows(version)).toEqual([{ key: 'a', value: '1' }, { key: 'b', value: '2' }, { key: 'token', value: undefined }]);
  });

  it('has no facts for a version that recorded none', () => {
    expect(factRows(versionOf({ from: T1 }))).toEqual([]);
  });
});

describe('a state, its role and the times of an object', () => {
  const CREATED = Date.parse('2026-11-30T08:30:48Z');
  const before = versionOf({ from: T1, to: T3, endReason: 'changed', attributes: { status: 'Available', statusRole: 'healthy', createdAt: CREATED, ready: true, desiredReplicas: 2 } });
  const after = versionOf({ from: T3, attributes: { status: 'Progressing', statusRole: 'progress', createdAt: CREATED, ready: false, desiredReplicas: 3, startedAt: CREATED } });
  const created = momentText(String(CREATED * 1000));

  it('are words and a date on a row and in what was recorded', () => {
    const [newest, first] = rowsOf(input({ versions: [after, before] })).rows;

    expect(newest).toMatchObject({ chips: [
      { text: 'Status Available \u2192 Progressing', tone: 'changed' },
      { text: 'Health Healthy \u2192 In progress', tone: 'changed' },
      { text: 'Replicas 2 \u2192 3', tone: 'changed' },
      { text: 'Ready Yes \u2192 No', tone: 'changed' },
      { text: `+ Started ${created}`, tone: 'added' },
    ] });
    expect(first).toMatchObject({ chips: expect.arrayContaining([{ text: `Created ${created}`, tone: 'info' }]) as unknown });
    expect(factRows(before)).toEqual([
      { label: 'Status', value: 'Available', lastKnown: false },
      { label: 'Health', value: 'Healthy', lastKnown: false },
      { label: 'Replicas', value: '2', lastKnown: false },
      { label: 'Ready', value: 'Yes', lastKnown: false },
      { label: 'Created', value: created, lastKnown: false },
    ]);
  });

  it('are the same in the comparison, with a date in the zone that is asked for', () => {
    const comparison = comparisonOf(entriesOf([after, before])[0]!, false, true, 'Asia/Tokyo');
    if (comparison.kind !== 'diff') {
      throw new Error('expected a comparison');
    }

    const [facts] = comparison.groups;
    const tokyo = momentText(String(CREATED * 1000), 'Asia/Tokyo');
    expect(facts?.rows).toMatchObject([
      { key: 'Status', before: { value: 'Available' }, after: { value: 'Progressing' } },
      { key: 'Health', before: { value: 'Healthy' }, after: { value: 'In progress' } },
      { key: 'Replicas', before: { value: 2 }, after: { value: 3 } },
      { key: 'Ready', before: { value: 'Yes' }, after: { value: 'No' } },
      { key: 'Started', status: 'added', after: { value: tokyo } },
    ]);
    expect(facts?.unchanged.items).toMatchObject([{ key: 'Created', value: { value: tokyo } }]);
  });

  it('keeps a state and a phase apart, and a role that it has no word for', () => {
    const version = versionOf({ from: T1, attributes: { status: 'CrashLoopBackOff', phase: 'Running', statusRole: 'new', createdAt: 'soon' } });

    expect(factRows(version).map(({ label, value }) => [label, value])).toEqual([['Status', 'CrashLoopBackOff'], ['Health', 'new'], ['Phase', 'Running'], ['Created', 'soon']]);
  });
});

describe('what changed against the version before', () => {
  const entry = (index: number) => entriesOf([V3, V2, V1])[index] ?? (() => { throw new Error('no such entry'); })();

  it('compares the facts and the labels, with what did not change counted', () => {
    const comparison = comparisonOf(entry(0), false, true);

    if (comparison.kind !== 'diff') {
      throw new Error('expected a comparison');
    }

    const [facts, labels] = comparison.groups;
    // The version before began in a gap: no time is drawn for it, because none is known.
    expect(comparison.before).toMatchObject({ label: HISTORY.diff.before, state: 'present' });
    expect(comparison.before.at).toBeUndefined();
    expect(comparison.after).toMatchObject({ label: HISTORY.diff.after, at: T3 });
    expect(facts).toMatchObject({ id: 'facts', title: HISTORY.diff.facts, rows: [{ key: 'Restarts', status: 'changed' }], counts: { changed: 1, added: 0, removed: 0 } });
    expect(facts?.unchanged.count).toBe(1);
    expect(labels).toMatchObject({ id: 'labels', rows: [{ key: 'tier', status: 'added' }], unchanged: { count: 1 } });
  });

  it('gives every row of a version found after a gap the stretch as its note, and the end of the comparison the stretch and no time', () => {
    const comparison = comparisonOf(entry(1), false, true);

    if (comparison.kind !== 'diff') {
      throw new Error('expected a comparison');
    }

    const note = HISTORY.diff.unknownWhen(momentText(GAP_FROM), momentText(GAP_TO));
    expect(comparison.after.at).toBeUndefined();
    expect(comparison.after.between).toEqual({ from: GAP_FROM, to: GAP_TO });
    expect(comparison.groups.flatMap((group) => group.rows).length).toBeGreaterThan(0);
    for (const row of comparison.groups.flatMap((group) => group.rows)) {
      expect(row.note).toBe(note);
    }
  });

  it('compares a label whose value is not recorded as a label, and says "recorded by name only" and never equal, empty or removed', () => {
    const before = versionOf({ from: T1, to: T3, endReason: 'changed', labels: { app: 'web' }, withheldLabels: ['owner', 'gone'] });
    const after = versionOf({ from: T3, labels: { app: 'web' }, withheldLabels: ['owner', 'new'] });

    const comparison = comparisonOf(entriesOf([after, before])[0] ?? entry(0), false, true);

    if (comparison.kind !== 'diff') {
      throw new Error('expected a comparison');
    }

    const labels = comparison.groups[1];
    expect(labels?.rows).toEqual([
      { id: 'label:new', key: 'new', code: true, status: 'added', after: { kind: 'unknown', reason: HISTORY.diff.nameOnly, glyph: 'lock' } },
      { id: 'label:gone', key: 'gone', code: true, status: 'removed', before: { kind: 'unknown', reason: HISTORY.diff.nameOnly, glyph: 'lock' } },
    ]);
    expect(labels?.unchanged.items).toEqual(expect.arrayContaining([{ key: 'owner', code: true, value: { kind: 'unknown', reason: HISTORY.diff.nameOnly, glyph: 'lock' } }]) as unknown);
  });

  it('is no comparison for the first version of a whole history, for one whose older versions are not loaded, for a new object, or for a kind that records identity only', () => {
    expect(comparisonOf(entry(2), false, true)).toEqual({ kind: 'none', why: 'first' });
    expect(comparisonOf(entry(2), false, false)).toEqual({ kind: 'none', why: 'older' });
    expect(comparisonOf(entry(0), true, true)).toEqual({ kind: 'none', why: 'sensitive' });
    const fresh = versionOf({ from: T3, incarnation: 'uid-2' });
    const old = versionOf({ from: T1, to: T3, endReason: 'recreated' });
    expect(comparisonOf(entriesOf([fresh, old])[0] ?? entry(0), false, true)).toEqual({ kind: 'none', why: 'recreated' });
  });
});
