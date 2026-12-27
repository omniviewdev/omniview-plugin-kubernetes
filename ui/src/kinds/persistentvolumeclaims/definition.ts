import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, quantityCell, statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';
import { problemFilter, claimRule } from '../verdicts';

import { persistentVolumeClaimOverview } from './detail';
import { useClaimProblem } from './problem';
import {
  persistentVolumeClaimRecord,
  persistentVolumeClaimRow,
  persistentVolumeClaimRows,
  persistentVolumeClaimSearchText,
  type PersistentVolumeClaimRow,
} from './row';

// The PersistentVolumeClaim definition, as the mock's `PRINTER.PersistentVolumeClaim` has it (MOCK k8s-resource-definitions.js:829-833; ch17 K60.3): after the name, Status, Volume, Capacity, Storage class
// and Age. The wide set (Access modes, Volume mode, Requested) and the Columns chooser's wait for the list page to have them.

const identity = { group: '', version: 'v1', resource: 'persistentvolumeclaims' } as const;

const filters = resourceFilters(
  persistentVolumeClaimRecord,
  [
    {
      id: 'state',
      label: 'Status',
      aliases: ['State'],
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the displayed claim state.',
      kind: 'choice',
      options: [
        { value: 'bound', label: 'Bound', visual: { role: 'healthy' } },
        { value: 'pending', label: 'Pending', visual: { role: 'progress', queued: true } },
        { value: 'lost', label: 'Lost', visual: { role: 'error' } },
      ],
      paths: ['/metadata/deletionTimestamp', '/status/phase'],
      read: ({ status }) => {
        switch (status?.word) {
          case 'Bound':
            return 'bound';
          case 'Pending':
            return 'pending';
          case 'Lost':
            return 'lost';
          default:
            return undefined;
        }
      },
    },
    {
      id: 'storageClass',
      label: 'Storage class',
      visual: { icon: 'archive', tone: 'blue' },
      description: 'Match the exact storage class name of the claim.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/spec/storageClassName'],
      read: ({ storageClass }) => storageClass,
    },
    problemFilter<PersistentVolumeClaimRow>(claimRule, ['/metadata/deletionTimestamp', '/status/phase']),
  ],
  {
    legacy: {
      bound: { field: 'state', value: 'bound' },
      pending: { field: 'state', value: 'pending' },
      lost: { field: 'state', value: 'lost' },
    },
  },
);

export const persistentVolumeClaimDefinition: KindDefinition<PersistentVolumeClaimRow> = {
  identity,
  type: typeOf(identity),
  kind: 'PersistentVolumeClaim',
  shortNames: ['pvc'],
  namespaced: true,
  nouns: { one: 'PersistentVolumeClaim', other: 'PersistentVolumeClaims' },
  page: 'persistentvolumeclaims',
  tile: { icon: 'hard-drive-download', tone: 'blue' },
  model: {
    row: persistentVolumeClaimRow,
    rows: persistentVolumeClaimRows,
    searchText: persistentVolumeClaimSearchText,
    record: persistentVolumeClaimRecord,
  },
  reads: ['/spec/volumeName', '/spec/storageClassName', '/status/phase', '/status/capacity/storage'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 121 px holds the longest state word of a claim, `Terminating`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 121, 'left', 'text'),
    column('volume', 'Volume', 'flex', 72, 'left', 'text'),
    column('capacity', 'Capacity', 'fixed', 75, 'right', 'number'),
    column('storageClass', 'Storage class', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters,
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The claim reports no phase yet.'),
    },
    {
      id: 'volume',
      sortValue: (row) => row.volume,
      display: ({ volume }) => textCell(volume, 'The claim is not bound to a volume.'),
    },
    {
      id: 'capacity',
      sortValue: (row) => row.capacity,
      display: ({ capacity }) =>
        quantityCell(capacity, 'bytes', 'The claim has no capacity yet.'),
    },
    {
      id: 'storageClass',
      sortValue: (row) => row.storageClass,
      display: ({ storageClass }) => textCell(storageClass, 'The claim names no storage class.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The PersistentVolumeClaim has no creation time.'),
    },
  ],
  // The page of one PersistentVolumeClaim (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'persistentvolumeclaim',
    identity: ['namespace', 'name'],
    overview: persistentVolumeClaimOverview,
    useSections: useClaimProblem,
    hostDelete: true,
    usedBy: true,
  },
};
