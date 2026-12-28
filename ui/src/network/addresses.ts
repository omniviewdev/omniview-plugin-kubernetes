import type { Cell, StatusRole } from '@omniviewdev/kit';
import type { DetailSection, DetailTableColumn } from '@omniviewdev/runtime/ui/pages/v1';

import type { Resolve } from '../kinds/definition';
import type { CellRow } from '../kinds/detail/table';
import { refCell } from '../kinds/display';
import { count, member, text, type Json } from '../kinds/object';

// What the pages of an Endpoints object and of an EndpointSlice share: a port in words, one address as the cells of a table, and the table.

/** `http 8080/TCP`. A port with no number stands for every port. */
export function portText(port: Json): string {
  const name = text(port.name);
  return `${name === undefined || name === '' ? '' : `${name} `}${count(port.port) ?? 'all ports'}/${text(port.protocol) ?? 'TCP'}`;
}

export type Address = {
  readonly address: string;
  readonly state: readonly [label: string, role: StatusRole];
  /** The object's `targetRef`: what is behind the address. */
  readonly target: unknown;
  readonly node: string | undefined;
  readonly zone?: string | undefined;
};

/** The cells of one address by column id; a part the object does not state has none, which the table draws as a dash. */
export function addressCells({ address, state: [label, role], target, node, zone }: Address, namespace: string | undefined, resolve: Resolve | undefined): Readonly<Record<string, Cell>> {
  const kind = text(member(target, 'kind'));
  const name = text(member(target, 'name'));
  return {
    address: { kind: 'text', text: address, mono: true },
    state: { kind: 'status', label, role },
    ...(kind === undefined || name === undefined ? {} : { target: refCell({ kind, name, namespace: text(member(target, 'namespace')) ?? namespace }, `${kind} ${name}`, '', resolve) }),
    ...(node === undefined ? {} : { node: { kind: 'text', text: node } }),
    ...(zone === undefined ? {} : { zone: { kind: 'text', text: zone } }),
  };
}

/** The addresses as a table, or, where there is none, a row that says so: an object that lists no address is not one whose addresses are not known. */
export function addressSection(id: string, title: string, columns: ReadonlyArray<DetailTableColumn<CellRow>>, rows: readonly CellRow[]): DetailSection {
  return rows.length === 0
    ? { id, kind: 'list', title, priority: 20, rows: [{ id: 'none', title: { kind: 'text', text: `No ${title.toLowerCase()}` }, detail: 'The object lists none.' }] }
    : { id, kind: 'table', title, count: rows.length, priority: 20, placement: 'main', columns, rows, getRowKey: (row: CellRow) => row.id };
}
