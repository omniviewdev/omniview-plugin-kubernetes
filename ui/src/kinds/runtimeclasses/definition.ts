import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { runtimeClassOverview } from './detail';
import {
  runtimeClassRecord,
  runtimeClassRow,
  runtimeClassRows,
  runtimeClassSearchText,
  type RuntimeClassRow,
} from './row';

// The RuntimeClass definition, as the mock's printer has it (MOCK k8s-resource-definitions.js; `mock-sorts.json`) and kubectl lists it (`get runtimeclasses`: HANDLER and AGE): after the name, Handler and Age. The Columns chooser's overhead and
// node selector wait for the list page to have them. A RuntimeClass lives in no namespace and has no state word.

const identity = { group: 'node.k8s.io', version: 'v1', resource: 'runtimeclasses' } as const;

export const runtimeClassDefinition: KindDefinition<RuntimeClassRow> = {
  identity,
  type: typeOf(identity),
  kind: 'RuntimeClass',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'RuntimeClass', other: 'RuntimeClasses' },
  page: 'runtimeclasses',
  // The mock's glyph is Lucide `cpu`, which the kit's registry has since G1.
  tile: { icon: 'cpu', tone: 'blue' },
  model: { row: runtimeClassRow, rows: runtimeClassRows, searchText: runtimeClassSearchText, record: runtimeClassRecord },
  reads: ['/handler'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('handler', 'Handler', 'flex', 72, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(runtimeClassRecord, [
      {
        id: 'handler',
        label: 'Handler',
        visual: { icon: 'cpu', tone: 'blue' },
        description: 'Match the handler the runtime runs the class with.',
        kind: 'string',
        suggest: 'observed',
        paths: ['/handler'],
        read: ({ handler }) => handler,
      },
    ]),
  },
  fields: [
    {
      id: 'name',
      sortValue: (row) => row.name,
      display: (row) => ({ kind: 'text', text: row.name }),
    },
    {
      id: 'handler',
      sortValue: (row) => row.handler,
      display: ({ handler }) => textCell(handler, 'The RuntimeClass names no handler.', true),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The RuntimeClass has no creation time.'),
    },
  ],
  // The page of one RuntimeClass (`./detail.ts`), drawn by the generic detail page. The Pods and workloads that name it are one step up the history, grouped under what makes them, in every namespace.
  detail: {
    page: 'runtimeclass',
    identity: ['name'],
    overview: runtimeClassOverview,
    hostDelete: true,
    usedBy: true,
  },
};
