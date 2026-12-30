import { MissingValue, type DataTableColumn } from '@omniviewdev/kit';
import type { ListFilterDefinition, RowDetail, FilterListPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, VisualKey } from '@omniviewdev/runtime/ui/v2';

import { metricColumns } from '../metrics/columns';

import { FieldCell, IdentityCell } from './cells';
import styles from './cells.module.css';
import { listReads, rowLabel, rowTarget, typeKeyOf, type KindColumn, type KindDefinition, type KindField, type KindRow, type Resolve } from './definition';
import { checkReads } from './rows';
import { tableDefaultSort, tableSort } from './sortKey';
import { useKindPage } from './useKindPage';

function fieldOf<TRow extends KindRow>(kind: KindDefinition<TRow>, id: string): KindField<TRow> {
  const field = kind.fields.find((candidate) => candidate.id === id);
  if (field === undefined) {
    throw new Error(`The ${kind.kind} definition has no field ${id}`);
  }

  return field;
}

/** The tile and its gap take the first 28 px of the name cell. */
const NAME_LEAD = 28;

/**
 * A table column from the definition's column: its label, how it takes width, its width, its side, and how it sorts: the column's `sort` (the mock's comparison) and its field's `sortValue` are the key the table sorts
 * by (`sortKey.ts`), the same for every column of every kind (the mock sorts every column but a sensitive one, and no kind here has one). The cell is the kind's field, drawn.
 */
function tableColumn<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  spec: KindColumn,
  resolve: Resolve,
): DataTableColumn<TRow> {
  const field = fieldOf(kind, spec.id);
  const column = {
    id: spec.id,
    header: spec.label,
    fit: spec.fit,
    // The identity column takes what is left and has no width of its own; `width` is the floor the definition gives a flex column and the width of a fixed one.
    width: spec.fit === 'fixed' ? spec.width : undefined,
    align: spec.align === 'right' ? 'end' : 'start',
    // The table keeps a hidden column out of its rows until the person chooses it; a required one is not theirs to hide.
    ...(spec.defaultHidden ? { defaultHidden: true as const } : {}),
    // A person cannot hide the status: it is where a list says that an object is being deleted.
    ...(spec.required === true || spec.id === 'status' ? { required: true } : {}),
    ...tableSort(spec.sort, field.sortValue),
  } as const;
  if (spec.fit === 'id') {
    return {
      ...column,
      lead: NAME_LEAD,
      cell: (row) => <IdentityCell kind={kind} row={row} />,
      text: (row) => row.name,
      keepEnd: (row) => kind.list.identity.tail(row),
    };
  }

  return { ...column, cell: (row) => <FieldCell field={field} row={row} resolve={resolve} /> };
}

function namespaceColumn<TRow extends KindRow>(kind: KindDefinition<TRow>): DataTableColumn<TRow> {
  const testId = `${kind.kind.toLowerCase()}-namespace`;
  const missing = `The ${kind.kind} has no namespace.`;
  return {
    id: 'namespace',
    header: 'Namespace',
    fit: 'fixed',
    width: 124,
    ...tableSort<TRow>('text', (row) => row.namespace),
    cell: ({ namespace }) =>
      namespace === '' ? (
        <MissingValue reason={missing} />
      ) : (
        <span className={styles.text} data-testid={testId} data-ov-tip={namespace}>
          {namespace}
        </span>
      ),
  };
}

/**
 * Where a row's own page is and the key it gives its object (the contract's `rowDetail`, which the host asks when a row's menu opens): the target is the link of the name's (`rowTarget`), and the key is the object's incarnation, which
 * is the key the host knows the object by. A row the list did not make from a record, or one with no incarnation to say, has no target and so no item that opens a tab.
 */
function rowDetail<TRow extends KindRow>(kind: KindDefinition<TRow>, row: TRow): RowDetail | undefined {
  const target = rowTarget(kind.detail, row);
  const key = kind.model.record?.(row)?.record.reference.incarnation;
  return target === undefined || key === undefined || key === '' || key.length > 256
    ? undefined
    : { ...target, key };
}

/**
 * Every column of the kind, each with its sort key; the ones the definition says are `defaultHidden` are marked so, and the table draws them only once the Columns chooser shows them. The sort the list opens in is the kind's `list.defaultSort`
 * (the host's list page says it in that header and sorts by it; the data hook hands over the same order). Each kind contributes its own filter catalog. Each row has one line, with Namespace beside Name on namespaced kinds.
 */
export function listDefinition<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  resolve: Resolve,
): ListFilterDefinition<TRow> {
  const columns = kind.columns.map((column) => tableColumn(kind, column, resolve));
  if (kind.namespaced) {
    columns.splice(1, 0, namespaceColumn(kind));
  }
  const { metrics } = kind;
  if (metrics !== undefined) {
    columns.splice(columns.findIndex(({ id }) => id === metrics.before), 0, ...metricColumns(metrics));
  }

  return {
    filters: kind.list.filters,
    title: kind.nouns.other,
    nouns: kind.nouns,
    columns,
    defaultSort: tableDefaultSort(kind.list.defaultSort),
    lines: 1,
    // The Name cell leads with a 20 px tile, so its rows are 28 px: said, so that the placeholders and the table's probe read the same height.
    rowGlyph: 20,
    getRowKey: (row) => row.key,
    searchText: kind.model.searchText,
    // Selection and menu commands name the displayed row without looking up its record.
    rowLabel,
    ...(kind.list.rowMenu === undefined ? {} : { rowMenu: kind.list.rowMenu }),
    // A host that knows the contract's `rowActions` offers them as buttons; the runtime this builds against does not name it yet.
    ...(kind.list.rowActions === undefined ? {} : { rowActions: kind.list.rowActions }),
    // Where a row's own page is, for a menu item that opens a tab of it: another plugin's, at the host's points.
    ...(kind.detail === undefined ? {} : { rowDetail: (row: TRow) => rowDetail(kind, row) }),
  };
}

/**
 * What a host that knows it draws one list over several connections from, without the page's hook. The runtime this builds against does not name it yet, and a host that does not know it takes the page as it is.
 */
export type ListRecords<TRow> = {
  /** Every part of a record's body that the list reads: what the page's own list asks for. */
  readonly reads: readonly string[];
  readonly row: (record: HostRecord) => TRow;
  /** The columns that need nothing but the row. CPU and Memory are read beside the list, for one connection. */
  readonly columns: readonly string[];
};

const listRecords = <TRow extends KindRow>(kind: KindDefinition<TRow>): ListRecords<TRow> => ({
  reads: listReads(kind),
  row: kind.model.row,
  columns: [...kind.columns.map(({ id }) => id), ...(kind.namespaced ? ['namespace'] : [])],
});

// The list page as the plugin contributes it (`contributionV1.pages`): its definition, which the host's list page draws, and its one data hook. The return type is where the page's types meet
// the contract's: a definition or a source the host's list page cannot draw does not compile here.
export function listPage<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  resolve: Resolve,
): FilterListPageV1<TRow> & { readonly resourceType: VisualKey; readonly records?: ListRecords<TRow> } {
  if (import.meta.env.DEV) {
    checkReads(kind.model.row, kind.nouns.other, listReads(kind));
  }

  return {
    kind: 'filter-list',
    definition: listDefinition(kind, resolve),
    resourceType: typeKeyOf(kind),
    usePage: (context) => useKindPage(kind, context),
    ...(kind.severalConnections === true ? { records: listRecords(kind) } : {}),
  };
}
