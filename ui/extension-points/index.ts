import { definePoint, defineProtocol, types } from '@omniviewdev/runtime/ui/extensions/v2';

// ── Facts of a Pod, a Deployment and a Service ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// The plugin places no point of its own on an object. A tab, a menu item and a card go on the host's points of a resource (`hostPoints.resourceTab`, `.resourceItem`, `.resourceSection`), which every page and row of every kind has, a custom
// resource's too. These three sets say what such an offer may request and test of the object besides what the host says itself (`id`, `name`, `scope` and the rest): an offer names one (`facts: podFacts`) and then applies to the set's type alone.
//
// Every field is a fact of the plugin's catalog, which the host reads from what it holds of the object, so it is the same on a page and in a row. A fact that is not known is ABSENT, never `''`, `0` or `[]` made up, so a condition on it never
// matches. Nothing here is a Kubernetes object: no annotations, no labels map, no selector, no port, no address outside the cluster, no environment, no spec and no secret is in a set. A label is tested with the host's `label` test, and what a
// cluster serves with its `serves` test.
//
// Within `@1` a set may gain fields and types. None is removed, and none changes its kind or its meaning: that is a new major.

/**
 * A Pod.
 *
 * - `phase`: as the Pods table shows it: `Terminating` once the Pod is being deleted, else `status.phase` (Pending, Running, Succeeded, Failed or Unknown).
 * - `status`: the word of the Pods list, as `kubectl get pods` prints it (`Running`, `CrashLoopBackOff`, `Init:0/1`, ...). A word kubectl adds later is a new value, not another fact. It moves: test `phase` where that is enough.
 * - `node`: `spec.nodeName`. Absent until the Pod is scheduled.
 * - `serviceAccount`: `spec.serviceAccountName`.
 * - `containers`: the names of the regular containers, in the spec's order: no init, ephemeral or debug container. Absent when there are more than a list holds, never cut.
 * - `defaultContainer`: the regular container that the `kubectl.kubernetes.io/default-container` annotation names. No other text of that annotation, and no other annotation, is a fact.
 * - `restarts`: the sum of `restartCount` over the regular containers, absent until each of them has reported its own: none reported, or only some, is not zero. Absent too for a Pod with more than 256 container statuses.
 */
export const podFacts = defineProtocol('kubernetes/pod-facts@1', {
  kind: 'facts',
  types: types({ provider: 'kubernetes', type: 'k8s:/pods' }),
  fields: {
    phase: 'string',
    status: 'string',
    node: 'string',
    serviceAccount: 'string',
    containers: 'list',
    defaultContainer: 'string',
    restarts: 'number',
  },
});

/**
 * A Deployment.
 *
 * - `desiredReplicas`: `spec.replicas`, or 1 when the Deployment leaves it out.
 * - `readyReplicas`: `status.readyReplicas`; 0 when the status leaves it out, also before the controller has first reported. Absent for a Deployment with no status.
 */
export const deploymentFacts = defineProtocol('kubernetes/deployment-facts@1', {
  kind: 'facts',
  types: types({ provider: 'kubernetes', type: 'k8s:apps/deployments' }),
  fields: { desiredReplicas: 'number', readyReplicas: 'number' },
});

/**
 * A Service.
 *
 * - `serviceType`: `spec.type`: ClusterIP, NodePort, LoadBalancer or ExternalName. (`type` is the host's own fact: the resource's type.)
 * - `clusterIP`: `spec.clusterIP`, the Service's primary address inside the cluster, or `None` for a headless Service. Absent for one that has none. Never an external address.
 */
export const serviceFacts = defineProtocol('kubernetes/service-facts@1', {
  kind: 'facts',
  types: types({ provider: 'kubernetes', type: 'k8s:/services' }),
  fields: { serviceType: 'string', clusterIP: 'string' },
});

/**
 * Kubernetes' ordinary resource sidebar: the Extensions group after the plugin's own entries. The mount stays in its owner's workspace and discloses no resource data. Its one fact is about the CONNECTION the sidebar is for: what its cluster serves (`clusterCapabilities`, the names of
 * `clusterCapabilityNames` only), so that an entry can be listed only for a cluster that has what it needs (`when: [{ field: 'clusterCapabilities', includes: 'argo' }]`). **Three states, as the host holds them:** the fact is KNOWN once the plugin has said it (an entry with a condition is listed
 * or not by it), NOT KNOWN YET while the connection's facts are on their way, are the last ones read and not known to still hold, or cannot be read (the host keeps what it last knew, lists no entry with a condition before the first answer, and never takes unknown for true), and the facts of another
 * connection are never carried over. An entry with no condition is listed whatever is known. **The capabilities follow the cluster while it is connected:** a group installed or removed (a CRD added or deleted) shows without the connection being started again, and a group that does not answer stays named.
 * A new name of `clusterCapabilityNames` is a new VALUE of the fact, not another fact.
 */
export const sidebarTools = definePoint(
  'kubernetes',
  'sidebar-tools',
  defineProtocol('kubernetes/sidebar-view@1', {
    kind: 'view',
    fields: {
      /** What the connection's cluster serves: the notable API groups it has installed, by short name, sorted: only names of `clusterCapabilityNames`. `[]` when it serves none of them. Absent when the plugin has not said it. */
      clusterCapabilities: 'list',
    },
    optional: ['clusterCapabilities'],
  }),
  { label: 'Extensions', placement: 'sidebar' },
);

/** The menu of the terminal screen only, not that of its tab or of the Pod. `kind` and optional `managedBy` are from the session's own live Pod: `managedBy` is the Pod's own manager label, absent when it has none or an empty one. */
export const terminalActions = definePoint(
  'kubernetes',
  'terminal-actions',
  defineProtocol('kubernetes/terminal-menu@1', {
    kind: 'menu',
    fields: { kind: 'string', managedBy: 'string' },
    optional: ['managedBy'],
  }),
  { label: 'Pod terminal actions', placement: 'context-menu' },
);

/**
 * The names the fact `clusterCapabilities` can hold: the short name of each notable API group a cluster may serve, sorted. They are fifteen, the table of the plugin's backend (`capabilityGroups` in
 * `pkg/plugin/resource/connection_capabilities.go`), and a test of this package holds the two lists equal. A new name is a new VALUE of the fact and not another fact, and arrives with a minor version of this package: a contributor
 * must ignore the names it does not know.
 */
export const clusterCapabilityNames = [
  'argo',
  'cert-manager',
  'crossplane',
  'external-secrets',
  'flux',
  'gateway-api',
  'istio',
  'karpenter',
  'keda',
  'knative',
  'kyverno',
  'metrics',
  'prometheus-operator',
  'tekton',
  'velero',
] as const;

// ── The connection and its cluster (K2b-2) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// Some points are about a CONNECTION (a context of the user's kubeconfig that the plugin can open) and the cluster it reaches, and not about an object in it: the context menu of a connection on the plugin's landing (`connectionActions`), a card in the Overview of a
// connected cluster (`clusterOverview`) and the entries of the sidebar's Extensions group (`sidebarTools`). They publish a handful of facts about the cluster (`clusterFacts`), under the rules at the head of this file (a fact that is not known is ABSENT, never made up; a list that
// cannot be said whole is absent, never cut), and EVERY one is a member of a closed vocabulary or a bounded number, so that nothing the kubeconfig or the cluster wrote in its own words can reach a contributor through them: a value that is not in its vocabulary is no fact, whoever said
// it, and is never cleaned up into one. What is published is exactly what is declared below. The connection's name is NOT a fact (the host says it to the person in its own question before a command; a contributor is not told which connection it is on), and neither is anything else
// of the connection, such as its address, its user or its labels. **These facts are minimisation and not isolation:** a contributor is trusted code that runs in the host's own realm (the host's ruling R10), so what this plugin leaves out of them is what it does not hand over, not what a
// contributor cannot reach by other means.

/** What a cluster is, as its connection says it: the facts that the connection menu of the landing and the cluster's Overview have in common. */
const clusterFacts = {
  /** The cloud the cluster runs in (OpenTelemetry `cloud.provider`): exactly `aws`, `gcp` or `azure`, said by the cluster while it is observed (the provider ID of its Nodes), else by the labels of the kubeconfig (a cloud's credential command, address or naming format). Anything else is no fact, whoever says it. A new cloud is a new VALUE of this fact and arrives with a minor version of this package. */
  provider: 'string',
  /** The cloud region the cluster is in, in the naming of its PROVIDER: an AWS region (`us-east-1`, `ap-southeast-2`, `us-gov-west-1`), a GCP region (`us-central1`, `europe-west4`) or an Azure region of the plugin's closed list (`eastus`, `westeurope`). AWS's and GCP's are held to the areas and directions that exist, so a word of a person's own (`john-smith-1`) is none, and a zone (`us-central1-a`) is not a region. A value that is not one of them, whoever says it (a label can hold an exec argument: `--region 123456789012`), is no fact, and so is every region while the provider is not known. */
  region: 'string',
  /** The version of Kubernetes the API server says it runs, as `v<major>.<minor>.<patch>` and nothing more: the build or distribution that follows it is dropped, so `v1.31.4-eks-aeac579` and `v1.30.5+k3s1` are `v1.31.4` and `v1.30.5`. Absent when the cluster has not said it, or what it said does not begin with a version of that form. */
  kubernetesVersion: 'string',
  /** What the cluster serves: the notable API groups it has installed, by short name, sorted: only names of `clusterCapabilityNames`, so a name the contract does not list is dropped. `[]` when it serves none of them; absent when that is not known. **It follows the cluster while it is connected:** a group installed or removed (a CRD added or deleted) shows without the connection being started again. A new name is a new VALUE of this fact, not another fact: a contributor must ignore the names it does not know. */
  clusterCapabilities: 'list',
} as const;

/** The facts of the menu of a connection on the landing. Only `state` is always a fact; every other one is there when known. */
const connectionFacts = {
  fields: {
    /** Where the connection stands, in the four words the landing shows: `connected`, `connecting`, `disconnected` or `failed`. A start that failed is `failed` whatever the class of the failure (a sign-in is needed, access is refused, the certificate is not trusted, the server does not answer): the class and the reason are the page's own words, not facts (a reason can name the server), and a condition tests one value. What the host is doing to a connection (checking it, stopping it, removing it) is not a state; a state the host adds later is `failed` here. Always a fact. */
    state: 'string',
    ...clusterFacts,
  },
  optional: ['provider', 'region', 'kubernetesVersion', 'clusterCapabilities'],
} as const;

/**
 * The context menu of ONE connection on the plugin's landing: the ⋯ button and the secondary click on a connection's row or card, on the home page and on the page of all the connections. Contributed items follow the plugin's own (Open, Connect, Check, Disconnect, Copy name, Remove) after a
 * separator. **A contributor is not told WHICH connection it is on:** the menu's scope key and the connection's name are not facts; the host's question before a command and the title of its notice say the connection's name as its card does, in the host's own words, for the person.
 *
 * The landing is read in NO connection, and the menu is offered before any connection is made. From here a contributor's item can tell (`info`) and run a command (`command`: the host asks first and names the connection), and a command is given the facts below, `openPage` (a page of the
 * contributor's own plugin, in a background tab) and `copyText`. It reaches its own backend only (never this plugin's: no connection is active here, and a contributor never has one of the owner's) and it cannot read the connection's cluster. An item that opens a view (`openView`) is never
 * offered here: the landing has no sidebar to open it in.
 *
 * The facts are what the plugin knows WITHOUT asking the cluster anything. `state` is always known. The cluster's own are the LAST KNOWN ones, which the card draws muted when they are not current: `kubernetesVersion` and `clusterCapabilities` are what the connection last said, and `provider`
 * and `region` what it says while it is observed, else what the labels of the kubeconfig state, else what it last said. A connection that was never connected has no `kubernetesVersion` and no `clusterCapabilities`, and `state` is what says whether the others are current. A fact that is not known
 * is a key that is not there, and a condition on it never matches.
 */
export const connectionActions = definePoint(
  'kubernetes',
  'connection-actions',
  defineProtocol('kubernetes/connection-menu@1', { kind: 'menu', ...connectionFacts }),
  { label: 'Connection actions', placement: 'context-menu' },
);

/** The facts of a card in the Overview of a connected cluster. Every one is optional: a connected cluster has no fact that is always known (its facts arrive after it starts, its kubeconfig states a cloud only for some clusters, and the Nodes are counted by a read that can fail). */
const clusterOverviewFacts = {
  fields: {
    ...clusterFacts,
    /** How many Nodes the cluster has: a whole number from 0 to 100,000, when the Overview has the WHOLE count without asking again, because its own read of the Nodes is complete, answered and not failed. `0` is a count. Absent while that read is on its way, partial (a first page, an estimate), refused (the user may not list the Nodes), failed, or above the bound. */
    nodeCount: 'number',
  },
  optional: ['provider', 'region', 'kubernetesVersion', 'nodeCount', 'clusterCapabilities'],
} as const;

/**
 * A card in the Overview of a connected cluster, after the plugin's own sections (Needs attention, Workloads, Cluster), with what its connection says of the cluster (`clusterFacts`, and `nodeCount`). It is placed for the page of a connection that is connected, once the page is ready and
 * not refreshing, and its scope key is the connection. The facts are the CURRENT ones: a value that the cluster said when it was last observed is not known to hold on a connected cluster, so it is absent (`provider` and `region` may also come from the labels of the kubeconfig, which need no
 * observation). A fact that is not known is a key that is not there: a card that TESTS one (a condition on it) is not drawn for a cluster that lacks it, and a card that merely REQUESTS it runs, with the key absent from its input. At most four cards of all contributors are drawn.
 * **It is a passive channel:** the card of every installed contributor runs on every view of the Overview, with the facts it asks for (all five, if it asks) and with no click.
 */
export const clusterOverview = definePoint(
  'kubernetes',
  'cluster-overview',
  defineProtocol('kubernetes/cluster-section@1', {
    kind: 'section',
    ...clusterOverviewFacts,
    schema: { label: 'string', value: 'string' },
  }),
  { label: 'Cluster overview sections', placement: 'overview-section' },
);
