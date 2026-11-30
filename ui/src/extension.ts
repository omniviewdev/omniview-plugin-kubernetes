import {
  clusterOverview,
  connectionActions,
  deploymentActions,
  deploymentTabs,
  podActions,
  podOverview,
  podTabs,
  serviceActions,
  serviceTabs,
  sidebarTools,
  terminalActions,
} from '@omniviewdev/kubernetes-extension-points';
import { definePlugin } from '@omniviewdev/runtime/ui/extensions/v1';

export default definePlugin({
  id: 'kubernetes',
  points: [
    deploymentTabs,
    serviceTabs,
    sidebarTools,
    terminalActions,
    podTabs,
    podActions,
    podOverview,
    deploymentActions,
    serviceActions,
    connectionActions,
    clusterOverview,
  ],
});
