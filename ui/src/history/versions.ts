import { diffRecords, MICROS, parseInstant, type DiffCell, type DiffCounts, type DiffEnd, type DiffGroup, type DiffRecord, type DiffRow, type DiffUnchangedItem, type DiffValue, type HistoryChip, type HistoryRow } from '@omniviewdev/kit';
import type { GraphGap, GraphVersion } from '@omniviewdev/runtime/ui/v2';

import { momentText } from './format';
import { FACT_ORDER, HISTORY, LAST_KNOWN, factValue, factWord } from './words';

// The versions of one object as the History tab draws them: the rows of the kit's list (a version, the stretches in which nothing was observed, the object's removal, the start of the history), what each version says in the plugin's own
// words, and what changed against the version before it. The host's answer is newest first and so are the rows. Time that nobody observed is kept in its place and said: a version found after a gap has no time of its own (`between`),
// and a change across a gap is never given one. Pure: nothing reads a clock or the host.

type Change = Extract<HistoryRow, { readonly kind: 'change' }>;

/** A version and what the page needs of its neighbours. */
export type Entry = {
  readonly version: GraphVersion;
  /** The version before it, of the same object: none for the oldest one loaded, and none for the first of an object that was removed and made again. */
  readonly previous: GraphVersion | undefined;
  /** This is the first version of an object with the name of one that was removed. */
  readonly recreated: boolean;
  /** No older version is loaded: it is the first the history holds, or the next page has not been asked for. */
  readonly oldest: boolean;
};

/** What a row of the list stands for: a version, or the removal of the object that its last version ended with. */
export type Chosen = { readonly kind: 'version' | 'removed'; readonly entry: Entry };

export type Rows = {
  readonly rows: readonly HistoryRow[];
  /** What each version row and each removal row stands for, by the row's id. */
  readonly chosen: ReadonlyMap<string, Chosen>;
  /** The newest version's row: the one chosen until the person chooses another. */
  readonly first: string | undefined;
};

export type RowsInput = {
  /** Newest first, as the host answers. */
  readonly versions: readonly GraphVersion[];
  /** The stretches nobody observed, from the coverage of the object's population. */
  readonly gaps: readonly GraphGap[];
  /** The instant the history begins at: empty when it is not known. */
  readonly historyStart: string;
  /** Every version is loaded: there is no next page. */
  readonly complete: boolean;
  /** The kind records identity and relationships only: its versions have no labels and no facts to say. */
  readonly sensitive: boolean;
};

/**
 * The facts a version recorded: what the host kept as its projection, a flat object of the facts the plugin follows, or none. The host's contract is a JSON object or null, so anything else is no facts: this is the one place the shape
 * is asserted, and every other function reads the facts through it.
 */
export function factsOf(version: GraphVersion): Readonly<Record<string, unknown>> {
  const { attributes } = version;
  return typeof attributes === 'object' && attributes !== null && !Array.isArray(attributes) ? (attributes as Readonly<Record<string, unknown>>) : {};
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const rank = (name: string): number => {
  const at = FACT_ORDER.indexOf(name);
  return at < 0 ? FACT_ORDER.length : at;
};

/** The names of the facts of the records given, once each: what a person looks for first, then the rest by name. */
export const factNames = (...records: ReadonlyArray<Readonly<Record<string, unknown>>>): readonly string[] => [...new Set(records.flatMap((entry) => Object.keys(entry)))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

const versionId = (version: GraphVersion): string => `v:${version.incarnation}:${version.from}`;
const removedId = (version: GraphVersion): string => `removed:${version.incarnation}:${version.to}`;
const gapId = (gap: GraphGap): string => `gap:${gap.from}:${gap.to}`;

/** The versions with their neighbours. A version whose incarnation differs from the one before it is the first of a new object. */
export function entriesOf(versions: readonly GraphVersion[]): readonly Entry[] {
  return versions.map((version, at) => {
    const older = versions[at + 1];
    const recreated = older !== undefined && older.incarnation !== version.incarnation;
    return { version, previous: recreated ? undefined : older, recreated, oldest: older === undefined };
  });
}

// ---- Labels ----

/** A label of one version: its value, or that the history holds the key and not the value. */
type Label = { readonly kind: 'value'; readonly value: string } | { readonly kind: 'withheld' };

type LabelChange = { readonly key: string; readonly status: 'added' | 'removed' | 'changed'; readonly before: Label | undefined; readonly after: Label | undefined };

const labelOf = (version: GraphVersion, key: string): Label | undefined => {
  const value = version.labels[key];
  if (value !== undefined) {
    return { kind: 'value', value };
  }

  return version.withheldLabels.includes(key) ? { kind: 'withheld' } : undefined;
};

const sameLabel = (a: Label, b: Label): boolean => (a.kind === 'withheld' ? b.kind === 'withheld' : b.kind === 'value' && a.value === b.value);

const STATUS_ORDER = { changed: 0, added: 1, removed: 2 } as const;

/** What changed in the labels between two versions, and the labels that did not: changed first, then added, then removed, each by key. A label of which the history holds only the key is a label, and is compared as one. */
function labelsAgainst(before: GraphVersion, after: GraphVersion): { readonly changes: readonly LabelChange[]; readonly same: ReadonlyArray<{ readonly key: string; readonly label: Label }> } {
  const keys = [...new Set([...Object.keys(before.labels), ...before.withheldLabels, ...Object.keys(after.labels), ...after.withheldLabels])].sort();
  const changes: LabelChange[] = [];
  const unchanged: Array<{ readonly key: string; readonly label: Label }> = [];
  for (const key of keys) {
    const was = labelOf(before, key);
    const is = labelOf(after, key);
    if (was === undefined && is !== undefined) {
      changes.push({ key, status: 'added', before: undefined, after: is });
    } else if (was !== undefined && is === undefined) {
      changes.push({ key, status: 'removed', before: was, after: undefined });
    } else if (was !== undefined && is !== undefined) {
      if (sameLabel(was, is)) {
        unchanged.push({ key, label: is });
      } else {
        changes.push({ key, status: 'changed', before: was, after: is });
      }
    }
  }

  return { changes: changes.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]), same: unchanged };
}

const labelText = (label: Label): string => (label.kind === 'value' ? label.value : '');

// ---- What a row says ----

const toneOfFact = (name: string, value: unknown): HistoryChip['tone'] => (name === 'phase' && (value === 'Failed' || value === 'Unknown') ? 'removed' : 'changed');

/** The image versions are compared only between two versions that both hold them: versions recorded before the plugin kept them, or with a list too long to keep, say nothing of a change. */
const sameImageVersions = (was: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): boolean => was.imageReferences === undefined || now.imageReferences === undefined || same(was.imageReferences, now.imageReferences);

/** The words on a row for what changed: a fact against the one before it, then the labels. At most what the list draws is read by a person; the rest is in the detail. */
function chipsOf({ version, previous, recreated }: Entry, sensitive: boolean): readonly HistoryChip[] {
  if (sensitive) {
    return [];
  }

  const now = factsOf(version);
  const chips: HistoryChip[] = [];
  if (previous === undefined || recreated) {
    // The first thing the history saw of the object: what it was like, as facts.
    for (const name of factNames(now)) {
      if (name !== 'images' && name !== 'image') {
        chips.push({ text: `${factWord(name)} ${factValue(name, now[name])}`, tone: 'info' });
      }
    }

    return chips;
  }

  const was = factsOf(previous);
  for (const name of factNames(was, now)) {
    const before = was[name];
    const after = now[name];
    if (same(before, after) || (name === 'imageReferences' && sameImageVersions(was, now))) {
      continue;
    }

    if (before === undefined) {
      chips.push({ text: `+ ${factWord(name)} ${factValue(name, after)}`, tone: 'added' });
    } else if (after === undefined) {
      chips.push({ text: `\u2212 ${factWord(name)}`, tone: 'removed' });
    } else {
      chips.push({ text: `${factWord(name)} ${factValue(name, before)} \u2192 ${factValue(name, after)}`, tone: toneOfFact(name, after) });
    }
  }

  for (const { key, status, before, after } of labelsAgainst(previous, version).changes) {
    const was = before === undefined ? '' : labelText(before);
    const is = after === undefined ? '' : labelText(after);
    if (status === 'added') {
      chips.push({ text: is === '' ? `+ ${key}` : `+ ${key}=${is}`, tone: 'added' });
    } else if (status === 'removed') {
      chips.push({ text: was === '' ? `\u2212 ${key}` : `\u2212 ${key}=${was}`, tone: 'removed' });
    } else {
      chips.push({ text: `${key} ${was === '' ? '' : `${was} `}\u2192${is === '' ? '' : ` ${is}`}`, tone: 'changed' });
    }
  }

  return chips;
}

const grew = (before: unknown, after: unknown): boolean => typeof before === 'number' && typeof after === 'number' && after > before;

/** What the version is called in one phrase: what the person would say happened. */
function titleOf({ version, previous, recreated }: Entry, sensitive: boolean): string {
  if (recreated) {
    return HISTORY.titles.recreated;
  }

  const now = factsOf(version);
  if (previous === undefined) {
    return !sensitive && typeof now.phase === 'string' ? now.phase : HISTORY.titles.recorded;
  }

  if (sensitive) {
    return HISTORY.titles.updated;
  }

  const was = factsOf(previous);
  if (grew(was.restarts, now.restarts)) {
    return HISTORY.titles.restarted;
  }

  if (!same(was.phase, now.phase) && typeof now.phase === 'string') {
    return now.phase;
  }

  if (!same(was.desiredReplicas, now.desiredReplicas) && typeof now.desiredReplicas === 'number') {
    return HISTORY.titles.scaled(String(now.desiredReplicas));
  }

  if (!same(was.readyReplicas, now.readyReplicas) && typeof now.readyReplicas === 'number') {
    return HISTORY.titles.ready(String(now.readyReplicas));
  }

  if (!same(was.primaryImage, now.primaryImage) || !same(was.images, now.images) || !sameImageVersions(was, now)) {
    return HISTORY.titles.image;
  }

  return labelsAgainst(previous, version).changes.length > 0 ? HISTORY.titles.labels : HISTORY.titles.updated;
}

const timeOf = (known: string, gap: string): { readonly at: string } | { readonly between: { readonly from: string; readonly to: string } } => (gap === '' ? { at: known } : { between: { from: gap, to: known } });

function versionRow(entry: Entry, sensitive: boolean, complete: boolean): Change {
  const { version, recreated, oldest } = entry;
  const chips = chipsOf(entry, sensitive);
  return {
    kind: 'change',
    id: versionId(version),
    ...timeOf(version.from, version.fromGap),
    change: recreated ? 'created' : oldest && complete ? 'first-seen' : 'updated',
    title: titleOf(entry, sensitive),
    chips: chips.length === 0 ? undefined : chips,
  };
}

const removedRow = (version: GraphVersion): Change => ({ kind: 'change', id: removedId(version), ...timeOf(version.to, version.toGap), change: 'removed', title: HISTORY.titles.removed });

/** Whether the version ended because the object is gone: removed, or not there when the population was listed again. */
const endedByRemoval = (version: GraphVersion): boolean => version.to !== '' && (version.endReason === 'removed' || version.endReason === 'absent');

/**
 * The stretches nobody observed: the ones the coverage names and the ones a version began or ended in. A stretch is named by where it began, which the coverage and a version that began or ended in it both say alike, while the ends the two
 * give may differ by a moment (the coverage says when the population was seen again, the version when the host noticed the change): the coverage's word is kept, and the stretch is one row.
 */
function gapsOf(versions: readonly GraphVersion[], known: readonly GraphGap[]): readonly GraphGap[] {
  const found = new Map<string, GraphGap>();
  const note = (gap: GraphGap): void => {
    if (!found.has(gap.from)) {
      found.set(gap.from, gap);
    }
  };
  known.forEach(note);
  for (const version of versions) {
    if (version.fromGap !== '') {
      note({ from: version.fromGap, to: version.from });
    }

    if (version.toGap !== '' && version.to !== '') {
      note({ from: version.toGap, to: version.to });
    }
  }

  return [...found.values()];
}

type Placed = { readonly key: bigint; readonly rank: number; readonly row: HistoryRow };

/** A stretch at the very start of the history that is shorter than this is the time the first listing took, not a stretch of its own: the start of the history says it, and no row does. */
const START_GAP_UNDER = MICROS.second;

/**
 * The rows of the list, newest first. A row sits by when it happened, as far as that is known: a version found after a gap sits just above the gap it was found after, and the gap above the older version, so nothing is given a time it
 * does not have. A removal sits above the version it ended. The start of the history is the oldest row, and only when every version is loaded: a list that has more to load does not claim the history starts where it stops.
 */
export function rowsOf({ versions, gaps, historyStart, complete, sensitive }: RowsInput): Rows {
  const entries = entriesOf(versions);
  const chosen = new Map<string, Chosen>();
  const placed: Placed[] = [];
  for (const entry of entries) {
    const { version } = entry;
    chosen.set(versionId(version), { kind: 'version', entry });
    placed.push({ key: parseInstant(version.from) ?? 0n, rank: 1, row: versionRow(entry, sensitive, complete) });
    if (endedByRemoval(version)) {
      chosen.set(removedId(version), { kind: 'removed', entry });
      placed.push({ key: parseInstant(version.to) ?? 0n, rank: 0, row: removedRow(version) });
    }
  }

  const floor = parseInstant(versions[versions.length - 1]?.from ?? '') ?? 0n;
  const start = parseInstant(historyStart);
  let leading: bigint | undefined;
  if (entries.length > 0) {
    for (const gap of gapsOf(versions, gaps)) {
      const from = parseInstant(gap.from) ?? 0n;
      const end = parseInstant(gap.to) ?? 0n;
      if (complete && start !== undefined && from <= start && end - from < START_GAP_UNDER) {
        leading = end - from;
        continue;
      }

      // A stretch older than the oldest version loaded belongs to a page that is not here yet.
      if (complete || end > floor) {
        // It sits by where it began: a version found after it began later, so it is above the stretch, and the older version below.
        placed.push({ key: from, rank: 2, row: { kind: 'gap', id: gapId(gap), span: { from: gap.from, to: gap.to }, reason: '' } });
      }
    }
  }

  placed.sort((a, b) => (a.key === b.key ? a.rank - b.rank : a.key > b.key ? -1 : 1));
  const rows: HistoryRow[] = placed.map((entry) => entry.row);
  if (complete && historyStart !== '' && entries.length > 0) {
    rows.push({ kind: 'start', id: 'start', at: historyStart, text: leading === undefined ? undefined : HISTORY.startAfterGap(`${Math.max(1, Number(leading / MICROS.millisecond))} ms`) });
  }

  const newest = entries[0];
  return { rows, chosen, first: newest === undefined ? undefined : versionId(newest.version) };
}

// ---- What a version recorded ----

export type FactRow = { readonly label: string; readonly value: string; /** The value is the one the version began with, not the one it ended with. */ readonly lastKnown: boolean };

/** The facts a version recorded, in the plugin's words. */
export const factRows = (version: GraphVersion): readonly FactRow[] => {
  const facts = factsOf(version);
  return factNames(facts).map((name) => ({ label: factWord(name), value: factValue(name, facts[name]), lastKnown: Object.hasOwn(LAST_KNOWN, name) }));
};

export type LabelRow = { readonly key: string; /** `undefined`: the history holds the key and not the value. */ readonly value: string | undefined };

/** The labels a version had: the ones whose values are held, then the ones recorded by name only, each by key. */
export const labelRows = (version: GraphVersion): readonly LabelRow[] => [
  ...Object.entries(version.labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ key, value })),
  ...[...version.withheldLabels].sort().map((key) => ({ key, value: undefined })),
];

// ---- What changed against the version before ----

export type Comparison =
  | { readonly kind: 'none'; readonly why: 'first' | 'older' | 'recreated' | 'sensitive' }
  | { readonly kind: 'diff'; readonly before: DiffEnd; readonly after: DiffEnd; readonly groups: readonly DiffGroup[] };

const isDiffValue = (value: unknown): value is DiffValue => {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isDiffValue);
  }

  return typeof value === 'object' && Object.values(value).every(isDiffValue);
};

/** The facts of a version as the kit compares them: by the plugin's word for each, with its value as the facts of the version say it. A list is compared item by item, and a number stays one: the kit draws the text of a number in quotes. */
function factRecord(version: GraphVersion, timeZone: string | undefined): DiffRecord {
  const facts = factsOf(version);
  const record: Record<string, DiffValue> = {};
  for (const name of factNames(facts)) {
    const value = facts[name];
    if (isDiffValue(value)) {
      const said = factValue(name, value, timeZone);
      record[factWord(name)] = typeof value === 'object' || said === String(value) ? value : said;
    }
  }

  return record;
}

const cellOf = (label: Label): DiffCell => (label.kind === 'value' ? { kind: 'value', value: label.value } : { kind: 'unknown', reason: HISTORY.diff.nameOnly, glyph: 'lock' });

function labelRowOf({ key, status, before, after }: LabelChange): DiffRow {
  const id = `label:${key}`;
  if (status === 'added' && after !== undefined) {
    return { id, key, code: true, status, after: cellOf(after) };
  }

  if (status === 'removed' && before !== undefined) {
    return { id, key, code: true, status, before: cellOf(before) };
  }

  return { id, key, code: true, status: 'changed', before: cellOf(before ?? { kind: 'withheld' }), after: cellOf(after ?? { kind: 'withheld' }) };
}

function labelGroup(previous: GraphVersion, version: GraphVersion): DiffGroup {
  const { changes, same: unchanged } = labelsAgainst(previous, version);
  const counts: DiffCounts = {
    added: changes.filter((change) => change.status === 'added').length,
    removed: changes.filter((change) => change.status === 'removed').length,
    changed: changes.filter((change) => change.status === 'changed').length,
  };
  const items: DiffUnchangedItem[] = unchanged.map(({ key, label }) => ({ key, code: true, value: cellOf(label) }));
  return { id: 'labels', title: HISTORY.diff.labels, rows: changes.map(labelRowOf), unchanged: { count: unchanged.length, items }, counts };
}

/** When a version began, as an end of the comparison: its time, or, for one found after a gap, the stretch it began in, and never a time it does not have. */
const endOf = ({ from, fromGap }: GraphVersion): Pick<DiffEnd, 'at' | 'between'> => (fromGap === '' ? { at: from } : { between: { from: fromGap, to: from } });

/** What this version changed against the one before it, as the kit's comparison. A version found after a gap says that when it changed is not known, on every row. */
export function comparisonOf({ version, previous, recreated, oldest }: Entry, sensitive: boolean, complete: boolean, timeZone?: string): Comparison {
  if (sensitive) {
    return { kind: 'none', why: 'sensitive' };
  }

  if (recreated) {
    return { kind: 'none', why: 'recreated' };
  }

  if (previous === undefined) {
    return { kind: 'none', why: oldest && complete ? 'first' : 'older' };
  }

  const note = version.fromGap === '' ? undefined : HISTORY.diff.unknownWhen(momentText(version.fromGap, timeZone), momentText(version.from, timeZone));
  const facts = diffRecords(factRecord(previous, timeZone), factRecord(version, timeZone));
  const groups: readonly DiffGroup[] = [{ id: 'facts', title: HISTORY.diff.facts, ...facts }, labelGroup(previous, version)].map((group) => (note === undefined ? group : { ...group, rows: group.rows.map((row): DiffRow => ({ ...row, note })) }));
  return {
    kind: 'diff',
    before: { label: HISTORY.diff.before, ...endOf(previous), state: 'present' },
    after: { label: HISTORY.diff.after, ...endOf(version), state: 'present' },
    groups,
  };
}
