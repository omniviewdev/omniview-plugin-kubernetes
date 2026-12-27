import { deploymentFacts, serviceFacts } from '@omniviewdev/kubernetes-extension-points';
import { defineOffer, definePlugin, hostPoints } from '@omniviewdev/runtime/ui/extensions/v2';

// A TEST-ONLY contributor about Deployments, Services and kinds the plugin never had a point on, written the way another plugin would write one: see `ui/fixtures/pod-contributor` for Pods. It has no backend, nothing here reads data of its own,
// and nothing of the plugin imports it. Packaged (`ui/fixtures/package.mjs`) it is installed beside the plugin in a real host.
//
// The host shows at most THREE of one contributor's offers in a menu or in a strip of tabs at a time, after their conditions, in the ASCII order of the offers' IDs, so a Deployment's menu has three offers, one of each kind of action, and a
// Service's two: an object that meets every condition is offered all of them.

// EVERY fact of a Deployment and of a Service an offer can ask for: the host's own that say which object it is, and the set's.
const everyDeploymentFact = ['name', 'scope', 'type', 'desiredReplicas', 'readyReplicas'] as const;
const everyServiceFact = ['name', 'scope', 'type', 'serviceType', 'clusterIP'] as const;

// The TABS the menu items open, which draw what they were told: a Deployment's, and a Service's.
const deployment = defineOffer(hostPoints.resourceTab, {
  label: 'Fixture Deployment',
  facts: deploymentFacts,
  requests: everyDeploymentFact,
});
// A second Deployment tab, only for a Deployment that has NO replica ready: a condition on `readyReplicas` equal to 0, which holds for a Deployment scaled to zero (or with none ready) and never for one whose count is not known.
const idle = defineOffer(hostPoints.resourceTab, {
  label: 'Fixture idle',
  facts: deploymentFacts,
  requests: ['name', 'readyReplicas'],
  when: { facts: { readyReplicas: 0 } },
});
const neighbours = defineOffer(hostPoints.resourceTab, {
  label: 'Fixture neighbours',
  facts: serviceFacts,
  requests: everyServiceFact,
});
// A tab on kinds the plugin places nothing on, a custom resource among them: a test of the type, and the host's own facts alone.
const elsewhere = defineOffer(hostPoints.resourceTab, {
  label: 'Fixture elsewhere',
  requests: ['name', 'type'],
  when: {
    type: [
      { provider: 'kubernetes', type: 'k8s:apps/statefulsets' },
      { provider: 'kubernetes', type: 'k8s:batch/jobs' },
      { provider: 'kubernetes', type: 'k8s:argoproj.io/applications' },
    ],
  },
});

// The Deployment's menu, one item of each kind of action: `info` tells a result as a notice; `openView` opens the tab above on the page of the Deployment, from a row or from the page's header; `command` runs code after the host's own
// question (it logs what it received, the Deployment's name among it). A command asks for facts that hold still. The question and the notice of the command name the Deployment (the host says it).
const describe = defineOffer(hostPoints.resourceItem, {
  label: 'Describe Deployment',
  facts: deploymentFacts,
  requests: ['name', 'scope', 'desiredReplicas', 'readyReplicas'],
  action: { kind: 'info' },
});
const openDeployment = defineOffer(hostPoints.resourceItem, {
  label: 'Open fixture Deployment',
  facts: deploymentFacts,
  opens: 'deployment',
});
const record = defineOffer(hostPoints.resourceItem, {
  label: 'Record Deployment…',
  facts: deploymentFacts,
  requests: ['name', 'scope', 'desiredReplicas'],
  action: {
    kind: 'command',
    confirm: {
      title: 'Record this Deployment',
      body: 'The fixture notes the Deployment you chose and nothing else. Nothing in the cluster is changed.',
      verb: 'Record',
    },
  },
});

// The Service's menu: an `info` item that tells every fact it was given, and one that opens the tab above on the page of the Service.
const about = defineOffer(hostPoints.resourceItem, {
  label: 'Describe Service',
  facts: serviceFacts,
  requests: everyServiceFact,
  action: { kind: 'info' },
});
const openNeighbours = defineOffer(hostPoints.resourceItem, {
  label: 'Open fixture neighbours',
  facts: serviceFacts,
  opens: 'neighbours',
});

export default definePlugin({
  id: 'k2b1-workload-fixture',
  offers: {
    idle,
    deployment,
    neighbours,
    elsewhere,
    describe,
    'open-deployment': openDeployment,
    record,
    about,
    'open-neighbours': openNeighbours,
  },
});
