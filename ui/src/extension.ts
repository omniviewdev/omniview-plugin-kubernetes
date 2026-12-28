import {
  clusterOverview,
  connectionActions,
  deploymentFacts,
  podFacts,
  serviceFacts,
  sidebarTools,
  terminalActions,
} from '@omniviewdev/kubernetes-extension-points';
import { definePlugin } from '@omniviewdev/runtime/ui/extensions/v2';

export default definePlugin({
  id: 'kubernetes',
  points: [sidebarTools, terminalActions, connectionActions, clusterOverview],
  facts: [podFacts, deploymentFacts, serviceFacts],
});
