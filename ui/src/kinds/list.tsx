import { MissingValue, type DataTableColumn, type LinkTarget } from '@omniviewdev/kit';

import type { ListPageDefinition, ListPageV1, RowDetail } from '../contract/v1';

import { FieldCell, IdentityCell } from './cells';
import styles from './cells.module.css';
import { rowLabel, rowTarget, type KindColumn, type KindDefinition, type KindField, type KindRow } from './definition';
import type { ObjectRef } from './detail/overview';
import { tableDefaultSort, tableSort } from './sortKey';
import { noRowFacts, useKindPage } from './useKindPage';

// The list page of a kind, stated as data: the definition's words, columns and quick filters, with a cell drawn for each column. The host's list page draws it. This is the ONE
// list contribution: every kind's page is `listPage(definition, resolve)`, and nothing here knows which kind it is given.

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
  resolve: (ref: ObjectRef) => LinkTarget | undefined,
): DataTableColumn<TRow> {
  const field = fieldOf(kind, spec.id);
  const column = {
    id: spec.id,
    header: spec.label,
    fit: spec.fit,
    // The identity column takes what is left and has no width of its own; `width` is the floor the definition gives a flex column and the width of a fixed one.
    width: spec.fit === 'fixed' ? spec.width : undefined,
    align: spec.align === 'right' ? 'end' : 'start',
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
 * is the uid the page names as its `extensionScopeKey`. A row the list did not make from a record, or one with no incarnation to say, has no target and so no item that opens a tab.
 */
function rowDetail<TRow extends KindRow>(kind: KindDefinition<TRow>, row: TRow): RowDetail | undefined {
  const target = rowTarget(kind.detail, row);
  const key = kind.model.record?.(row)?.record.reference.incarnation;
  return target === undefined || key === undefined || key === '' || key.length > 256
    ? undefined
    : { ...target, key };
}

/**
 * The columns the list shows by default (`defaultHidden` ones wait for the Columns chooser, plan 1a.9), each with its sort key, and the sort the list opens in (the kind's `list.defaultSort`: the host's list page
 * says it in that header and sorts by it; the rows the data hook hands over are in that order too, so a host that does not sort draws the same order). A kind whose mock definition has no quick filters has no strip: a strip
 * with only All filters nothing. Each row has one line, with Namespace beside Name on namespaced kinds.
 */
export function listDefinition<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  resolve: (ref: ObjectRef) => LinkTarget | undefined,
): ListPageDefinition<TRow> {
  const columns = kind.columns
    .filter((column) => !column.defaultHidden)
    .map((column) => tableColumn(kind, column, resolve));
  if (kind.namespaced) {
    columns.splice(1, 0, namespaceColumn(kind));
  }

  return {
    title: kind.nouns.other,
    nouns: kind.nouns,
    columns,
    defaultSort: tableDefaultSort(kind.list.defaultSort),
    lines: 1,
    getRowKey: (row) => row.key,
    searchText: kind.model.searchText,
    ...(kind.list.quickFilters.length === 0
      ? {}
      : {
          quickFilters: {
            // "Pod state": what the filters are about, named in the singular as the mock names it.
            label: `${kind.kind} state`,
            filters: kind.list.quickFilters,
          },
        }),
    // A row that has a menu says what it is called, so that a command chosen in it is asked about and told as being for that row (`rowLabel`, `definition.ts`).
    ...(kind.list.rowOutlet === undefined ? {} : { rowOutlet: kind.list.rowOutlet, rowLabel }),
    // A kind that says which tabs its page places is one a row's menu can open a tab of.
    ...(kind.detail?.tabPoints === undefined ? {} : { rowDetail: (row: TRow) => rowDetail(kind, row) }),
  };
}

// The list page as the plugin contributes it (`contributionV1.pages`): its definition, which the host's list page draws, and its one data hook. The return type is where the page's types meet
// the contract's: a definition or a source the host's list page cannot draw does not compile here.
export function listPage<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  resolve: (ref: ObjectRef) => LinkTarget | undefined,
): ListPageV1<TRow> {
  return {
    kind: 'list',
    definition: listDefinition(kind, resolve),
    usePage: (context) => useKindPage(kind, context, kind.list.useRowFacts ?? noRowFacts),
  };
}
