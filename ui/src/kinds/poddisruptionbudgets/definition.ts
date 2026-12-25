import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { podDisruptionBudgetOverview } from './detail';
import {
  podDisruptionBudgetRecord,
  podDisruptionBudgetRow,
  podDisruptionBudgetRows,
  podDisruptionBudgetSearchText,
  type PodDisruptionBudgetRow,
} from './row';

// The PodDisruptionBudget definition, as the mock's `PRINTER.PodDisruptionBudget` has it (MOCK k8s-resource-definitions.js:812; ch17 K60.3): after the name, Allowed disruptions and Age. The wide set (Min
// available, Max unavailable: the columns the mock shows only while its box has room) and the Columns chooser's (Healthy, Desired healthy, Expected Pods) wait for the list page to have them: the list
// contract has no wide set yet, so they are not drawn.

const identity = { group: 'policy', version: 'v1', resource: 'poddisruptionbudgets' } as const;

const filters = resourceFilters(podDisruptionBudgetRecord, [
  {
    id: 'disruption-availability',
    label: 'Disruption availability',
    visual: { icon: 'umbrella', tone: 'blue' },
    description: 'Match the number of disruptions the budget reports as allowed.',
    kind: 'choice',
    options: [
      { value: 'allowed', label: 'At least one allowed' },
      { value: 'none', label: 'None allowed' },
    ],
    paths: ['/status/disruptionsAllowed'],
    read: ({ allowed }) => {
      if (allowed === undefined || !Number.isSafeInteger(allowed) || allowed < 0) return undefined;
      return allowed === 0 ? 'none' : 'allowed';
    },
  },
]);

export const podDisruptionBudgetDefinition: KindDefinition<PodDisruptionBudgetRow> = {
  identity,
  type: typeOf(identity),
  kind: 'PodDisruptionBudget',
  shortNames: ['pdb'],
  namespaced: true,
  nouns: { one: 'PodDisruptionBudget', other: 'PodDisruptionBudgets' },
  page: 'poddisruptionbudgets',
  tile: { icon: 'umbrella', tone: 'blue' },
  model: {
    row: podDisruptionBudgetRow,
    rows: podDisruptionBudgetRows,
    searchText: podDisruptionBudgetSearchText,
    record: podDisruptionBudgetRecord,
  },
  reads: ['/status/disruptionsAllowed'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('allowed', 'Allowed disruptions', 'fixed', 141, 'right', 'number'),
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
      id: 'allowed',
      sortValue: (row) => row.allowed,
      display: ({ allowed }) => countCell(allowed, 'The budget has no status yet.'),
    },
    {
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The PodDisruptionBudget has no creation time.'),
    },
  ],
  detail: {
    page: 'poddisruptionbudget',
    identity: ['namespace', 'name'],
    overview: podDisruptionBudgetOverview,
    hostDelete: true,
  },
};
