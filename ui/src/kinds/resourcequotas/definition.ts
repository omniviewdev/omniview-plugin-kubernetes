import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { resourceQuotaOverview } from './detail';
import {
  resourceQuotaRecord,
  resourceQuotaRow,
  resourceQuotaRows,
  resourceQuotaSearchText,
  type ResourceQuotaRow,
} from './row';

// The ResourceQuota definition, as the mock's `PRINTER.ResourceQuota` has it (MOCK k8s-resource-definitions.js:803-806; ch17 K60.3): after the name, Age, Request and Limit, in the order of the mock's `show`
// (kubectl prints Age last). A Request says `<resource> <used> of <hard>` for each hard limit on `requests.`, and a Limit says the same over `limits.`. The Columns chooser's (Scopes, Pods used, Pod limit)
// wait for the list page to have it.

const identity = { group: '', version: 'v1', resource: 'resourcequotas' } as const;

const hardPaths = ['/status/hard', '/spec/hard'];
const coverageOptions = [{ value: 'present', label: 'Present' }, { value: 'absent', label: 'Absent' }];

export const resourceQuotaDefinition: KindDefinition<ResourceQuotaRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ResourceQuota',
  shortNames: ['quota'],
  namespaced: true,
  nouns: { one: 'ResourceQuota', other: 'ResourceQuotas' },
  page: 'resourcequotas',
  tile: { icon: 'gauge', tone: 'blue' },
  model: { row: resourceQuotaRow, rows: resourceQuotaRows, searchText: resourceQuotaSearchText, record: resourceQuotaRecord },
  reads: ['/spec/hard', '/status/hard', '/status/used'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
    column('request', 'Request', 'flex', 72, 'left', 'text'),
    column('limit', 'Limit', 'flex', 72, 'left', 'text'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(resourceQuotaRecord, [
      {
        id: 'request-coverage',
        label: 'Request coverage',
        visual: { icon: 'ruler', tone: 'blue' },
        description: 'Match whether the quota sets a hard cap on any resource request.',
        kind: 'choice',
        options: coverageOptions,
        paths: hardPaths,
        read: ({ request }) => request === undefined ? 'absent' : 'present',
      },
      {
        id: 'limit-coverage',
        label: 'Limit coverage',
        visual: { icon: 'gauge', tone: 'purple' },
        description: 'Match whether the quota sets a hard cap on any resource limit.',
        kind: 'choice',
        options: coverageOptions,
        paths: hardPaths,
        read: ({ limit }) => limit === undefined ? 'absent' : 'present',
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
      id: 'age',
      sortValue: (row) => row.createdAt,
      display: ({ createdAt }) =>
        ageCell(createdAt, 'The ResourceQuota has no creation time.'),
    },
    // Every piece, joined by a comma and a space; the column cuts what does not fit.
    {
      id: 'request',
      sortValue: (row) => row.request?.join(', '),
      display: ({ request }) => namesCell(request, Infinity, 'The quota sets no requests.'),
    },
    {
      id: 'limit',
      sortValue: (row) => row.limit?.join(', '),
      display: ({ limit }) => namesCell(limit, Infinity, 'The quota sets no limits.'),
    },
  ],
  detail: {
    page: 'resourcequota',
    identity: ['namespace', 'name'],
    overview: resourceQuotaOverview,
    hostDelete: true,
  },
};
