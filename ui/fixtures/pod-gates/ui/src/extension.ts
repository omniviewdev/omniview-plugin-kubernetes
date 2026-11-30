import { podActions } from '@omniviewdev/kubernetes-extension-points';
import { defineMenuOffer, definePlugin } from '@omniviewdev/runtime/ui/extensions/v1';

// A second TEST-ONLY contributor to the Pod menu, beside `k2a-pod-fixture`. The host shows at most THREE of one contributor's offers in a menu at a time (`SOURCE_LIMIT`, after their conditions, in the ASCII order of the offers'
// IDs: `docs/ui-next/slices/extension-runtime-v1.md`, "Visible fan-out"), so that one plugin cannot hide another's. The first contributor has exactly three menu offers, one of each action, and these two are the items that depend on
// something that may not be known or that is not the Pod's: a Pod that meets every condition of all five is then offered all five, and none is cut.

// A condition on a SCALAR fact is `equals`, and a fact that is not known is never equal to anything, not even to 0: a Pod that has not reported a restart count (a Pending one) is not offered "No restarts".
const calm = defineMenuOffer(podActions.protocol, {
  label: 'No restarts',
  requests: ['name', 'restarts'],
  targets: [{ point: podActions, when: [{ field: 'restarts', equals: 0 }] }],
  action: { kind: 'info' },
});
// What an Argo plugin would ask: the cluster serves Argo's API group (`clusterCapabilities`, which is the cluster's and not the Pod's, and which a row's menu is given too), and the Pod carries the recommended `instance` label
// (whose value, the Application's name, it is then given).
const argo = defineMenuOffer(podActions.protocol, {
  label: 'Argo application',
  requests: ['appInstance', 'labelKeys', 'clusterCapabilities'],
  targets: [
    {
      point: podActions,
      when: [
        { field: 'clusterCapabilities', includes: 'argo' },
        { field: 'labelKeys', includes: 'app.kubernetes.io/instance' },
      ],
    },
  ],
  action: { kind: 'info' },
});

export default definePlugin({
  id: 'k2a-pod-gates',
  offers: { argo, calm },
});
