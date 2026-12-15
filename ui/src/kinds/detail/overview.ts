import type { StatusRole, TagItem } from '@omniviewdev/kit';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import type { ReactNode } from 'react';

import type { PodSpecModel } from '../../podspec/model';
import type { KindStatus } from '../status';

import type { ConditionRow } from './conditions';
import type { TagModel } from './metadata';

// What the page of ONE object says of it, as plain data: the shape of the mock's `overview(record)` (MOCK k8s-resource-definitions.js: `{ state, facts, sections }`, without the mock's summary line; K59). A kind's
// definition answers it for the record of an object (`KindDetail.overview`), and the ONE generic page draws it (`view.tsx`), knowing no kind. It is a pure function of the record and carries no clock: a
// moment is an instant, which the view keeps current. A section that has nothing to say is empty, and the page does not draw it.

/** An object another object refers to: its kind as the API spells it (`CronJob`), its name and, for a kind that lives in a namespace, its namespace. */
export type ObjectRef = {
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string | undefined;
};

/** What the value of a row of the Details card is. A `ref` is drawn as a link when the plugin has a page for the kind it names, and as plain text when it has none: no link goes nowhere. */
export type DetailValue =
  | { readonly kind: 'text'; readonly text: string; readonly mono?: true; readonly tip?: string }
  | { readonly kind: 'tags'; readonly items: readonly TagItem[] }
  | { readonly kind: 'ref'; readonly ref: ObjectRef; readonly text: string }
  /** An instant, drawn as the time since, kept current, with the instant in the tip. */
  | { readonly kind: 'moment'; readonly at: number }
  /** The time since a start that has not ended, kept current. */
  | { readonly kind: 'running'; readonly since: number }
  /** A state: the glyph of its role beside the platform's word (a workload that is failing). `tip` says what the word alone does not. */
  | { readonly kind: 'status'; readonly word: string; readonly role: StatusRole; readonly tip?: string };

/** One name and value of the Details card. A `wide` row spans both columns. */
export type DetailFact = {
  readonly id: string;
  readonly label: string;
  readonly value: DetailValue;
  readonly wide?: true;
};

/**
 * A card of facts the kind adds beside Details (the kit's key-value list): a Secret's certificate, a ServiceAccount's token. `aside` puts it in the narrow column; a card that has no row is never built, as a fact that has nothing to
 * say is not.
 */
export type OverviewCard = {
  readonly kind: 'card';
  readonly id: string;
  readonly title: string;
  readonly rows: readonly DetailFact[];
  readonly columns?: 1 | 2 | 3;
  /** The label track in px: 96, 130 (the default) or 160, for labels that are kind names. */
  readonly labelWidth?: 96 | 130 | 160;
  readonly placement?: 'main' | 'aside';
  readonly priority?: number;
  readonly action?: SectionAction;
  /** A surface the card opens (a sheet, a dialog), mounted with the card's first row: in the top layer it takes no room, as the Details card's dialog does. */
  readonly layer?: ReactNode;
};

/** One command at the end of a section's heading ("View all 12", "Retry"). A section a hook draws keeps the state it acts on; the pure overview of a record has none. */
export type SectionAction = { readonly label: string; readonly onSelect: () => void };

/** One row of an `OverviewList`: a title (an object that is named is a link, as everywhere on the page), a muted line under it and a trailing value. */
export type OverviewListRow = {
  readonly id: string;
  readonly title: DetailValue;
  readonly detail?: string;
  readonly meta?: DetailValue;
};

/** A short list of objects or words the kind adds, one row each, counted in its heading: the Secrets a ServiceAccount lists, the registries a pull Secret names. */
export type OverviewList = {
  readonly kind: 'list';
  readonly id: string;
  readonly title: string;
  readonly rows: readonly OverviewListRow[];
  /** What the heading counts: the rows by default, a number when the rows are the first of more (`Selected Pods 120` over fifty rows), and `null` for a list that has no count to say (its rows say a state, not things). */
  readonly count?: number | null;
  /** A control in the heading that does something about the list: ask again for a list that could not be read. */
  readonly action?: { readonly label: string; readonly onSelect: () => void };
  readonly placement?: 'main' | 'aside';
  readonly priority?: number;
};

/** What a cell of an `OverviewMatrix` says: `all` for every object of the row, `some` for the ones it names (`tip` names them). */
export type MatrixMark = { readonly kind: 'all' | 'some'; readonly tip?: string };

/** One row of an `OverviewMatrix`: what it is about (`label`, with `tip` for the whole), a mark under the columns it has, and words for what no column takes. */
export type OverviewMatrixRow = {
  readonly id: string;
  readonly label: string;
  readonly tip?: string;
  /** By column id. A column with no mark is blank. */
  readonly marks: Readonly<Record<string, MatrixMark>>;
  readonly other?: string;
};

/**
 * Rows against columns with a mark where a row has a column (a Role's rules: resources against verbs). `columns` are the ids drawn as columns, in order; `otherLabel` heads one more column of words for what no column takes, drawn only when a row has some.
 * Drawn as a table in the main column.
 */
export type OverviewMatrix = {
  readonly kind: 'matrix';
  readonly id: string;
  readonly title: string;
  readonly rowHeader: string;
  readonly columns: readonly string[];
  readonly otherLabel?: string;
  readonly rows: readonly OverviewMatrixRow[];
  readonly count?: number;
  readonly priority?: number;
  readonly action?: SectionAction;
};

/** One column of an `OverviewTable`. A `fixed` column has the width it says; the others share what is left. */
export type TableColumn = {
  readonly id: string;
  /** One noun or short noun phrase: also the column's accessible name. */
  readonly header: string;
  readonly width?: number;
  readonly align?: 'start' | 'end';
};

/**
 * What a cell of an `OverviewTable` is: a run of text that may be longer than its column (one line, whole in the tip), a quantity against its scale (a quota's use, drawn as the kit's meter with its figures beside it), or nothing the object says.
 * `missing` names what is missing, for the dash's accessible name.
 */
export type TableCell =
  | { readonly kind: 'text'; readonly text: string; readonly mono?: true; readonly tip?: string }
  /** `ratio` is a fraction of the scale (1 is full); a ratio past 1 stays on the track. `tone` is a level of use: the figures in `valueText` say the same in words. */
  | { readonly kind: 'meter'; readonly label: string; readonly ratio: number; readonly valueText: string; readonly tone?: 'warning' | 'error' }
  | { readonly kind: 'missing'; readonly name: string };

/** One row of an `OverviewTable`, by the id of each column. A column the row has no cell for is a missing value. */
export type OverviewTableRow = { readonly id: string; readonly cells: Readonly<Record<string, TableCell>> };

/** A small table the kind adds: the quotas of a Namespace and what is used of each, its limit ranges. The kit's table, in the main column only: a table in the narrow aside would scroll sideways. */
export type OverviewTable = {
  readonly kind: 'table';
  readonly id: string;
  readonly title: string;
  /** The count after the heading. Absent: the number of rows. */
  readonly count?: number | null;
  readonly columns: readonly TableColumn[];
  readonly rows: readonly OverviewTableRow[];
  readonly priority?: number;
};

/** A section the kind adds to the Overview, as plain data. The ONE generic page draws it (`view.tsx`); a section with no row is not drawn. */
export type OverviewSection = OverviewCard | OverviewList | OverviewMatrix | OverviewTable;

export type KindOverview = {
  /** The header's chip: the platform's word and its role, from the same table as the lists. The kind says none when the object does not say its state. */
  readonly state: KindStatus | undefined;
  /** Epoch milliseconds: what the header's age counts from. */
  readonly createdAt: number | undefined;
  readonly details: readonly DetailFact[];
  /** What the kind adds beside Details, in the order given (a section's `priority` orders it in its column). */
  readonly sections?: readonly OverviewSection[] | undefined;
  readonly conditions: readonly ConditionRow[];
  readonly labels: readonly TagModel[];
  readonly annotations: readonly TagModel[];
  /** The tables of the Pod template of a workload (`spec.template.spec`): its containers and its volumes, which the page draws as a Pod's page draws its own (`../../podspec/`). Absent for a kind that makes no Pods. */
  readonly template?: PodSpecModel | undefined;
};

type FactOptions = { readonly wide?: true };

/** A row of text: `mono` for an address or an identifier, `tip` for the whole when the text is a short form of it. Nothing for text that is missing or empty. */
export function textFact(id: string, label: string, text: string | undefined, { mono, tip, wide }: FactOptions & { readonly mono?: true; readonly tip?: string } = {}): DetailFact | undefined {
  if (text === undefined || text === '') {
    return undefined;
  }

  return { id, label, value: { kind: 'text', text, ...(mono === true ? { mono } : {}), ...(tip === undefined ? {} : { tip }) }, ...(wide === true ? { wide } : {}) };
}

/** A row of chips (a selector). Nothing for none. */
export function tagsFact(id: string, label: string, items: readonly TagItem[], { wide }: FactOptions = {}): DetailFact | undefined {
  return items.length === 0 ? undefined : { id, label, value: { kind: 'tags', items }, ...(wide === true ? { wide } : {}) };
}

/** A row that names another object. `text` is what it is drawn with: the kind and the name (`CronJob nightly`) unless given. Nothing for an object that is not named. */
export function refFact(id: string, label: string, ref: ObjectRef | undefined, { text, wide }: FactOptions & { readonly text?: string } = {}): DetailFact | undefined {
  return ref === undefined ? undefined : { id, label, value: { kind: 'ref', ref, text: text ?? `${ref.kind} ${ref.name}` }, ...(wide === true ? { wide } : {}) };
}

/** A row with an instant. Nothing for one the object does not state. */
export function momentFact(id: string, label: string, at: number | undefined): DetailFact | undefined {
  return at === undefined ? undefined : { id, label, value: { kind: 'moment', at } };
}

/** A row with the time since a start that has not ended. Nothing for a start the object does not state. */
export function runningFact(id: string, label: string, since: number | undefined): DetailFact | undefined {
  return since === undefined ? undefined : { id, label, value: { kind: 'running', since } };
}

/** The rows that exist, in the order given. */
export function facts(...rows: ReadonlyArray<DetailFact | undefined>): readonly DetailFact[] {
  return rows.filter((row): row is DetailFact => row !== undefined);
}

/** A card of the rows that exist. Nothing for none. */
export function card(id: string, title: string, rows: ReadonlyArray<DetailFact | undefined>, { columns, placement, priority, action, layer }: Pick<OverviewCard, 'columns' | 'placement' | 'priority' | 'action' | 'layer'> = {}): OverviewCard | undefined {
  const present = facts(...rows);
  return present.length === 0
    ? undefined
    : { kind: 'card', id, title, rows: present, ...(columns === undefined ? {} : { columns }), ...(placement === undefined ? {} : { placement }), ...(priority === undefined ? {} : { priority }), ...(action === undefined ? {} : { action }), ...(layer === undefined ? {} : { layer }) };
}

/** A list of the rows given. Nothing for none. */
export function listOf(id: string, title: string, rows: readonly OverviewListRow[], { count, placement, priority, action }: Pick<OverviewList, 'count' | 'placement' | 'priority' | 'action'> = {}): OverviewList | undefined {
  return rows.length === 0 ? undefined : { kind: 'list', id, title, rows, ...(count === undefined ? {} : { count }), ...(placement === undefined ? {} : { placement }), ...(priority === undefined ? {} : { priority }), ...(action === undefined ? {} : { action }) };
}

/** The sections that exist, in the order given. */
export function presentSections(...sections: ReadonlyArray<OverviewSection | undefined>): readonly OverviewSection[] {
  return sections.filter((section): section is OverviewSection => section !== undefined);
}

/**
 * A kind's overview of a record, built once per record OBJECT, never in render: the source view keeps every unchanged record as the same object, so a live update reads only what changed, and a page
 * that renders again reads nothing again (the way `rowModel` holds a list's rows, `../rows.ts`).
 */
export function overviewModel(build: (host: HostRecord) => KindOverview): (host: HostRecord) => KindOverview {
  const overviews = new WeakMap<HostRecord, KindOverview>();
  return (host) => {
    let found = overviews.get(host);
    if (found === undefined) {
      found = build(host);
      overviews.set(host, found);
    }

    return found;
  };
}
