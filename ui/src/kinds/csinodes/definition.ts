import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { csiNodeOverview } from './detail';
import { csiNodeRecord, csiNodeRow, csiNodeRows, csiNodeSearchText, type CSINodeRow } from './row';

// The CSINode definition, as the mock's `PRINTER.CSINode` has it, with the columns the first UI showed: after the name, Drivers, Driver names, Allocatable drivers and Age; Topology keys in the chooser.

const identity = { group: 'storage.k8s.io', version: 'v1', resource: 'csinodes' } as const;

export const csiNodeDefinition: KindDefinition<CSINodeRow> = {
  identity,
  type: typeOf(identity),
  kind: 'CSINode',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'CSINode', other: 'CSINodes' },
  page: 'csinodes',
  tile: { icon: 'memory-stick', tone: 'blue' },
  model: { row: csiNodeRow, rows: csiNodeRows, searchText: csiNodeSearchText, record: csiNodeRecord },
  reads: ['/spec/drivers'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('drivers', 'Drivers', 'fixed', 72, 'right', 'number'),
    column('driverNames', 'Driver names', 'flex', 144, 'left', 'text'),
    column('allocatable', 'Allocatable drivers', 'fixed', 144, 'right', 'number'),
    column('topology', 'Topology keys', 'flex', 120, 'left', 'text', { defaultHidden: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters<CSINodeRow>(csiNodeRecord, []),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'drivers', sortValue: (row) => row.drivers, display: ({ drivers }) => countCell(drivers, 'The CSINode lists no drivers.') },
    { id: 'driverNames', sortValue: (row) => row.driverNames?.join(', '), display: ({ driverNames }) => namesCell(driverNames, 3, 'No driver runs on the node.') },
    { id: 'allocatable', sortValue: (row) => row.allocatable, display: ({ allocatable }) => countCell(allocatable, 'The CSINode lists no drivers.') },
    { id: 'topology', sortValue: (row) => row.topology?.join(', '), display: ({ topology }) => namesCell(topology, 2, 'No driver names a topology key.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The CSINode has no creation time.') },
  ],
  detail: {
    page: 'csinode',
    identity: ['name'],
    overview: csiNodeOverview,
    readOnly: () => 'The kubelet writes a CSINode, so it is read-only.',
    hostDelete: true,
  },
};
