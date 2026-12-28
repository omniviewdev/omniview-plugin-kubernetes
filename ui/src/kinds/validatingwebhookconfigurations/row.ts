import { webhookConfigurationRowOf, type WebhookConfigurationRow } from '../mutatingwebhookconfigurations/webhooks';
import { rowModel } from '../rows';

/** What the list holds of one ValidatingWebhookConfiguration (`../mutatingwebhookconfigurations/webhooks.ts`). */
export type ValidatingWebhookConfigurationRow = WebhookConfigurationRow;

export const {
  row: validatingWebhookConfigurationRow,
  rows: validatingWebhookConfigurationRows,
  searchText: validatingWebhookConfigurationSearchText,
  record: validatingWebhookConfigurationRecord,
} = rowModel(webhookConfigurationRowOf, (row) => [row.name, ...(row.services ?? [])], true);
