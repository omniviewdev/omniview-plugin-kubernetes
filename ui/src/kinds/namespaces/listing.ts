import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, statusCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import {
  namespaceRecord,
  namespaceRow,
  namespaceRows,
  namespaceSearchText,
  type NamespaceRow,
} from './row';

// The Namespace definition, as the mock's `PRINTER.Namespace` has it (MOCK k8s-resource-definitions.js:803-806; ch17 K60.3): after the name, Status and Age. The wide set (Labels) and the Columns chooser's
// (Finalizers, Marked for deletion) wait for the list page to have them. Namespace reads are cluster-scoped. This is the definition without the Namespace's page (`./definition.ts`), for what only reads the list: the page reads the
// lists of the workloads, which a part of it would otherwise import again.

const identity = { group: '', version: 'v1', resource: 'namespaces' } as const;

const filters = resourceFilters(
  namespaceRecord,
  [
    {
      id: 'state',
      label: 'Status',
      aliases: ['State'],
      visual: { icon: 'activity', tone: 'purple' },
      description: 'Match the displayed namespace state, including namespaces marked for deletion.',
      kind: 'choice',
      options: [
        { value: 'active', label: 'Active', visual: { role: 'healthy' } },
        { value: 'terminating', label: 'Terminating', visual: { role: 'progress' } },
      ],
      paths: ['/metadata/deletionTimestamp', '/status/phase'],
      read: ({ status }) => {
        if (status?.word === 'Active') return 'active';
        return status?.word === 'Terminating' ? 'terminating' : undefined;
      },
    },
  ],
  {
    legacy: {
      active: { field: 'state', value: 'active' },
      terminating: { field: 'state', value: 'terminating' },
    },
  },
);

export const namespaceListing: KindDefinition<NamespaceRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Namespace',
  shortNames: ['ns'],
  namespaced: false,
  nouns: { one: 'Namespace', other: 'Namespaces' },
  page: 'namespaces',
  tile: { icon: 'folder-tree', tone: 'blue' },
  model: {
    row: namespaceRow,
    rows: namespaceRows,
    searchText: namespaceSearchText,
    record: namespaceRecord,
  },
  reads: ['/status/phase'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    // 121 px holds the longest state word of a Namespace, `Terminating`, with its glyph (the mock's worksheet: 7.2 px a character plus 42).
    column('status', 'Status', 'fixed', 121, 'left', 'text'),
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
      display: ({ status }) => statusCell(status, 'The Namespace reports no phase.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The Namespace has no creation time.'),
    },
  ],
};
