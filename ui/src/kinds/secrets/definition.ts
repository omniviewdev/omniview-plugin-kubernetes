import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, textCell } from '../display';
import { member } from '../object';
import { resourceFilters } from '../resourceFilters';

import { secretDataSpec } from './data';
import { secretOverview } from './detail';
import { secretRecord, secretRow, secretRows, secretSearchText, type SecretRow } from './row';
import { useSecretSections } from './sections';

// The Secret definition, as the mock's `PRINTER.Secret` has it (MOCK k8s-resource-definitions.js:738; ch17 K60.3): kubectl prints a name, TYPE, DATA and an age, so the list shows Type, Keys (DATA, the
// mock's word) and Age after the name. What a Secret holds is never read and never shown here: the list knows its name, its type and how many keys it has (`./object.ts`).

const identity = { group: '', version: 'v1', resource: 'secrets' } as const;

export const secretDefinition: KindDefinition<SecretRow> = {
  identity,
  type: typeOf(identity),
  kind: 'Secret',
  shortNames: [],
  namespaced: true,
  nouns: { one: 'Secret', other: 'Secrets' },
  page: 'secrets',
  tile: { icon: 'key-round', tone: 'blue' },
  model: { row: secretRow, rows: secretRows, searchText: secretSearchText, record: secretRecord },
  reads: ['/type', '/immutable', '/data'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('type', 'Type', 'flex', 72, 'left', 'text'),
    column('keys', 'Keys', 'fixed', 50, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(secretRecord, [
      {
        id: 'type',
        label: 'Type',
        aliases: ['Kind'],
        visual: { icon: 'key-round', tone: 'blue' },
        description: 'Match the exact Secret type, including custom types.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/type'],
        read: ({ type }) => type,
      },
      {
        id: 'immutable',
        label: 'Immutable',
        visual: { icon: 'file-cog', tone: 'purple' },
        description: 'Match the immutable setting reported for the Secret.',
        kind: 'choice',
        options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }],
        paths: ['/immutable'],
        read: (_, { immutable }) => (immutable === undefined ? undefined : typeof immutable === 'boolean' ? String(immutable) : null),
      },
    ], { pinned: ['type'], hiddenAnnotationKeys: ['kubectl.kubernetes.io/last-applied-configuration'] }),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'type',
      sortValue: (row) => row.type,
      display: ({ type }) => textCell(type, 'The Secret states no type.'),
    },
    {
      id: 'keys',
      sortValue: (row) => row.keys,
      display: ({ keys }) => countCell(keys, "The Secret's keys could not be read."),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The Secret has no creation time.'),
    },
  ],
  // The page of one Secret (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'secret',
    identity: ['namespace', 'name'],
    overview: secretOverview,
    hostDelete: true,
    // A TLS Secret is named by Ingresses and Gateways: it says so kind by kind.
    // It stands before the certificate card (priority 15), which is read after it.
    usedBy: { byKind: (host) => member(host.record.body, 'type') === 'kubernetes.io/tls', priority: 14 },
    data: secretDataSpec,
    useSections: useSecretSections,
  },
};
