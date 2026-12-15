import { STORAGE_USERS } from '../../related/plan';
import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, flagCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { storageClassOverview } from './detail';
import {
  storageClassRecord,
  storageClassRow,
  storageClassRows,
  storageClassSearchText,
  type StorageClassRow,
} from './row';

// The StorageClass definition, as the mock's `PRINTER.StorageClass` has it (MOCK k8s-resource-definitions.js:834-837; ch17 K60.3): after the name, Provisioner, Reclaim policy, Binding mode, Expansion and Age.
// The Columns chooser's (Default, Mount options) wait for the list page to have them. A StorageClass lives in no namespace and has no state.

const identity = { group: 'storage.k8s.io', version: 'v1', resource: 'storageclasses' } as const;

const filters = resourceFilters(storageClassRecord, [
  {
    id: 'provisioner',
    label: 'Provisioner',
    visual: { icon: 'hard-drive', tone: 'blue' },
    description: 'Match the exact provisioner name.',
    kind: 'string',
    suggest: 'observed',
    paths: ['/provisioner'],
    read: ({ provisioner }) => provisioner,
  },
  {
    id: 'reclaimPolicy',
    label: 'Reclaim policy',
    visual: { icon: 'rotate-ccw', tone: 'orange' },
    description: 'Match what happens to provisioned volumes when their claims are deleted.',
    kind: 'choice',
    options: [
      { value: 'Delete', label: 'Delete' },
      { value: 'Retain', label: 'Retain' },
    ],
    paths: ['/reclaimPolicy'],
    read: ({ reclaimPolicy }) => reclaimPolicy,
  },
  {
    id: 'binding',
    label: 'Binding mode',
    visual: { icon: 'clock', tone: 'purple' },
    description: 'Match when volumes bind to claims.',
    kind: 'choice',
    options: [
      { value: 'Immediate', label: 'Immediate' },
      { value: 'WaitForFirstConsumer', label: 'WaitForFirstConsumer' },
    ],
    paths: ['/volumeBindingMode'],
    read: ({ binding }) => binding,
  },
  {
    id: 'expansion',
    label: 'Expansion',
    visual: { icon: 'arrow-up', tone: 'teal' },
    description: 'Match whether claims can expand their volumes.',
    kind: 'choice',
    options: [
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ],
    paths: ['/allowVolumeExpansion'],
    read: ({ expansion }) => (expansion === undefined ? undefined : expansion ? 'true' : 'false'),
  },
]);

export const storageClassDefinition: KindDefinition<StorageClassRow> = {
  identity,
  type: typeOf(identity),
  kind: 'StorageClass',
  namespaced: false,
  nouns: { one: 'StorageClass', other: 'StorageClasses' },
  page: 'storageclasses',
  // The mock's glyph is Lucide `archive`, which the kit's registry has since the landing parts (host #765).
  tile: { icon: 'archive', tone: 'blue' },
  model: {
    row: storageClassRow,
    rows: storageClassRows,
    searchText: storageClassSearchText,
    record: storageClassRecord,
  },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('provisioner', 'Provisioner', 'flex', 72, 'left', 'text'),
    column('reclaimPolicy', 'Reclaim policy', 'flex', 72, 'left', 'text'),
    column('binding', 'Binding mode', 'flex', 72, 'left', 'text'),
    column('expansion', 'Expansion', 'fixed', 97, 'left', 'text'),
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
      id: 'provisioner',
      sortValue: (row) => row.provisioner,
      display: ({ provisioner }) =>
        textCell(provisioner, 'The StorageClass states no provisioner.'),
    },
    {
      id: 'reclaimPolicy',
      sortValue: (row) => row.reclaimPolicy,
      display: ({ reclaimPolicy }) =>
        textCell(reclaimPolicy, 'The StorageClass states no reclaim policy.'),
    },
    {
      id: 'binding',
      sortValue: (row) => row.binding,
      display: ({ binding }) =>
        textCell(binding, 'The StorageClass states no volume binding mode.'),
    },
    // Yes or No as the mock says it; the sort is by those words.
    {
      id: 'expansion',
      sortValue: (row) => (row.expansion === undefined ? undefined : row.expansion ? 'Yes' : 'No'),
      display: ({ expansion }) => flagCell(expansion, 'The StorageClass cannot be read.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }, now) =>
        ageCell(createdAt, now, 'The StorageClass has no creation time.'),
    },
  ],
  // The page of one StorageClass (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'storageclass',
    identity: ['name'],
    overview: storageClassOverview,
    hostDelete: true,
    // The claims that ask for the class and the volumes made for it are one step up the history: no Pod is named, so the host need follow only the two kinds.
    usedBy: { up: 1, follows: ['k8s:/persistentvolumeclaims', 'k8s:/persistentvolumes'], users: STORAGE_USERS },
  },
};
