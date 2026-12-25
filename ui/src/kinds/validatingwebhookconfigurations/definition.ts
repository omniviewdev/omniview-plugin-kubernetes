import { column, typeOf, type KindDefinition } from '../definition';
import { ageCell, countCell, namesCell } from '../display';
import { resourceFilters } from '../resourceFilters';

import { validatingWebhookConfigurationOverview } from './detail';
import { validatingWebhookConfigurationRecord, validatingWebhookConfigurationRow, validatingWebhookConfigurationRows, validatingWebhookConfigurationSearchText, type ValidatingWebhookConfigurationRow } from './row';

// The ValidatingWebhookConfiguration definition, as the mock's `PRINTER.ValidatingWebhookConfiguration` has it, with the columns the first UI showed: after the name, Webhooks, Services, Failure policy, Side effects and Age.

const identity = { group: 'admissionregistration.k8s.io', version: 'v1', resource: 'validatingwebhookconfigurations' } as const;

export const validatingWebhookConfigurationDefinition: KindDefinition<ValidatingWebhookConfigurationRow> = {
  identity,
  type: typeOf(identity),
  kind: 'ValidatingWebhookConfiguration',
  shortNames: [],
  namespaced: false,
  nouns: { one: 'ValidatingWebhookConfiguration', other: 'ValidatingWebhookConfigurations' },
  page: 'validatingwebhookconfigurations',
  tile: { icon: 'list-checks', tone: 'blue' },
  model: { row: validatingWebhookConfigurationRow, rows: validatingWebhookConfigurationRows, searchText: validatingWebhookConfigurationSearchText, record: validatingWebhookConfigurationRecord },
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
    filters: resourceFilters<ValidatingWebhookConfigurationRow>(validatingWebhookConfigurationRecord, []),
  },
  fields: [
    { id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) },
    { id: 'webhooks', sortValue: (row) => row.webhooks, display: ({ webhooks }) => countCell(webhooks, 'The configuration cannot be read.') },
    { id: 'services', sortValue: (row) => row.services?.join(', '), display: ({ services }) => namesCell(services, 2, 'No webhook calls a Service.') },
    { id: 'failurePolicy', sortValue: (row) => row.failurePolicies?.join(', '), display: ({ failurePolicies }) => namesCell(failurePolicies, 3, 'The configuration has no webhooks.') },
    { id: 'sideEffects', sortValue: (row) => row.sideEffects?.join(', '), display: ({ sideEffects }) => namesCell(sideEffects, 3, 'The configuration has no webhooks.') },
    { id: 'age', sortValue: (row) => row.createdAt, display: ({ createdAt }) => ageCell(createdAt, 'The ValidatingWebhookConfiguration has no creation time.') },
  ],
  detail: {
    page: 'validatingwebhookconfiguration',
    identity: ['name'],
    overview: validatingWebhookConfigurationOverview,
    hostDelete: true,
  },
};
