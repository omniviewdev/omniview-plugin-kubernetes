import { podFacts } from '@omniviewdev/kubernetes-extension-points';
import { defineMenuOffer, definePlugin, hostPoints } from '@omniviewdev/runtime/ui/extensions/v2';

// A second TEST-ONLY contributor to the menu of a Pod, beside `k2a-pod-fixture`. The host shows at most THREE of one contributor's offers in a menu at a time, after their conditions, so that one plugin cannot hide another's. The first
// contributor has exactly three menu offers, one of each action, and these two are the items that depend on something that may not be known or that is not the Pod's: a Pod that meets every condition of all five is then offered all five, and none
// is cut.

// A condition on a SCALAR fact is `equals`, and a fact that is not known is never equal to anything, not even to 0: a Pod that has not reported a restart count (a Pending one) is not offered "No restarts".
const calm = defineMenuOffer(hostPoints.resourceItem, {
  label: 'No restarts',
  facts: podFacts,
  requests: ['name', 'restarts'],
  when: [{ field: 'restarts', equals: 0 }],
  action: { kind: 'info' },
});
// What an Argo plugin would ask: the cluster serves Argo's Applications (the host's `serves` test, which a row's menu is asked too), and the Pod carries the recommended `instance` label (the host's `label` test: whether it has it, never its value).
const argo = defineMenuOffer(hostPoints.resourceItem, {
  label: 'Argo application',
  facts: podFacts,
  requests: ['name'],
  when: [
    { serves: { provider: 'kubernetes', type: 'k8s:argoproj.io/applications' } },
    { label: 'app.kubernetes.io/instance' },
  ],
  action: { kind: 'info' },
});

export default definePlugin({
  id: 'k2a-pod-gates',
  offers: { argo, calm },
});
