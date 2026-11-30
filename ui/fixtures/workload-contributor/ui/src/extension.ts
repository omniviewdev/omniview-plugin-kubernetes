import {
  deploymentActions,
  deploymentTabs,
  serviceActions,
  serviceTabs,
} from '@omniviewdev/kubernetes-extension-points';
import {
  defineMenuOffer,
  definePlugin,
  defineViewOffer,
} from '@omniviewdev/runtime/ui/extensions/v1';

// A TEST-ONLY contributor to the Deployment and Service points of the Kubernetes plugin, written the way another plugin would write one against the owner's published package (`@omniviewdev/kubernetes-extension-points`): see
// `ui/fixtures/pod-contributor` for the Pod points. It has no backend, nothing here reads data of its own, and nothing of the plugin imports it. Packaged (`ui/fixtures/package.mjs`) it is installed beside the plugin in a real host.
//
// The host shows at most THREE of one contributor's offers in a menu, in a strip of tabs or in an Overview at a time (`SOURCE_LIMIT`: after their conditions, in the ASCII order of the offers' IDs), so the Deployment menu has
// three offers, one of each kind of action, and the Service menu two: an object that meets every condition is offered all of them.

// EVERY fact the points of a Deployment and of a Service publish (the tabs and the menu of an object publish the same): what the tabs, the commands and the information items below ask for, so that a real host can be seen to publish each one.
const everyDeploymentFact = [
  'name',
  'namespace',
  'uid',
  'createdAt',
  'clusterCapabilities',
  'replicas',
  'readyReplicas',
  'labelKeys',
  'appName',
  'appInstance',
  'appVersion',
  'appComponent',
  'appPartOf',
  'appManagedBy',
  'managedBy',
] as const;
const everyServiceFact = [
  'name',
  'namespace',
  'uid',
  'createdAt',
  'clusterCapabilities',
  'type',
  'clusterIP',
  'labelKeys',
  'appName',
  'appInstance',
  'appVersion',
  'appComponent',
  'appPartOf',
  'appManagedBy',
  'managedBy',
] as const;

// The TABS the menu items open, which draw what they were told: a Deployment's, and a Service's, which also asks for the related read (the Ingresses, EndpointSlices, Pods and DNS names around the Service).
const deployment = defineViewOffer(deploymentTabs.protocol, {
  label: 'Fixture Deployment',
  requests: everyDeploymentFact,
  targets: [deploymentTabs],
});
// A second Deployment tab, only for a Deployment that has NO replica ready: a condition on `readyReplicas` equal to 0, which holds for a Deployment scaled to zero (or with none ready) and never for one whose count is not known.
const idle = defineViewOffer(deploymentTabs.protocol, {
  label: 'Fixture idle',
  requests: ['name', 'readyReplicas'],
  targets: [{ point: deploymentTabs, when: [{ field: 'readyReplicas', equals: 0 }] }],
});
const neighbours = defineViewOffer(serviceTabs.protocol, {
  label: 'Fixture neighbours',
  requests: everyServiceFact,
  requestRead: true,
  targets: [serviceTabs],
});

// The Deployment's menu, one item of each kind of action: `info` tells a result as a notice; `openView` opens the tab above on the page of the Deployment, from a row or from the page's header; `command` runs code after the host's own
// question, with every fact the menu publishes (it logs what it received, the Deployment's name among it). The question and the notice of the command name the Deployment (the host says it).
const describe = defineMenuOffer(deploymentActions.protocol, {
  label: 'Describe Deployment',
  requests: ['name', 'namespace', 'replicas', 'readyReplicas', 'createdAt', 'clusterCapabilities'],
  targets: [deploymentActions],
  action: { kind: 'info' },
});
const openDeployment = defineMenuOffer(deploymentActions.protocol, {
  label: 'Open fixture Deployment',
  requests: [],
  targets: [deploymentActions],
  action: { kind: 'openView', point: deploymentTabs, offer: 'deployment' },
});
const record = defineMenuOffer(deploymentActions.protocol, {
  label: 'Record Deployment…',
  requests: everyDeploymentFact,
  targets: [deploymentActions],
  action: {
    kind: 'command',
    confirm: {
      title: 'Record this Deployment',
      body: 'The fixture notes the Deployment you chose and nothing else. Nothing in the cluster is changed.',
      verb: 'Record',
    },
  },
});

// The Service's menu: an `info` item that tells every fact the menu has, and one that opens the tab above on the page of the Service.
const about = defineMenuOffer(serviceActions.protocol, {
  label: 'Describe Service',
  requests: everyServiceFact,
  targets: [serviceActions],
  action: { kind: 'info' },
});
const openNeighbours = defineMenuOffer(serviceActions.protocol, {
  label: 'Open fixture neighbours',
  requests: [],
  targets: [serviceActions],
  action: { kind: 'openView', point: serviceTabs, offer: 'neighbours' },
});

export default definePlugin({
  id: 'k2b1-workload-fixture',
  offers: {
    idle,
    deployment,
    neighbours,
    describe,
    'open-deployment': openDeployment,
    record,
    about,
    'open-neighbours': openNeighbours,
  },
});
