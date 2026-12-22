import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell, quantityCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { configMapDataSpec } from './data';
import { configMapOverview } from './detail';
import { configMapRecord, configMapRow, configMapRows, configMapSearchText, type ConfigMapRow } from './row';
import { useConfigMapSections } from './sections';

// The ConfigMap definition, as the mock's `PRINTER.ConfigMap` has it (MOCK k8s-resource-definitions.js:735-737; ch17 K60.1 and K60.3): kubectl prints a name, DATA and an age, so the list gets Keys
// (DATA, the mock's word), the first Key names and Size after the name, and Age.

const identity = { group: '', version: 'v1', resource: 'configmaps' } as const;

const UNREADABLE = "The ConfigMap's keys could not be read.";

export const configMapDefinition: KindDefinition<ConfigMapRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ConfigMap',
  shortNames: ['cm'],
  namespaced: true,
  nouns: { one: 'ConfigMap', other: 'ConfigMaps' },
  page: 'configmaps',
  tile: { icon: 'file-cog', tone: 'blue' },
  model: { row: configMapRow, rows: configMapRows, searchText: configMapSearchText, record: configMapRecord },
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('keys', 'Keys', 'fixed', 50, 'right', 'number'),
    column('names', 'Key names', 'flex', 72, 'left', 'text'),
    column('size', 'Size', 'fixed', 58, 'right', 'number'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(configMapRecord, [
      {
        id: 'immutable',
        label: 'Immutable',
        visual: { icon: 'file-cog', tone: 'blue' },
        description: 'Match the immutable setting reported for the ConfigMap.',
        kind: 'choice',
        options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }],
        paths: ['/immutable'],
        read: (_, body) => {
          const flag = body.value.immutable;
          if (flag === undefined) return undefined;
          if (flag.kind !== 'bool') return null;
          return flag.value ? 'true' : 'false';
        },
      },
    ], {
      dataKeys: {
        label: 'Data key',
        aliases: ['Key', 'Keys', 'Entry'],
        description: 'Match whether a data key is present or missing. Values are never read.',
      },
    }),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'keys',
      sortValue: (row) => row.keys,
      display: ({ keys }) => countCell(keys, UNREADABLE),
    },
    // The first three names and the number of the rest, as the mock's `listText` with `max: 3`; the whole list is the tip.
    {
      id: 'names',
      sortValue: (row) => row.names?.join(', '),
      display: ({ names }) =>
        namesCell(names, 3, names === undefined ? UNREADABLE : 'The ConfigMap holds no keys.'),
    },
    {
      id: 'size',
      sortValue: (row) => row.size,
      display: ({ size }) => quantityCell(size, 'bytes', UNREADABLE),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The ConfigMap has no creation time.'),
    },
  ],
  // The page of one ConfigMap (`./detail.ts`), drawn by the generic detail page.
  detail: {
    page: 'configmap',
    identity: ['namespace', 'name'],
    overview: configMapOverview,
    hostDelete: true,
    usedBy: true,
    data: configMapDataSpec,
    useSections: useConfigMapSections,
  },
};
