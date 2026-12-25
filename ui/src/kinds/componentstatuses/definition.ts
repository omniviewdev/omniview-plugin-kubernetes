import { column, typeOf, type KindDefinition } from '../definition';
import { statusCell, textCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { componentStatusOverview } from './detail';
import { componentStatusRecord, componentStatusRow, componentStatusRows, componentStatusSearchText, type ComponentStatusRow } from './row';

// The ComponentStatus definition, as the mock's `PRINTER.ComponentStatus` has it and kubectl lists it: after the name, Status, Message and Error. A ComponentStatus has no creation time, so no Age.
// The API is deprecated since Kubernetes 1.19 and the server still answers it; its page says so.

const identity = { group: '', version: 'v1', resource: 'componentstatuses' } as const;

export const componentStatusDefinition: KindDefinition<ComponentStatusRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ComponentStatus',
  shortNames: ['cs'],
  namespaced: false,
  nouns: { one: 'ComponentStatus', other: 'ComponentStatuses' },
  page: 'componentstatuses',
  tile: { icon: 'heart-pulse', tone: 'blue' },
  model: { row: componentStatusRow, rows: componentStatusRows, searchText: componentStatusSearchText, record: componentStatusRecord },
  reads: ['/conditions'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('status', 'Status', 'fixed', 121, 'left', 'text'),
    column('message', 'Message', 'flex', 120, 'left', 'text'),
    column('error', 'Error', 'flex', 120, 'left', 'text'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters(componentStatusRecord, [
      {
        id: 'state',
        label: 'Status',
        aliases: ['State'],
        visual: { icon: 'activity', tone: 'purple' },
        description: 'Match the health the API server reports.',
        kind: 'choice',
        options: [
          { value: 'healthy', label: 'Healthy', visual: { role: 'healthy' } },
          { value: 'unhealthy', label: 'Unhealthy', visual: { role: 'error' } },
          { value: 'unknown', label: 'Unknown', visual: { role: 'attention' } },
        ],
        paths: ['/conditions/*/type', '/conditions/*/status'],
        read: ({ status }) => status?.word.toLowerCase(),
      },
    ]),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'status', sortValue: (row) => row.status?.word, display: ({ status }) => statusCell(status, 'The component reports no health.') },
    { id: 'message', sortValue: (row) => row.message, display: ({ message }) => textCell(message, 'The component reports no message.') },
    { id: 'error', sortValue: (row) => row.error, display: ({ error }) => textCell(error, 'The component reports no error.') },
  ],
  detail: {
    page: 'componentstatus',
    identity: ['name'],
    overview: componentStatusOverview,
    readOnly: () => 'The cluster reports this health check itself, so it is read-only.',
  },
};
