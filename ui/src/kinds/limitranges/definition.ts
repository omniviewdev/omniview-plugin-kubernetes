import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { limitRangeOverview } from './detail';
import { limitRangeRecord, limitRangeRow, limitRangeRows, limitRangeSearchText, type LimitRangeRow } from './row';

// The LimitRange definition, as the mock's `PRINTER.LimitRange` has it (MOCK k8s-resource-definitions.js:807; ch17 K60.1 and K60.3): after the name, Items (the mock's `limitsCount`: the entries of
// `spec.limits`), Types (its `scopes`: the type of each entry) and Age. kubectl prints only a name and the time the object was made, so the mock names the first two itself.

const identity = { group: '', version: 'v1', resource: 'limitranges' } as const;

// A LimitRange can name several types; each scalar facet tests one type's presence.
const limitTypes = [
  { id: 'container-limits', label: 'Container limits', type: 'Container', visual: { icon: 'ruler', tone: 'blue' } },
  { id: 'pod-limits', label: 'Pod limits', type: 'Pod', visual: { icon: 'box', tone: 'purple' } },
  { id: 'pvc-limits', label: 'PVC limits', type: 'PersistentVolumeClaim', visual: { icon: 'hard-drive', tone: 'blue' } },
] as const;
const typeOptions = [{ value: 'present', label: 'Present' }, { value: 'absent', label: 'Absent' }];

export const limitRangeDefinition: KindDefinition<LimitRangeRow> = {
  identity,
  type: typeOf(identity),
  kind: 'LimitRange',
  shortNames: ['limits'],
  namespaced: true,
  nouns: { one: 'LimitRange', other: 'LimitRanges' },
  page: 'limitranges',
  tile: { icon: 'ruler', tone: 'blue' },
  model: { row: limitRangeRow, rows: limitRangeRows, searchText: limitRangeSearchText, record: limitRangeRecord },
  reads: ['/spec/limits/*/type'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('items', 'Items', 'fixed', 54, 'right', 'number'),
    column('types', 'Types', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(limitRangeRecord, limitTypes.map(({ id, label, type, visual }) => ({
      id,
      label,
      visual,
      description: `Match whether the LimitRange has an item of type ${type}.`,
      kind: 'choice' as const,
      options: typeOptions,
      paths: ['/spec/limits/*/type'],
      read: ({ items, types }: LimitRangeRow) => items === undefined ? undefined : types?.includes(type) ? 'present' : 'absent',
    }))),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'items',
      sortValue: (row) => row.items,
      display: ({ items }) => countCell(items, 'The LimitRange states no limits.'),
    },
    // The first three types and the number of the rest, as the mock's `listText` with `max: 3`; the whole list is the tip.
    {
      id: 'types',
      sortValue: (row) => row.types?.join(', '),
      display: ({ types }) => namesCell(types, 3, 'The LimitRange names no types.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The LimitRange has no creation time.'),
    },
  ],
  detail: {
    page: 'limitrange',
    identity: ['namespace', 'name'],
    overview: limitRangeOverview,
    hostDelete: true,
  },
};
