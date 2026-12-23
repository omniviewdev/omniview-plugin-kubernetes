import { persistentVolumeTabs } from '@omniviewdev/kubernetes-extension-points';

import { persistentVolumePlacement } from '../../extensions/details';
import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, quantityCell, statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { persistentVolumeClaimOf, persistentVolumeOverview } from './detail';
import {
  persistentVolumeRecord,
  persistentVolumeRow,
  persistentVolumeRows,
  persistentVolumeSearchText,
  type PersistentVolumeRow,
} from './row';

// The PersistentVolume definition, as the mock's `PRINTER.PersistentVolume` has it (MOCK k8s-resource-definitions.js:824-828; ch17 K60.3): after the name, Capacity, Status, Claim, Storage class and Age. The
// wide set (Access modes, Reclaim policy, Reason) and the Columns chooser's wait for the list page to have them. PersistentVolume reads are cluster-scoped.

const identity = { group: '', version: 'v1', resource: 'persistentvolumes' } as const;

const filters = resourceFilters(
  persistentVolumeRecord,
  [
    {
      id: 'state',
      label: 'Status',
      aliases: ['State'],
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the displayed volume state.',
      kind: 'choice',
      options: [
        { value: 'available', label: 'Available', visual: { role: 'healthy' } },
        { value: 'bound', label: 'Bound', visual: { role: 'healthy' } },
        { value: 'released', label: 'Released', visual: { role: 'attention' } },
        { value: 'failed', label: 'Failed', visual: { role: 'error' } },
      ],
      paths: ['/metadata/deletionTimestamp', '/status/phase'],
      read: ({ status }) => {
        switch (status?.word) {
          case 'Available':
            return 'available';
          case 'Bound':
            return 'bound';
          case 'Released':
            return 'released';
          case 'Failed':
            return 'failed';
          default:
            return undefined;
        }
      },
    },
    {
      id: 'storageClass',
      label: 'Storage class',
      visual: { icon: 'archive', tone: 'blue' },
      description: 'Match the exact storage class name of the volume.',
      kind: 'string',
      suggest: 'observed',
      paths: ['/spec/storageClassName'],
      read: ({ storageClass }) => storageClass,
    },
  ],
  {
    legacy: {
      available: { field: 'state', value: 'available' },
      bound: { field: 'state', value: 'bound' },
      released: { field: 'state', value: 'released' },
      failed: { field: 'state', value: 'failed' },
    },
  },
);

export const persistentVolumeDefinition: KindDefinition<PersistentVolumeRow> = {
  identity,
  type: typeOf(identity),
  kind: 'PersistentVolume',
  shortNames: ['pv'],
  namespaced: false,
  nouns: { one: 'PersistentVolume', other: 'PersistentVolumes' },
  page: 'persistentvolumes',
  tile: { icon: 'hard-drive', tone: 'blue' },
  model: {
    row: persistentVolumeRow,
    rows: persistentVolumeRows,
    searchText: persistentVolumeSearchText,
    record: persistentVolumeRecord,
  },
  reads: ['/spec/capacity/storage', '/spec/claimRef/namespace', '/spec/claimRef/name', '/spec/storageClassName', '/status/phase'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('capacity', 'Capacity', 'fixed', 75, 'right', 'number'),
    // 121 px holds the longest state word of a volume, `Terminating`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 121, 'left', 'text'),
    column('claim', 'Claim', 'flex', 72, 'left', 'text'),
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
      id: 'capacity',
      sortValue: (row) => row.capacity,
      display: ({ capacity }) =>
        quantityCell(capacity, 'bytes', 'The PersistentVolume states no capacity.'),
    },
    {
      id: 'status',
      sortValue: (row) => row.status?.word,
      display: ({ status }) => statusCell(status, 'The PersistentVolume reports no phase yet.'),
    },
    {
      id: 'claim',
      sortValue: (row) => row.claim,
      display: ({ claim }) => textCell(claim, 'The volume is not claimed.'),
    },
    {
      id: 'storageClass',
      sortValue: (row) => row.storageClass,
      display: ({ storageClass }) => textCell(storageClass, 'The volume names no storage class.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The PersistentVolume has no creation time.'),
    },
  ],
  // The page of one PersistentVolume (`./detail.ts`), drawn by the generic detail page. A volume lives in no namespace: its name alone says which.
  detail: {
    page: 'persistentvolume',
    identity: ['name'],
    overview: persistentVolumeOverview,
    hostDelete: true,
    // A volume is used through the claim it is bound to: the card lists what mounts that claim.
    usedBy: { of: persistentVolumeClaimOf },
    placeExtensions: persistentVolumePlacement,
    tabPoints: [persistentVolumeTabs.id],
  },
};
