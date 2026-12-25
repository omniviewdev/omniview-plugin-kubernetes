import { column, GENERIC_TILE, typeOf, type KindDefinition } from '../definition';
import { ageCell, quantityCell, refCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { csiStorageCapacityOverview } from './detail';
import { csiStorageCapacityRecord, csiStorageCapacityRow, csiStorageCapacityRows, csiStorageCapacitySearchText, type CSIStorageCapacityRow } from './row';

// The CSIStorageCapacity definition, as the mock's `PRINTER.CSIStorageCapacity` has it: after the name, Capacity, Storage class and Age. kubectl has no printer of its own for the kind.

const identity = { group: 'storage.k8s.io', version: 'v1', resource: 'csistoragecapacities' } as const;

export const csiStorageCapacityDefinition: KindDefinition<CSIStorageCapacityRow> = {
  identity,
  type: typeOf(identity),
  kind: 'CSIStorageCapacity',
  shortNames: [],
  namespaced: true,
  nouns: { one: 'CSIStorageCapacity', other: 'CSIStorageCapacities' },
  page: 'csistoragecapacities',
  // The mock's glyph is Lucide `chart-pie`, which the kit's registry lacks.
  tile: GENERIC_TILE,
  model: { row: csiStorageCapacityRow, rows: csiStorageCapacityRows, searchText: csiStorageCapacitySearchText, record: csiStorageCapacityRecord },
  reads: ['/storageClassName', '/capacity', '/maximumVolumeSize'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('capacity', 'Capacity', 'fixed', 88, 'right', 'number'),
    column('storageClass', 'Storage class', 'flex', 120, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(csiStorageCapacityRecord, [
      {
        id: 'storageClass',
        label: 'Storage class',
        visual: { icon: 'archive', tone: 'blue' },
        description: 'Match the exact storage class the capacity is of.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/storageClassName'],
        read: ({ storageClass }) => storageClass,
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'capacity', sortValue: (row) => row.capacity, display: ({ capacity }) => quantityCell(capacity, 'bytes', 'The driver states no capacity.') },
    {
      id: 'storageClass',
      sortValue: (row) => row.storageClass,
      display: ({ storageClass }, resolve) => refCell(storageClass === undefined ? undefined : { kind: 'StorageClass', name: storageClass }, storageClass, 'The object names no storage class.', resolve),
    },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The CSIStorageCapacity has no creation time.') },
  ],
  detail: {
    page: 'csistoragecapacity',
    identity: ['namespace', 'name'],
    overview: csiStorageCapacityOverview,
    readOnly: () => 'The storage driver writes this report, so it is read-only.',
    hostDelete: true,
  },
};
