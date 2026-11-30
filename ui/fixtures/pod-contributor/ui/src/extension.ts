import { podActions, podOverview, podTabs } from '@omniviewdev/kubernetes-extension-points';
import {
  defineMenuOffer,
  defineOffer,
  definePlugin,
  defineViewOffer,
} from '@omniviewdev/runtime/ui/extensions/v1';

// A TEST-ONLY contributor to the Pod points of the Kubernetes plugin, the way another plugin (Argo's, say) writes one: an offer is one thing it gives and names where it will appear and what it needs to know first; it
// is built with the host's packager from the owner's published package (`@omniviewdev/kubernetes-extension-points`), never from the owner's pages. It exists to be built, decoded and bound by the plugin's tests and,
// packaged (`ui/fixtures/package.mjs`), installed beside the plugin in a real host. It has no backend, so nothing here reads data of its own; a plugin that has one reads it through the copy of the runtime the host binds to it.
// Nothing in this directory is part of the plugin's bundle, and nothing of the plugin imports it.
//
// The host shows at most THREE of one contributor's offers in a menu, in a strip of tabs or in an Overview at a time (`SOURCE_LIMIT`: after their conditions, in the ASCII order of the offers' IDs; `docs/ui-next/slices/extension-runtime-v1.md`,
// "Visible fan-out"), so that one plugin cannot hide another's. This contributor has three menu offers, one of each action, and no more, so that a Pod that meets all their conditions is offered all three. The items that depend on a
// fact that may not be known and on what the connection serves are in `ui/fixtures/pod-gates`, a second contributor: a fourth menu offer here would have hidden the last one by ID, the command, on a plain Deployment Pod.

// EVERY fact the Pod points publish: what the tab and the second card ask for, so that a real host can be seen to publish each one.
const everyFact = [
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
  'appName',
  'appInstance',
  'appVersion',
  'appComponent',
  'appPartOf',
  'appManagedBy',
  'managedBy',
  'defaultContainer',
  'clusterCapabilities',
  'createdAt',
] as const;

// A TAB on every Pod that asks for EVERY fact the point publishes, and one only on a Pod that has a container called `web`: a condition on a LIST fact is `includes`.
const facts = defineViewOffer(podTabs.protocol, {
  label: 'Fixture facts',
  requests: everyFact,
  targets: [podTabs],
});
const web = defineViewOffer(podTabs.protocol, {
  label: 'Web container',
  requests: ['name', 'containers'],
  targets: [{ point: podTabs, when: [{ field: 'containers', includes: 'web' }] }],
});

// MENU items, one of each kind of action. `info` tells a result as a notice; `openView` opens the tab above, on the page of the Pod, from a row, from the page's header or from the tab of its shell session; `command` runs code, after the
// host's own question. A condition on a SCALAR fact is `equals`.
const describe = defineMenuOffer(podActions.protocol, {
  label: 'Describe Pod',
  requests: ['name', 'namespace', 'phase', 'node'],
  targets: [podActions],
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

// CARDS in the Overview of a Pod. The first is for a Pod that is running and asks for three facts. The second has no condition and asks for EVERY fact the point publishes: the Overview of every Pod has it, it tells in one line what
// it was given, and a fact that is not known (a Pending Pod has no node, address or restart count) is a key it was not given.
const card = defineOffer(podOverview.protocol, {
  label: 'Fixture card',
  requests: ['name', 'phase', 'status'],
  targets: [{ point: podOverview, when: [{ field: 'phase', equals: 'Running' }] }],
});
const everything = defineOffer(podOverview.protocol, {
  label: 'Fixture card facts',
  requests: everyFact,
  targets: [podOverview],
});

export default definePlugin({
  id: 'k2a-pod-fixture',
  offers: { facts, web, describe, 'open-facts': openFacts, record, card, everything },
});
