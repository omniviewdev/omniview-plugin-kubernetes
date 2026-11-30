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

// The TABS the menu items open: a Deployment's, with the facts its tabs publish, and a Service's, which publishes none and asks for the related read (the Ingresses, EndpointSlices, Pods and DNS names around the Service).
const deployment = defineViewOffer(deploymentTabs.protocol, {
  label: 'Fixture Deployment',
  requests: ['kind', 'managedBy', 'replicas'],
  targets: [deploymentTabs],
});
const neighbours = defineViewOffer(serviceTabs.protocol, {
  label: 'Fixture neighbours',
  requests: [],
  requestRead: true,
  targets: [serviceTabs],
});

// The Deployment's menu, one item of each kind of action: `info` tells a result as a notice; `openView` opens the tab above on the page of the Deployment, from a row or from the page's header; `command` runs code after the host's own
// question. They ask for every fact the point publishes besides what the tab does, so that a real host can be seen to publish each one. The question and the notice of the command name the Deployment (the host says it: the facts do not).
const describe = defineMenuOffer(deploymentActions.protocol, {
  label: 'Describe Deployment',
  requests: ['kind', 'replicas', 'createdAt', 'clusterCapabilities'],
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
  requests: ['kind', 'managedBy', 'replicas', 'createdAt', 'clusterCapabilities'],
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

// The Service's menu: an `info` item that tells the two facts it has (a Service's menu has no name or other fact: the host says which Service it is chosen for) and one that opens the tab above on the page of the Service.
const about = defineMenuOffer(serviceActions.protocol, {
  label: 'Describe Service',
  requests: ['createdAt', 'clusterCapabilities'],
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
