import { clusterOverview, connectionActions, sidebarTools } from '@omniviewdev/kubernetes-extension-points';
import { defineOffer, definePlugin } from '@omniviewdev/runtime/ui/extensions/v2';

// A TEST-ONLY contributor to the points of the Kubernetes plugin that are about a CONNECTION, the way another plugin (Argo's, say) writes one: the context menu of a connection on the plugin's landing, a card in the Overview of a connected cluster and an entry in
// the sidebar's Extensions group. It has no backend, nothing here reads data of its own, and nothing of the plugin imports it. Packaged (`ui/fixtures/package.mjs`) it is installed beside the plugin in a real host. The host shows at most THREE of one contributor's
// offers at a point at a time (`SOURCE_LIMIT`), and this one has three menu offers, one of each action, and one offer at each of the other two points.

// EVERY fact the connection menu publishes and every fact the cluster's Overview publishes (the sidebar publishes one): what the command and the card ask for, so that a real host can be seen to publish each one and no other. None is the connection's name: a contributor is
// not told which connection it is on.
const everyConnectionFact = ['state', 'provider', 'region', 'kubernetesVersion', 'clusterCapabilities'] as const;
const everyClusterFact = ['provider', 'region', 'kubernetesVersion', 'nodeCount', 'clusterCapabilities'] as const;

// The sidebar entry, listed only for a cluster that serves Argo's API group: a condition on a LIST fact is `includes`, and a cluster whose capabilities are not known yet never meets it.
const tool = defineOffer(sidebarTools, {
  label: 'Argo tools',
  requests: ['clusterCapabilities'],
  when: { facts: { clusterCapabilities: { includes: 'argo' } } },
});

// The connection menu, one item of each kind of action. `info` tells a result as a notice; `command` runs code after the host's own question, which names the connection; `openView` opens the sidebar entry above, which the landing can never do (it is read in
// no connection and has no sidebar), so this item is never offered there: it is the control that says so on a real host.
const describe = defineOffer(connectionActions, {
  label: 'Describe connection',
  requests: everyConnectionFact,
  action: { kind: 'info' },
});
const openTool = defineOffer(connectionActions, {
  label: 'Open Argo tools',
  opens: 'tool',
});
const record = defineOffer(connectionActions, {
  label: 'Record connection…',
  requests: everyConnectionFact,
  action: {
    kind: 'command',
    confirm: {
      title: 'Record this connection',
      body: 'The fixture notes the connection you chose and nothing else. Nothing in the cluster is changed.',
      verb: 'Record',
    },
  },
});

// A card in the Overview of a connected cluster that asks for EVERY fact the point publishes and tells in one line what it was given: a fact that is not known is a key it was not given.
const card = defineOffer(clusterOverview, {
  label: 'Fixture cluster facts',
  requests: everyClusterFact,
});

export default definePlugin({
  id: 'k2b2-landing-fixture',
  offers: { tool, describe, 'open-tool': openTool, record, card },
});
