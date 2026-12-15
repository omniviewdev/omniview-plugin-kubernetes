import { ErrorBody, Icon, LoadingBody, type DataTableColumn, type KeyValueRow, type LinkTarget, type PageHeaderFact, type PageHeaderState, type TagItem } from '@omniviewdev/kit';
import type { DetailSection, DetailTableSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';

import { podSpecSections } from '../../podspec/sections';
import type { ContainersTabView } from '../../podspec/tab/view';
import type { DetailTabContribution, KindSessions } from '../definition';
import type { KindStatus } from '../status';

import { DetailValueView, Run, Since, StateCell, TableCellView } from './cells';
import type { ConditionRow } from './conditions';
import { MASK, type TagModel } from './metadata';
import type { KindOverview, ObjectRef, OverviewMatrix, OverviewMatrixRow, OverviewSection, OverviewTable, OverviewTableRow } from './overview';
import type { KindObjectView } from './useKindObject';

// The page of an object as the host draws it (the contribution contract's `DetailView`), from a kind's overview: the header's state, facts and commands, and the Overview tab's sections.
// What the page says is the kind's (`overview.ts`); this file decides how it is drawn, from the kit's atoms, for every kind alike. It imports the kit and the kinds' own types only.

// --- the header -------------------------------------------------------------------------------------------------------------------------------------------------------

/** The state chip. A word the table has no role for gets the neutral `info` role: a chip needs one, and the word keeps its spelling. Work that waits to start is drawn with the clock. */
function stateOf(state: KindStatus | undefined): PageHeaderState | undefined {
  if (state === undefined) {
    return undefined;
  }

  const role = state.role ?? 'info';
  return role === 'progress' ? { role, label: state.word, queued: state.word === 'Pending' } : { role, label: state.word };
}

/** The mock's identity line (K59): at most three of Kind, Namespace and Age, after the state. An object that lives in no namespace says none; one with no creation time says no age. */
function factsOf(kind: string, namespace: string | undefined, age: string): readonly PageHeaderFact[] {
  return [kind, namespace ?? '', age].filter((text) => text !== '').map((text) => ({ text }));
}

// --- the Conditions table ---------------------------------------------------------------------------------------------------------------------------------------------

const CONDITION_COLUMNS: ReadonlyArray<DataTableColumn<ConditionRow>> = [
  {
    id: 'type',
    header: 'Condition',
    fit: 'id',
    text: (row) => row.type,
    cell: (row) => <StateCell state={{ word: row.type, role: row.role, tip: row.message }} name="No condition" />,
  },
  { id: 'status', header: 'Status', fit: 'fixed', width: 88, cell: (row) => row.status },
  { id: 'reason', header: 'Reason', fit: 'flex', text: (row) => row.reason ?? '', cell: (row) => <Run text={row.reason} name="No reason" tip={row.message ?? row.reason} /> },
  { id: 'changed', header: 'Last change', fit: 'fixed', width: 112, align: 'end', cell: (row) => <Since at={row.changedAt} /> },
];

// --- sections ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A tag is its key and value; a protected annotation shows the mask where its value would be (its value is not in the data), so the key says it exists and the value is never in the page. */
function tagsOf(models: readonly TagModel[]): readonly TagItem[] {
  return models.map((model) => ({ key: model.key, value: model.protected ? MASK : model.value }));
}

export type DetailViewInputs = Pick<KindSessions, 'dialog' | 'operation'> & {
  /** The Kind as the API spells it (`Deployment`): the first fact of the identity line. */
  readonly kind: string;
  /** The object's namespace, from its route; undefined for a kind that lives in no namespace. */
  readonly namespace: string | undefined;
  /** The object's age, as the clock keeps it (`6d`): the page's hook reads it, so the header stays current. Empty when the object has no creation time. */
  readonly age: string;
  readonly commands?: DetailView['commands'];
  /** Where a reference to another object goes, or undefined when the plugin has no page for its kind. */
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
  readonly visual?: DetailView['visual'];
  /** The Containers tab, for a kind that makes Pods: the content the host draws as given, and the number of containers on the tab. Absent for any other kind. */
  readonly containers?: ContainersTabView | undefined;
  readonly ownerTabs?: DetailView['tabs'] | undefined;
  readonly secondaryTabs?: DetailView['tabs'] | undefined;
};

const OTHER = 'other';

/** The mark of a cell of a matrix: the glyph for every object, the dashed one for the named few, and the names in the tip. Nothing for a column the row does not have. */
function markOf(row: OverviewMatrixRow, column: string) {
  const mark = row.marks[column];
  if (mark === undefined) {
    return null;
  }

  const tip = mark.tip ?? `${column} ${mark.kind === 'all' ? 'granted' : 'granted for some'}`;
  return (
    <span data-ov-tip={tip}>
      <Icon name={mark.kind === 'all' ? 'check' : 'circle-dashed-check'} size={16} aria-label={tip} />
    </span>
  );
}

/** A matrix as the host draws a small table: the row's words first, a narrow column for each of the columns given, and one of words for what no column takes when a row has some. */
function matrixSection(section: OverviewMatrix): DetailSection {
  const columns: Array<DataTableColumn<OverviewMatrixRow>> = [
    { id: 'row', header: section.rowHeader, fit: 'id', text: (row) => row.label, cell: (row) => <Run text={row.label} name="No name" tip={row.tip ?? row.label} mono /> },
    ...section.columns.map((column): DataTableColumn<OverviewMatrixRow> => ({ id: column, header: column, fit: 'fixed', width: 60, align: 'start', cell: (row) => markOf(row, column) })),
  ];
  if (section.otherLabel !== undefined && section.rows.some((row) => row.other !== undefined)) {
    columns.push({ id: OTHER, header: section.otherLabel, fit: 'flex', text: (row) => row.other ?? '', cell: (row) => (row.other === undefined ? null : <Run text={row.other} name="No other verbs" />) });
  }

  return {
    id: section.id,
    kind: 'table',
    title: section.title,
    count: section.count ?? section.rows.length,
    priority: section.priority ?? 50,
    ...(section.action === undefined ? {} : { action: section.action }),
    columns,
    rows: section.rows,
    getRowKey: (row: OverviewMatrixRow) => row.id,
  };
}

/** The columns of a table the kind added, built once for each table the kind hands over: a table keeps the identity of its columns across renders, and a kind keeps the identity of its sections as long as what they say is the same. */
const tableColumns = new WeakMap<OverviewTable, ReadonlyArray<DataTableColumn<OverviewTableRow>>>();

function tableSection(section: OverviewTable): DetailSection {
  let columns = tableColumns.get(section);
  if (columns === undefined) {
    columns = section.columns.map(({ id, header, width, align }, index): DataTableColumn<OverviewTableRow> => {
      const cell = (row: OverviewTableRow) => <TableCellView cell={row.cells[id] ?? { kind: 'missing', name: `No ${header.toLowerCase()}` }} />;
      const text = (row: OverviewTableRow): string => {
        const found = row.cells[id];
        return found?.kind === 'text' ? found.text : found?.kind === 'meter' ? found.valueText : '';
      };
      // The first column names the row and keeps its words whole; a column with a width has it; the rest share what is left.
      if (index === 0) {
        return { id, header, fit: 'id', text, cell };
      }

      return width === undefined ? { id, header, fit: 'flex', text, cell } : { id, header, fit: 'fixed', width, ...(align === undefined ? {} : { align }), cell };
    });
    tableColumns.set(section, columns);
  }

  return {
    id: section.id,
    kind: 'table',
    title: section.title,
    ...(section.count === null ? {} : { count: section.count ?? section.rows.length }),
    priority: section.priority ?? 50,
    placement: 'main',
    columns,
    rows: section.rows,
    getRowKey: (row: OverviewTableRow) => row.id,
  } satisfies DetailTableSection<OverviewTableRow>;
}

/** A section the kind added, as the host draws it: a card is the key-value list, a list is its rows with a link where an object is named, a matrix is a small table. Each takes the ordinary column and place of the design when it states none. */
function addedSection(section: OverviewSection, resolve: DetailViewInputs['resolve']): DetailSection {
  if (section.kind === 'matrix') {
    return matrixSection(section);
  }

  if (section.kind === 'table') {
    return tableSection(section);
  }

  const placement = section.placement ?? 'main';
  if (section.kind === 'card') {
    const rows: readonly KeyValueRow[] = section.rows.map((fact, index) => {
      const value = <DetailValueView value={fact.value} label={fact.label} resolve={resolve} />;
      return {
        id: fact.id,
        label: fact.label,
        // The card has no place of its own for the surface it opens: its first row holds it, and in the top layer it takes no room.
        value: index === 0 && section.layer !== undefined ? <>{value}{section.layer}</> : value,
        mono: fact.value.kind === 'text' && fact.value.mono === true ? true : undefined,
        wide: fact.wide,
      };
    });
    return { id: section.id, kind: 'kv', title: section.title, priority: section.priority ?? 20, placement, columns: section.columns ?? 1, ...(section.labelWidth === undefined ? {} : { labelWidth: section.labelWidth }), rows, ...(section.action === undefined ? {} : { action: section.action }) };
  }

  return {
    id: section.id,
    kind: 'list',
    title: section.title,
    ...(section.count === null ? {} : { count: section.count ?? section.rows.length }),
    priority: section.priority ?? 50,
    placement,
    ...(section.action === undefined ? {} : { action: section.action }),
    rows: section.rows.map((row) => ({
      id: row.id,
      title: <DetailValueView value={row.title} label={section.title} resolve={resolve} />,
      detail: row.detail,
      meta: row.meta === undefined ? undefined : <DetailValueView value={row.meta} label={section.title} resolve={resolve} />,
    })),
  };
}

/** The sections of the Overview that have something to say, in the order the design gives them (K59: the Details card first, the kind's tables, the Conditions; the aside after). */
function sectionsOf(overview: KindOverview, resolve: DetailViewInputs['resolve'], dialog: DetailViewInputs['dialog']): readonly DetailSection[] {
  const rows: readonly KeyValueRow[] = overview.details.map((fact, index) => {
    const value = <DetailValueView value={fact.value} label={fact.label} resolve={resolve} />;
    // The page has no place of its own for a dialog: the first row of the Details card holds it, and in the top layer it takes no room.
    return { id: fact.id, label: fact.label, value: index === 0 && dialog !== undefined ? <>{value}{dialog}</> : value, mono: fact.value.kind === 'text' && fact.value.mono === true ? true : undefined, wide: fact.wide };
  });
  const sections: ReadonlyArray<DetailSection | undefined> = [
    rows.length === 0 ? undefined : { id: 'details', kind: 'kv', title: 'Details', priority: 10, columns: 2, rows },
    ...(overview.sections ?? []).map((section) => addedSection(section, resolve)),
    ...(overview.template === undefined ? [] : podSpecSections(overview.template, { resolve, status: false })),
    overview.conditions.length === 0
      ? undefined
      : ({ id: 'conditions', kind: 'table', title: 'Conditions', priority: 90, columns: CONDITION_COLUMNS, rows: overview.conditions, getRowKey: (row) => row.key } satisfies DetailTableSection<ConditionRow>),
    overview.labels.length === 0
      ? undefined
      : { id: 'labels', kind: 'tags', title: 'Labels', count: overview.labels.length, placement: 'aside', priority: 30, visible: 10, items: tagsOf(overview.labels) },
    overview.annotations.length === 0
      ? undefined
      : { id: 'annotations', kind: 'tags', title: 'Annotations', count: overview.annotations.length, placement: 'aside', priority: 40, visible: 6, items: tagsOf(overview.annotations) },
  ];
  return sections.filter((section): section is DetailSection => section !== undefined);
}

/** Construct the selected tab's element, not its data. The host mounts it only when the tab is shown. */
export function objectTabContent(
  { tab, Body, fill }: DetailTabContribution,
  pluginID: string,
  { readableRecord: record, readableTarget: target, refreshing, failure }: KindObjectView,
  ready: boolean,
  unambiguous: boolean,
): DetailView['tabs'] {
  const content = ready && unambiguous && record && target
    ? <Body pluginID={pluginID} record={record} target={target} />
    : refreshing && unambiguous
      ? <LoadingBody label={tab.label} columns={3} />
      : <ErrorBody title={`${tab.label} unavailable`} message={!unambiguous ? 'Select a connection to open this view.' : failure ? undefined : 'Refresh the resource to read its current version.'} />;
  return { [tab.id]: { kind: 'custom', content, ...(fill && { fill }) } };
}

/** Draw the overview with the page's own session and Delete controls. The host adds any catalog actions. */
export function detailView(overview: KindOverview, { kind, namespace, age, commands, dialog, operation, resolve, visual, containers, ownerTabs, secondaryTabs }: DetailViewInputs): DetailView {
  return {
    state: stateOf(overview.state),
    ...(visual === undefined ? {} : { visual }),
    facts: factsOf(kind, namespace, age),
    commands,
    operation,
    ...(containers?.count === undefined ? {} : { counts: { containers: containers.count } }),
    tabs: {
      ...ownerTabs,
      overview: { kind: 'overview', sections: sectionsOf(overview, resolve, dialog) },
      ...(containers === undefined ? {} : { containers: { kind: 'custom', content: containers.content } }),
      ...secondaryTabs,
    },
  };
}
