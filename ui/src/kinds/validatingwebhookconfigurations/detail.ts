import { overviewModel } from '../detail/overview';
import { webhookConfigurationOverview } from '../mutatingwebhookconfigurations/webhooks';

import { validatingWebhookConfigurationRow } from './row';

export const validatingWebhookConfigurationOverview = overviewModel((host, resolve) => webhookConfigurationOverview(host, validatingWebhookConfigurationRow(host), resolve));
