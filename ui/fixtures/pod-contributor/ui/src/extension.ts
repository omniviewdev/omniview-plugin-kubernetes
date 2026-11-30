import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import {
  defineMenuOffer,
  defineOffer,
  definePlugin,
  defineViewOffer,
} from '@omniviewdev/runtime/ui/extensions/v1';

// A TEST-ONLY contributor to the Pod points of the Kubernetes plugin, the way another plugin (Argo's, say) writes one: an offer is one thing it gives and names where it will appear and what it needs to know first; it
// is built with the host's packager from the owner's published package (`@omniviewdev/kubernetes-extension-points`), never from the owner's pages. It exists to be built, decoded and bound by the plugin's tests and,
// packaged (`package.mjs`), installed beside the plugin in a real host. It has no backend, so nothing here reads data of its own; a plugin that has one reads it through the copy of the runtime the host binds to it.
// Nothing in this directory is part of the plugin's bundle, and nothing of the plugin imports it.

// A TAB on every Pod, and one only on a Pod that has a container called `web`: a condition on a LIST fact is `includes`.
const facts = defineViewOffer(podTabs.protocol, {
  label: 'Fixture facts',
  requests: [
    'name',
    'namespace',
    'uid',
    'phase',
    'status',
    'node',
    'podIP',
    'ownerKind',
    'ownerName',
    'serviceAccount',
    'containers',
    'restarts',
    'labelKeys',
    'appInstance',
    'defaultContainer',
    'capabilities',
  ],
  targets: [podTabs],
});
const web = defineViewOffer(podTabs.protocol, {
  label: 'Web container',
  requests: ['name', 'containers'],
  targets: [{ point: podTabs, when: [{ field: 'containers', includes: 'web' }] }],
});

// MENU items, one of each kind of action. `info` tells a result as a notice; `openView` opens the tab above, on the page of the Pod, from a row or from the page's header; `command` runs code, after the host's own question.
// A condition on a SCALAR fact is `equals`, and a fact that is not known is never equal to anything, not even to 0: a Pod that has not reported a restart count is not offered "No restarts".
const describe = defineMenuOffer(podActions.protocol, {
  label: 'Describe Pod',
  requests: ['name', 'namespace', 'phase', 'node'],
  targets: [podActions],
  action: { kind: 'info' },
});
const calm = defineMenuOffer(podActions.protocol, {
  label: 'No restarts',
  requests: ['name', 'restarts'],
  targets: [{ point: podActions, when: [{ field: 'restarts', equals: 0 }] }],
  action: { kind: 'info' },
});
const openFacts = defineMenuOffer(podActions.protocol, {
  label: 'Open fixture facts',
  requests: ['phase'],
  targets: [{ point: podActions, when: [{ field: 'phase', equals: 'Running' }] }],
  action: { kind: 'openView', point: podTabs, offer: 'facts' },
});
const record = defineMenuOffer(podActions.protocol, {
  label: 'Record Pod…',
  requests: ['name', 'namespace', 'phase', 'containers'],
  targets: [
    {
      point: podActions,
      when: [
        { field: 'phase', equals: 'Running' },
        { field: 'containers', includes: 'web' },
      ],
    },
  ],
  action: {
    kind: 'command',
    confirm: {
      title: 'Record this Pod',
      body: 'The fixture notes the Pod you chose and nothing else. Nothing in the cluster is changed.',
      verb: 'Record',
    },
  },
});
// What an Argo plugin would ask: the cluster serves Argo's API group, and the Pod carries the recommended `instance` label (whose value, the Application's name, it is then given).
const argo = defineMenuOffer(podActions.protocol, {
  label: 'Argo application',
  requests: ['appInstance', 'labelKeys', 'capabilities'],
  targets: [
    {
      point: podActions,
      when: [
        { field: 'capabilities', includes: 'argo' },
        { field: 'labelKeys', includes: 'app.kubernetes.io/instance' },
      ],
    },
  ],
  action: { kind: 'info' },
});

// A CARD in the Overview of a Pod that is running (an Overview card has the five facts every Pod with a phase has).
const card = defineOffer(podOverview.protocol, {
  label: 'Fixture card',
  requests: ['name', 'phase', 'status'],
  targets: [{ point: podOverview, when: [{ field: 'phase', equals: 'Running' }] }],
});

export default definePlugin({
  id: 'k2a-pod-fixture',
  offers: { facts, web, describe, calm, 'open-facts': openFacts, record, argo, card },
});
