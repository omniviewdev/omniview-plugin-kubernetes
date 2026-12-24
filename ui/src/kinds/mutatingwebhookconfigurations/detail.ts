import { overviewModel } from '../detail/overview';

import { mutatingWebhookConfigurationRow } from './row';
import { webhookConfigurationOverview } from './webhooks';

export const mutatingWebhookConfigurationOverview = overviewModel((host, resolve) => webhookConfigurationOverview(host, mutatingWebhookConfigurationRow(host), resolve));
