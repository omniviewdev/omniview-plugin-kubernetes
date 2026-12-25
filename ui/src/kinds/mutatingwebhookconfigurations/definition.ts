import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { mutatingWebhookConfigurationOverview } from './detail';
import { mutatingWebhookConfigurationRecord, mutatingWebhookConfigurationRow, mutatingWebhookConfigurationRows, mutatingWebhookConfigurationSearchText, type MutatingWebhookConfigurationRow } from './row';

// The MutatingWebhookConfiguration definition, as the mock's `PRINTER.MutatingWebhookConfiguration` has it, with the columns the first UI showed: after the name, Webhooks, Services, Failure policy, Side effects and Age.

const identity = { group: 'admissionregistration.k8s.io', version: 'v1', resource: 'mutatingwebhookconfigurations' } as const;

export const mutatingWebhookConfigurationDefinition: KindDefinition<MutatingWebhookConfigurationRow> = {
  identity,
  type: typeOf(identity),
  kind: 'MutatingWebhookConfiguration',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'MutatingWebhookConfiguration', other: 'MutatingWebhookConfigurations' },
  page: 'mutatingwebhookconfigurations',
  tile: { icon: 'webhook', tone: 'blue' },
  model: { row: mutatingWebhookConfigurationRow, rows: mutatingWebhookConfigurationRows, searchText: mutatingWebhookConfigurationSearchText, record: mutatingWebhookConfigurationRecord },
  reads: ['/webhooks/*/name', '/webhooks/*/clientConfig', '/webhooks/*/failurePolicy', '/webhooks/*/sideEffects', '/webhooks/*/rules'],
  columns: [
    column('name', 'Name', 'id', 160, 'left', 'text', { required: true }),
    column('webhooks', 'Webhooks', 'fixed', 88, 'right', 'number'),
    column('services', 'Services', 'flex', 144, 'left', 'text'),
    column('failurePolicy', 'Failure policy', 'flex', 112, 'left', 'text'),
    column('sideEffects', 'Side effects', 'flex', 112, 'left', 'text'),
    column('age', 'Age', 'fixed', 59, 'left', 'time'),
  ],
  list: {
    defaultSort: { id: 'name', direction: 'asc' },
    identity: { tail: () => 0 },
    filters: resourceFilters<MutatingWebhookConfigurationRow>(mutatingWebhookConfigurationRecord, []),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'webhooks', sortValue: (row) => row.webhooks, display: ({ webhooks }) => countCell(webhooks, 'The configuration cannot be read.') },
    { id: 'services', sortValue: (row) => row.services?.join(', '), display: ({ services }) => namesCell(services, 2, 'No webhook calls a Service.') },
    { id: 'failurePolicy', sortValue: (row) => row.failurePolicies?.join(', '), display: ({ failurePolicies }) => namesCell(failurePolicies, 3, 'The configuration has no webhooks.') },
    { id: 'sideEffects', sortValue: (row) => row.sideEffects?.join(', '), display: ({ sideEffects }) => namesCell(sideEffects, 3, 'The configuration has no webhooks.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The MutatingWebhookConfiguration has no creation time.') },
  ],
  detail: {
    page: 'mutatingwebhookconfiguration',
    identity: ['name'],
    overview: mutatingWebhookConfigurationOverview,
    hostDelete: true,
  },
};
