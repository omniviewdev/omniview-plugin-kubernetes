import type { Cell } from '@omniviewdev/kit';
import type { DetailTableColumn } from '@omniviewdev/runtime/ui/pages/v1';

import { none } from '../display';

// The small tables of an object's page, whose rows hold their cells ready by column id.

/** A row of a table of cells, by the id of each column: a column the row has no cell for is a dash that says what is missing. */
export type CellRow = { readonly id: string; readonly cells: Readonly<Record<string, Cell>> };
export type ColumnShape = { readonly id: string; readonly header: string; readonly width?: number; readonly align?: 'start' | 'end' };

export const columnsOf = (shapes: readonly ColumnShape[]): ReadonlyArray<DetailTableColumn<CellRow>> =>
  shapes.map(({ id, header, width, align }) => ({ id, header, ...(width === undefined ? {} : { width }), ...(align === undefined ? {} : { align }), cell: (row: CellRow): Cell => row.cells[id] ?? none(`No ${header.toLowerCase()}`) }));
