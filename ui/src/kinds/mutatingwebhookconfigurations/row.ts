import { rowModel } from '../rows';

import { webhookConfigurationRowOf, type WebhookConfigurationRow } from './webhooks';

/** What the list holds of one MutatingWebhookConfiguration (`./webhooks.ts`). */
export type MutatingWebhookConfigurationRow = WebhookConfigurationRow;

export const {
  row: mutatingWebhookConfigurationRow,
  rows: mutatingWebhookConfigurationRows,
  searchText: mutatingWebhookConfigurationSearchText,
  record: mutatingWebhookConfigurationRecord,
} = rowModel(webhookConfigurationRowOf, (row) => [row.name, ...(row.services ?? [])], true);
