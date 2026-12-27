import type { Cell, TagItem } from '@omniviewdev/kit';
import type { DetailKvRow, DetailKvSection, DetailListRow, DetailListSection, DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import type { PodSpecModel } from '../../podspec/model';
import type { Resolve } from '../definition';
import type { KindStatus } from '../status';

import type { ConditionRow } from './conditions';
import type { TagModel } from './metadata';

// What the page of ONE object says of it, as plain data: the shape of the mock's `overview(record)` (MOCK k8s-resource-definitions.js: `{ state, facts, sections }`, without the mock's summary line; K59). A kind's
// definition answers it for the record of an object (`KindDetail.overview`), and the ONE generic page hands it to the host (`view.tsx`), knowing no kind. It is a pure function of the record and carries no clock: a
// moment is an instant (an `age` cell), which the host keeps current. The sections a kind adds are the contract's own (`DetailSection`) and their rows are cells of the vocabulary `omniview.cell/v1`, which the host
// checks and draws. A section that has nothing to say is empty, and the page does not draw it.

/** An object another object refers to: its kind as the API spells it (`CronJob`), its name and, for a kind that lives in a namespace, its namespace. */
export type ObjectRef = {
  /** The API group (empty for the core group), where the reference says it: another group can have a kind of the same name. */
  readonly group?: string | undefined;
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string | undefined;
};

export type KindOverview = {
  /** The header's chip: the platform's word and its role, from the same table as the lists. The kind says none when the object does not say its state. */
  readonly state: KindStatus | undefined;
  /** Epoch milliseconds: what the header's age counts from. */
  readonly createdAt: number | undefined;
  /** The rows of the Details card. */
  readonly details: readonly DetailKvRow[];
  /** What the kind adds beside Details, in the order given (a section's `priority` orders it in its column). */
  readonly sections?: readonly DetailSection[] | undefined;
  readonly conditions: readonly ConditionRow[];
  readonly labels: readonly TagModel[];
  readonly annotations: readonly TagModel[];
  /** The tables of the Pod template of a workload (`spec.template.spec`): its containers and its volumes, which the page draws as a Pod's page draws its own (`../../podspec/`). Absent for a kind that makes no Pods. */
  readonly template?: PodSpecModel | undefined;
};

type FactOptions = { readonly wide?: true };

const wideOf = (wide: true | undefined): { readonly wide?: true } => (wide === true ? { wide } : {});

/** A row of text: `mono` for an address or an identifier, `tip` for the whole when the text is a short form of it. Nothing for text that is missing or empty. */
export function textFact(id: string, label: string, text: string | undefined, { mono, tip, wide }: FactOptions & { readonly mono?: true; readonly tip?: string } = {}): DetailKvRow | undefined {
  if (text === undefined || text === '') {
    return undefined;
  }

  return { id, label, cell: { kind: 'text', text, ...(mono === true ? { mono } : {}), ...(tip === undefined ? {} : { tip }) }, ...wideOf(wide) };
}

/** `app=""`, which says the key holds an empty value: a key too long for the 128 units a tag's text keeps is shortened first, so that the host's clip does not take the mark. */
const emptyValued = (key: string): string => `${key.length + 3 > 128 ? `${key.slice(0, 124)}\u2026` : key}=""`;

/** A row of chips (a selector). Nothing for none. */
export function tagsFact(id: string, label: string, items: readonly TagItem[], { wide }: FactOptions = {}): DetailKvRow | undefined {
  return items.length === 0
    ? undefined
    : { id, label, cell: { kind: 'tags', items: items.map(({ key, value }) => (value === undefined ? { text: key } : value === '' ? { text: emptyValued(key) } : { text: key, value })) }, ...wideOf(wide) };
}

/**
 * A row that names another object. `text` is what it is drawn with: the kind and the name (`CronJob nightly`) unless given. `resolve` says where the object's page is: the cell is a link when it answers, and plain text when it
 * has none or is not given. Nothing for an object that is not named.
 */
export function refFact(id: string, label: string, ref: ObjectRef | undefined, { text, wide, resolve }: FactOptions & { readonly text?: string; readonly resolve?: Resolve | undefined } = {}): DetailKvRow | undefined {
  if (ref === undefined) {
    return undefined;
  }

  const to = resolve?.(ref);
  return { id, label, cell: { kind: 'ref', text: text ?? `${ref.kind} ${ref.name}`, ...(to === undefined ? {} : { to }) }, ...wideOf(wide) };
}

/** A row with an instant, drawn as the time since, kept current by the host's one age clock, with the instant in the tip. Nothing for one the object does not state. */
export function momentFact(id: string, label: string, at: number | undefined): DetailKvRow | undefined {
  return at === undefined ? undefined : { id, label, cell: { kind: 'age', at } };
}

/** A row with the time since a start that has not ended. Nothing for a start the object does not state. */
export function runningFact(id: string, label: string, since: number | undefined): DetailKvRow | undefined {
  return since === undefined ? undefined : { id, label, cell: { kind: 'elapsed', since } };
}

/** A row whose value is the cell given. */
export const cellFact = (id: string, label: string, cell: Cell, { wide }: FactOptions = {}): DetailKvRow => ({ id, label, cell, ...wideOf(wide) });

/** The rows that exist, in the order given. */
export function facts(...rows: ReadonlyArray<DetailKvRow | undefined>): readonly DetailKvRow[] {
  return rows.filter((row): row is DetailKvRow => row !== undefined);
}

/**
 * The rows of a card of two columns: those that need the whole width last, each on a line of its own, so that no row leaves an empty place beside it. Which rows those are follows from what a fact is (one the kind declares `wide`, or a
 * name of another object) and never from the value it has now: a value that grows while the object changes moves no row.
 */
export function paired(rows: readonly DetailKvRow[]): readonly DetailKvRow[] {
  const whole = (row: DetailKvRow): boolean => row.wide === true || row.cell.kind === 'ref';
  return [...rows.filter((row) => !whole(row)), ...rows.filter(whole).map((row) => (row.wide === true ? row : { ...row, wide: true }))];
}

/** What a section the kind adds says besides its rows: where it sits, in what order, how many columns it has and the command in its heading. */
type SectionOptions = Pick<DetailKvSection, 'columns' | 'labelWidth' | 'placement' | 'priority' | 'action'>;

/** A card of the rows that exist, as the contract's key-value section (the kit's list of names and values). Nothing for none. Beside the Details by default (main column, priority 20, one column). */
export function card(id: string, title: string, rows: ReadonlyArray<DetailKvRow | undefined>, { columns, labelWidth, placement, priority, action }: SectionOptions = {}): DetailKvSection | undefined {
  const present = facts(...rows);
  return present.length === 0
    ? undefined
    : { id, kind: 'kv', title, rows: present, columns: columns ?? 1, placement: placement ?? 'main', priority: priority ?? 20, ...(labelWidth === undefined ? {} : { labelWidth }), ...(action === undefined ? {} : { action }) };
}

/** The most rows a list hands the host: the host cuts a longer list with a notice of its own, after the last row, which would hide any note that came there. */
export const LIST_ROWS = 190;

/**
 * The rows of a list that says what is not whole about its answer: the notes (what could not be read, a snapshot, a refresh that failed) come FIRST, so that no cut of the host's can hide one, then the items, and no more than
 * the host keeps. Items past that are said in a row of their own, with the number shown, and never promised by a control.
 */
export function notesFirst(notes: readonly DetailListRow[], items: readonly DetailListRow[], whole: boolean): readonly DetailListRow[] {
  const room = LIST_ROWS - notes.length;
  if (items.length <= room) {
    return [...notes, ...items];
  }

  // The number of items in hand is the total only of a whole answer: otherwise it is the least there are.
  const shown = room - 1;
  return [...notes, ...items.slice(0, shown), { id: 'cap', title: { kind: 'text', text: `Showing ${shown.toLocaleString('en-US')} of ${whole ? '' : 'at least '}${items.length.toLocaleString('en-US')}` }, detail: 'A list shows its first rows only.' }];
}

/** The label of the control that shows every row: `View all 12`, or, where the list would be cut for the host, how many it really shows (`View first 189`), so that it never promises rows no one can reach. */
export function viewAll(total: number, notes: number, number: boolean): string {
  const room = LIST_ROWS - notes;
  return total <= room ? (number ? `View all ${total.toLocaleString('en-US')}` : 'View all') : `View first ${(room - 1).toLocaleString('en-US')}`;
}

/** A list of the rows given, counted in its heading by the rows unless `count` says another number (`null`: no count, for a list whose rows say a state and not things). Nothing for none. */
export function listOf(id: string, title: string, rows: readonly DetailListRow[], { count, placement, priority, action }: Pick<DetailListSection, 'count' | 'placement' | 'priority' | 'action'> & { readonly count?: number | null } = {}): DetailListSection | undefined {
  return rows.length === 0
    ? undefined
    : { id, kind: 'list', title, rows, ...(count === null ? {} : { count: count ?? rows.length }), placement: placement ?? 'main', priority: priority ?? 50, ...(action === undefined ? {} : { action }) };
}

/** The sections that exist, in the order given. */
export function presentSections(...sections: ReadonlyArray<DetailSection | undefined>): readonly DetailSection[] {
  return sections.filter((section): section is DetailSection => section !== undefined);
}

/**
 * A kind's overview of a record, built once per record OBJECT, never in render: the source view keeps every unchanged record as the same object, so a live update reads only what changed, and a page
 * that renders again reads nothing again (the way `rowModel` holds a list's rows, `../rows.ts`). `resolve` is the plugin's one answer for where an object's page is, which the page gives and a reference in the overview asks; the
 * overview is kept for the answer it was built with.
 */
export function overviewModel(build: (host: HostRecord, resolve: Resolve | undefined) => KindOverview): (host: HostRecord, resolve?: Resolve) => KindOverview {
  const overviews = new WeakMap<HostRecord, { readonly resolve: Resolve | undefined; readonly overview: KindOverview }>();
  return (host, resolve) => {
    const found = overviews.get(host);
    if (found !== undefined && found.resolve === resolve) {
      return found.overview;
    }

    const overview = build(host, resolve);
    overviews.set(host, { resolve, overview });
    return overview;
  };
}
