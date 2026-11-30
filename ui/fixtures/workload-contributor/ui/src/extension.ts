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

// EVERY fact the tabs of a Deployment and of a Service publish, and every fact their menus publish: what the tabs, the commands and the information items below ask for, so that a real host can be seen to publish each one.
const everyDeploymentTabFact = [
  'name',
  'namespace',
  'uid',
  'kind',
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
const everyDeploymentFact = [...everyDeploymentTabFact, 'createdAt', 'clusterCapabilities'] as const;
const everyServiceTabFact = [
  'name',
  'namespace',
  'uid',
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
const everyServiceFact = [...everyServiceTabFact, 'createdAt', 'clusterCapabilities'] as const;

// The TABS the menu items open, which draw what they were told: a Deployment's, and a Service's, which also asks for the related read (the Ingresses, EndpointSlices, Pods and DNS names around the Service).
const deployment = defineViewOffer(deploymentTabs.protocol, {
  label: 'Fixture Deployment',
  requests: everyDeploymentTabFact,
  targets: [deploymentTabs],
});
const neighbours = defineViewOffer(serviceTabs.protocol, {
  label: 'Fixture neighbours',
  requests: everyServiceTabFact,
  requestRead: true,
  targets: [serviceTabs],
});

// The Deployment's menu, one item of each kind of action: `info` tells a result as a notice; `openView` opens the tab above on the page of the Deployment, from a row or from the page's header; `command` runs code after the host's own
// question, with every fact the menu publishes (it logs what it received, the Deployment's name among it). The question and the notice of the command name the Deployment (the host says it).
const describe = defineMenuOffer(deploymentActions.protocol, {
  label: 'Describe Deployment',
  requests: ['name', 'namespace', 'kind', 'replicas', 'readyReplicas', 'createdAt', 'clusterCapabilities'],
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
    deployment,
    neighbours,
    describe,
    'open-deployment': openDeployment,
    record,
    about,
    'open-neighbours': openNeighbours,
  },
});
