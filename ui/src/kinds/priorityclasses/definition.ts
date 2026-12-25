import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, flagCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { priorityClassOverview } from './detail';
import {
  priorityClassRecord,
  priorityClassRow,
  priorityClassRows,
  priorityClassSearchText,
  type PriorityClassRow,
} from './row';

// The PriorityClass definition, as the mock's printer has it (MOCK k8s-resource-definitions.js; `mock-sorts.json`) and kubectl lists it (`get priorityclasses`: VALUE, GLOBAL-DEFAULT, AGE): after the name, Value, Global default and Age. The
// Columns chooser's Preemption policy waits for the list page to have it. A PriorityClass lives in no namespace and has no state word.

const identity = { group: 'scheduling.k8s.io', version: 'v1', resource: 'priorityclasses' } as const;

export const priorityClassDefinition: KindDefinition<PriorityClassRow> = {
  identity,
  type: typeOf(identity),
  kind: 'PriorityClass',
  shortNames: ['pc'],
  namespaced: false,
  nouns: { one: 'PriorityClass', other: 'PriorityClasses' },
  page: 'priorityclasses',
  // The mock's glyph is Lucide `arrow-up-wide-narrow`, which the kit's registry has since G1.
  tile: { icon: 'arrow-up-wide-narrow', tone: 'blue' },
  model: { row: priorityClassRow, rows: priorityClassRows, searchText: priorityClassSearchText, record: priorityClassRecord },
  reads: ['/value', '/globalDefault', '/preemptionPolicy', '/description'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('value', 'Value', 'fixed', 112, 'right', 'number'),
    column('globalDefault', 'Global default', 'fixed', 112, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(priorityClassRecord, [
      {
        id: 'globalDefault',
        label: 'Global default',
        visual: { icon: 'check', tone: 'teal' },
        description: 'Match whether the class is the one that Pods which name none get.',
        kind: 'choice',
        options: [
          { value: 'true', label: 'Yes' },
          { value: 'false', label: 'No' },
        ],
        paths: ['/globalDefault'],
        read: ({ globalDefault }) => (globalDefault === undefined ? undefined : globalDefault ? 'true' : 'false'),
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
      id: 'value',
      sortValue: (row) => row.value,
      display: ({ value }) => countCell(value, 'The PriorityClass states no value.'),
    },
    {
      id: 'globalDefault',
      sortValue: (row) => (row.globalDefault === undefined ? undefined : row.globalDefault ? 'Yes' : 'No'),
      display: ({ globalDefault }) => flagCell(globalDefault, 'The PriorityClass cannot be read.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) => ageCell(createdAt, 'The PriorityClass has no creation time.'),
    },
  ],
  // The page of one PriorityClass (`./detail.ts`), drawn by the generic detail page. The Pods and workloads that name it are one step up the history, grouped under what makes them, in every namespace.
  detail: {
    page: 'priorityclass',
    identity: ['name'],
    overview: priorityClassOverview,
    hostDelete: true,
    // The API server reserves the `system-` prefix for the classes of the cluster's own parts.
    readOnly: (name) => (name.startsWith('system-') ? 'Kubernetes made this PriorityClass for its own parts, so it is read-only.' : undefined),
    usedBy: true,
  },
};
