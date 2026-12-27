import { podFacts } from '@omniviewdev/kubernetes-extension-points';
import {
  defineMenuOffer,
  defineOffer,
  definePlugin,
  defineViewOffer,
  hostPoints,
} from '@omniviewdev/runtime/ui/extensions/v2';

// A TEST-ONLY contributor about Pods, the way another plugin (Argo's, say) writes one: its offers are at the host's points of a resource (a tab, a menu item and a card of every page and row) and name the Kubernetes plugin's set of facts of a
// Pod (`podFacts`, from the owner's published package), which puts them on Pods alone and says what more they may request and test. It is built with the host's packager, never from the owner's pages. It exists to be built, decoded and bound by the
// plugin's tests and, packaged (`ui/fixtures/package.mjs`), installed beside the plugin in a real host. It has no backend, so nothing here reads data of its own; a plugin that has one reads it through the copy of the runtime the host binds to it.
// Nothing in this directory is part of the plugin's bundle, and nothing of the plugin imports it.
//
// The host shows at most THREE of one contributor's offers in a menu or in a strip of tabs at a time, and two cards in an Overview, so that one plugin cannot hide another's. This contributor has three menu offers, one of each action, and no
// more, so that a Pod that meets all their conditions is offered all three. The items that depend on a fact that may not be known and on what the connection serves are in `ui/fixtures/pod-gates`, a second contributor: a fourth menu offer here
// would have hidden the last one by ID, the command, on a plain Deployment Pod.

// EVERY fact of a Pod an offer can ask for: the host's own that say which object it is, and the set's. It is what the tab and the second card ask for, so that a real host can be seen to publish each one.
const everyFact = [
  'name',
  'scope',
  'type',
  'phase',
  'status',
  'node',
  'serviceAccount',
  'containers',
  'defaultContainer',
  'restarts',
] as const;

// A TAB on every Pod that asks for EVERY fact, and one only on a Pod that has a container called `web`: a condition on a LIST fact is `includes`.
const facts = defineViewOffer(hostPoints.resourceTab, {
  label: 'Fixture facts',
  facts: podFacts,
  requests: everyFact,
});
const web = defineViewOffer(hostPoints.resourceTab, {
  label: 'Web container',
  facts: podFacts,
  requests: ['name', 'containers'],
  when: [{ field: 'containers', includes: 'web' }],
});

// MENU items, one of each kind of action. `info` tells a result as a notice; `openView` opens the tab above, on the page of the Pod, from a row or from the page's header; `command` runs code, after the host's own question. A condition on a
// SCALAR fact is `equals`.
const describe = defineMenuOffer(hostPoints.resourceItem, {
  label: 'Describe Pod',
  facts: podFacts,
  requests: ['name', 'scope', 'phase', 'node'],
  action: { kind: 'info' },
});
const openFacts = defineMenuOffer(hostPoints.resourceItem, {
  label: 'Open fixture facts',
  facts: podFacts,
  requests: ['phase'],
  when: [{ field: 'phase', equals: 'Running' }],
  action: { kind: 'openView', point: hostPoints.resourceTab, offer: 'facts' },
});
const record = defineMenuOffer(hostPoints.resourceItem, {
  label: 'Record Pod…',
  facts: podFacts,
  requests: ['name', 'scope', 'phase', 'containers'],
  when: [
    { field: 'phase', equals: 'Running' },
    { field: 'containers', includes: 'web' },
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

// CARDS in the Overview of a Pod. The first is for a Pod that is running. The second has no condition and asks for EVERY fact: the Overview of every Pod has it, it tells in one line what it was given, and a fact that is not known (a Pending Pod
// has no node or restart count) is a key it was not given.
const card = defineOffer(hostPoints.resourceSection, {
  label: 'Fixture card',
  facts: podFacts,
  requests: ['name', 'phase', 'status'],
  when: [{ field: 'phase', equals: 'Running' }],
});
const everything = defineOffer(hostPoints.resourceSection, {
  label: 'Fixture card facts',
  facts: podFacts,
  requests: everyFact,
});

export default definePlugin({
  id: 'k2a-pod-fixture',
  offers: { facts, web, describe, 'open-facts': openFacts, record, card, everything },
});
