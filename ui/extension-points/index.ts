import { definePoint, defineProtocol } from '@omniviewdev/runtime/ui/extensions/v2';

// ── What every point of ONE object publishes (K2b-1) ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// A Pod, a Deployment and a Service say WHICH object a point is about the same way (`identityFacts`) and publish the same facts of its own labels (`labelFacts`); a Deployment and a Service publish, as a Pod does, when they were created and what
// their cluster serves (`objectFacts`), and each kind adds the facts that are its own (`podFacts`, `deploymentFacts`, `serviceFacts`). The tabs of an object and its menus publish the SAME facts about it. Every fact is bounded by the host's rules
// (a string of at most 4,096 UTF-16 units, a finite number, or a list of at most 64 strings of at most 256 units). A fact that is not known is ABSENT, never `''`, `0` or `[]` made up, so a condition on it never matches; a list that cannot be said
// whole (more than 64 entries, or an entry over 256 units) is absent too, never cut. Nothing here is a Kubernetes object: no annotations, no labels map, no selector, no port, no external address, no environment, no spec, no status and no secret is
// ever published, and a contributor that needs more reads its own backend.

/** What names the object: its name, its namespace and its uid. All three are always facts: an object that cannot say who it is has no facts at all. */
const identityFacts = {
  /** The object's `metadata.name`. */
  name: 'string',
  /** Its `metadata.namespace`. */
  namespace: 'string',
  /** Its `metadata.uid`: the incarnation of the object the page, row or session is about. An object that replaces one of the same name has another. */
  uid: 'string',
} as const;

/** What a Deployment and a Service say of when they were created and of the cluster they are in, as a Pod does. */
const objectFacts = {
  /** The object's `metadata.creationTimestamp`, as the API server says it: an RFC 3339 time (`2026-11-30T06:04:12Z`). Absent when it says none, or one that is not an RFC 3339 time. */
  createdAt: 'string',
  /** What the object's CLUSTER serves: the same fact, with the same names (`clusterCapabilityNames`) and the same three states, as the Pod's `clusterCapabilities`: `[]` when the cluster serves none of them, absent while the connection's facts are not current. */
  clusterCapabilities: 'list',
} as const;

/** What the object's OWN labels (never a template's) say: their keys and the values of the labels a contributor can know an application by. A label value that is not one of these is never a fact. */
const labelFacts = {
  /** The object's own label KEYS, sorted by UTF-16 code unit order (what `Array.prototype.sort` does by default: `Z` comes before `a`). `[]` means the object has no labels; absent means its keys cannot be said whole (more than 64, or a key over 256 units). Never a value, except the ones below. */
  labelKeys: 'list',
  /** The value of the label `app.kubernetes.io/name`. */
  appName: 'string',
  /** The value of `app.kubernetes.io/instance` (the Application of Argo CD, the release of Helm). */
  appInstance: 'string',
  /** The value of `app.kubernetes.io/version`. */
  appVersion: 'string',
  /** The value of `app.kubernetes.io/component`. */
  appComponent: 'string',
  /** The value of `app.kubernetes.io/part-of`. */
  appPartOf: 'string',
  /** The value of `app.kubernetes.io/managed-by` (`Helm`). Not `managedBy`. */
  appManagedBy: 'string',
  /** The value of the object's own `extensions.omniview.dev/managed-by` label, as on the terminal point. Never the Pod template's of a Deployment. Absent when the object has no such label or an empty one. */
  managedBy: 'string',
} as const;
const labelOptional = [
  'labelKeys',
  'appName',
  'appInstance',
  'appVersion',
  'appComponent',
  'appPartOf',
  'appManagedBy',
  'managedBy',
] as const;

/** The facts of a Deployment: those of its tabs (`deploymentTabs`) and of its menu (`deploymentActions`), which are the same. The identity is always a fact, every other one when known. */
const deploymentFacts = {
  fields: {
    ...identityFacts,
    ...objectFacts,
    /** `spec.replicas`: the desired count, not the observed one. Absent when the Deployment states none. */
    replicas: 'number',
    /** `status.readyReplicas`: how many of its replicas are ready, known once the controller has reported (the status says an `observedGeneration`). The API leaves out a count of zero, so a Deployment that has reported and whose status has no `readyReplicas` has `0` (scaled to zero, or none ready), and `readyReplicas` equal to 0 holds for it. Absent only for a Deployment with no status yet. */
    readyReplicas: 'number',
    ...labelFacts,
  },
  optional: ['createdAt', 'clusterCapabilities', 'replicas', 'readyReplicas', ...labelOptional],
} as const;

/** Inside a verified apps/v1 Deployment, with the facts of `deploymentFacts`: its identity, `createdAt` and `clusterCapabilities`, its own `replicas` and `readyReplicas` and the facts of its own labels (`managedBy` is its own `extensions.omniview.dev/managed-by` label, never the Pod template's). Missing facts are omitted. */
export const deploymentTabs = definePoint(
  'kubernetes',
  'deployment-tabs',
  defineProtocol('kubernetes/deployment-view@1', { kind: 'view', ...deploymentFacts }),
  { label: 'Deployment detail tabs', placement: 'detail-tab' },
);

/** The facts of a Service: those of its tabs (`serviceTabs`) and of its menu (`serviceActions`), which are the same. The identity is always a fact, every other one when known. */
const serviceFacts = {
  fields: {
    ...identityFacts,
    ...objectFacts,
    /** `spec.type`: ClusterIP, NodePort, LoadBalancer or ExternalName. Absent when the Service states none. */
    type: 'string',
    /** `spec.clusterIP`: the Service's PRIMARY address inside the cluster, as `kubectl get svc` prints it in CLUSTER-IP (the first of a dual-stack Service's `clusterIPs`: that list is not published), or `None` for a headless Service. Absent when the Service has none (an ExternalName Service). It is published on a par with a Pod's `podIP`: an address that only the cluster reaches. Never an external address, a port or the selector. */
    clusterIP: 'string',
    ...labelFacts,
  },
  optional: ['createdAt', 'clusterCapabilities', 'type', 'clusterIP', ...labelOptional],
} as const;

/** Inside a verified v1 Service, with the facts of `serviceFacts`: its identity, `createdAt` and `clusterCapabilities`, `type`, `clusterIP` and the facts of its own labels. A contributor that needs what surrounds the Service declares `linked` in its offer and is shown its own resources that the host finds linked to it. */
export const serviceTabs = definePoint(
  'kubernetes',
  'service-tabs',
  defineProtocol('kubernetes/service-view@2', { kind: 'view', ...serviceFacts }),
  { label: 'Service detail tabs', placement: 'detail-tab' },
);

/**
 * Kubernetes' ordinary resource sidebar: the Extensions group after the plugin's own entries. The mount stays in its owner's workspace and discloses no resource data. Its one fact is about the CONNECTION the sidebar is for: what its cluster serves (`clusterCapabilities`, the names of
 * `clusterCapabilityNames` only), so that an entry can be listed only for a cluster that has what it needs (`when: [{ field: 'clusterCapabilities', includes: 'argo' }]`). **Three states, as the host holds them:** the fact is KNOWN once the plugin has said it (an entry with a condition is listed
 * or not by it), NOT KNOWN YET while the connection's facts are on their way, are the last ones read and not known to still hold, or cannot be read (the host keeps what it last knew, lists no entry with a condition before the first answer, and never takes unknown for true), and the facts of another
 * connection are never carried over. An entry with no condition is listed whatever is known. **The capabilities are read when the connection starts:** a group installed or removed later (a CRD added or deleted) shows after the connection is started again, so an entry gated on one appears or goes then.
 * A new name of `clusterCapabilityNames` is a new VALUE of the fact, not another fact.
 */
export const sidebarTools = definePoint(
  'kubernetes',
  'sidebar-tools',
  defineProtocol('kubernetes/sidebar-view@1', {
    kind: 'view',
    fields: {
      /** What the connection's cluster serves: the notable API groups it has installed and answering, by short name, sorted: only names of `clusterCapabilityNames`, the same fact as the `clusterCapabilities` of the object points. `[]` when it serves none of them. Absent when the plugin has not said it. */
      clusterCapabilities: 'list',
    },
    optional: ['clusterCapabilities'],
  }),
  { label: 'Extensions', placement: 'sidebar' },
);

/** In the terminal screen only, not its tab or Pod Overview. `kind` and optional `managedBy` are from the session's own live Pod: `managedBy` is the Pod's own manager label, absent when it has none or an empty one. */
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

// ── The Pod (K2a) ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// Three points publish ONE Pod: its detail page's tabs, its menus and its Overview. They publish the SAME facts about it, under the rules at the head of this file. A fact that is not known (the Pod has no node yet, no container has reported,
// the connection's own facts have not arrived) is ABSENT. `uid` is the Pod's incarnation: a Pod that replaces one of the same name has another.
//
// Stability (the host's rule for a protocol major): the keys of a protocol, which of them are optional, their types and their meaning never change under `@1`. A new fact, a fact that becomes required or one that means
// something else is a NEW protocol major (`kubernetes/pod-view@2`) on a NEW point, and `@1` stays as long as the point is published. Adding a point or a comment is a minor version of this package; a fix to a comment is a patch.
const podFacts = {
  fields: {
    ...identityFacts,
    /** Its `metadata.creationTimestamp`, as the API server says it: an RFC 3339 time (`2026-11-30T06:04:12Z`). Absent when the Pod says none, or one that is not an RFC 3339 time. */
    createdAt: 'string',
    /** `status.phase`: Pending, Running, Succeeded, Failed or Unknown. Absent while the Pod has none. */
    phase: 'string',
    /** The word `kubectl get pods` prints in STATUS (`Running`, `CrashLoopBackOff`, `Init:0/1`, `Terminating`, ...), which is what the Pods list shows. A word kubectl adds later is a new value of this fact, not another fact. */
    status: 'string',
    /** `spec.nodeName`. Absent until the Pod is scheduled. */
    node: 'string',
    /** `status.podIP`, else the first of `status.podIPs`. Absent until the Pod has an address. */
    podIP: 'string',
    /** The `kind` of the owner reference that has `controller: true` (`ReplicaSet`, `StatefulSet`, `DaemonSet`, `Job`, `Node`, ...). Absent for a Pod with no controller. */
    ownerKind: 'string',
    /** The `name` of that owner reference. It is the controller's own name (`api-7d9c6b5f4` for a ReplicaSet), never the Deployment above it. */
    ownerName: 'string',
    /** `spec.serviceAccountName`. */
    serviceAccount: 'string',
    /** The names of the regular containers (`spec.containers`), in the spec's order: no init, ephemeral or debug container. */
    containers: 'list',
    /** The sum of `restartCount` over the regular containers (`spec.containers`), known only once EVERY one of them has a status that says its count: none reported, or only some, is not zero. Init containers (the sidecars among them) and ephemeral containers are never counted. */
    restarts: 'number',
    ...labelFacts,
    /** The value of the annotation `kubectl.kubernetes.io/default-container`: the container kubectl acts on when none is named. Published only when it is a container name (a DNS label of at most 63 characters) that is one of the Pod's regular containers (`containers`); any other text the annotation holds is no fact. It is the ONLY annotation published: the others can hold a whole manifest (`last-applied-configuration`) or a secret. */
    defaultContainer: 'string',
    /** What the Pod's CLUSTER serves (nothing to do with the capabilities of a container's `securityContext`): the notable API groups it has installed and answering, by short name, sorted. The names are those of `clusterCapabilityNames` below, and the value is the connection fact `kubernetes.capabilities`. `[]` when the cluster serves none of them; absent while the connection's facts are not current. A new name is a new VALUE of this fact, not another fact: a contributor must ignore the names it does not know. A menu on a row of the Pods list takes what the connection has said when the menu opens, so a late arrival shows on the next opening. */
    clusterCapabilities: 'list',
  },
  optional: [
    'createdAt',
    'phase',
    'status',
    'node',
    'podIP',
    'ownerKind',
    'ownerName',
    'serviceAccount',
    'containers',
    'restarts',
    ...labelOptional,
    'defaultContainer',
    'clusterCapabilities',
  ],
} as const;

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

/** A tab on the detail page of a Pod, after the owner's Overview. It is placed only for the Pod the page shows, once that Pod is read, current and in the connection the page names (never while the page loads, refreshes, has failed or shows a retained Pod), and `uid` is the page's scope key. Facts: see `podFacts` above. */
export const podTabs = definePoint(
  'kubernetes',
  'pod-tabs',
  defineProtocol('kubernetes/pod-view@1', { kind: 'view', ...podFacts }),
  { label: 'Pod detail tabs', placement: 'detail-tab' },
);

/** The menu of one Pod, with that Pod's facts (see `podFacts` above): the ⋯ menu in the header of its detail page, the context menu of its row in the Pods list and the context menu of the tab of its shell session. A row has the facts of its own Pod and nothing of the list. The menu inside the terminal screen is `terminalActions`, which has its own facts: an action that belongs on a Pod everywhere is two offers, one bound to each point. */
export const podActions = definePoint(
  'kubernetes',
  'pod-actions',
  defineProtocol('kubernetes/pod-menu@1', { kind: 'menu', ...podFacts }),
  { label: 'Pod actions', placement: 'context-menu' },
);

/** A card in the Overview of a Pod, after the owner's sections, with the same facts as the tab and the menu (see `podFacts` above): the three of the identity always and every other one when known, so a card whose condition is on a fact the Pod does not have yet is not drawn for it, while a card that only requests it runs with the key absent from its input. A card is the widest passive channel: the card of EVERY installed contributor runs on every view of a Pod's page, with the facts it asks for (all of them, if it asks) and with no click. */
export const podOverview = definePoint(
  'kubernetes',
  'pod-overview',
  defineProtocol('kubernetes/pod-section@1', {
    kind: 'section',
    ...podFacts,
    schema: { label: 'string', value: 'string' },
  }),
  { label: 'Pod overview sections', placement: 'overview-section' },
);

// ── The menus of a Deployment and of a Service (K2b-1) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// Two points give the menu of ONE Deployment and of ONE Service: the ⋯ menu in the header of its detail page and the context menu of its row in its list. An item of either can open a tab of the same object's own page
// (`deploymentTabs`, `serviceTabs`), from a row too: the page opens with the tab selected. Their facts are exactly the ones the object's tabs publish (`deploymentFacts`, `serviceFacts`), as a Pod's menu has its tabs'. The rules at the head
// of this file hold. The host shows at most three of one contributor's items in a menu at a time.

/** The menu of one Deployment, with the same facts as its tabs (`deploymentFacts`): the ⋯ menu in the header of its detail page and the context menu of its row in the Deployments list (a row has the facts of its own Deployment and nothing of the list). An item that opens a tab of `deploymentTabs` lands on that Deployment's page with the tab selected, from a row or from the header. */
export const deploymentActions = definePoint(
  'kubernetes',
  'deployment-actions',
  defineProtocol('kubernetes/deployment-menu@1', { kind: 'menu', ...deploymentFacts }),
  { label: 'Deployment actions', placement: 'context-menu' },
);

/** The menu of one Service, with the same facts as its tabs (`serviceFacts`): the ⋯ menu in the header of its detail page and the context menu of its row in the Services list. An item that opens a tab of `serviceTabs` lands on that Service's page with the tab selected, from a row or from the header. */
export const serviceActions = definePoint(
  'kubernetes',
  'service-actions',
  defineProtocol('kubernetes/service-menu@1', { kind: 'menu', ...serviceFacts }),
  { label: 'Service actions', placement: 'context-menu' },
);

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
  /** What the cluster serves: the notable API groups it has installed and answering, by short name, sorted: only names of `clusterCapabilityNames`, so a name the contract does not list is dropped. `[]` when it serves none of them; absent when that is not known. **It is read when the connection STARTS:** a group installed or removed later (a CRD added or deleted) shows after the connection is started again, not before. A new name is a new VALUE of this fact, not another fact: a contributor must ignore the names it does not know. */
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

// ── Other objects: an Ingress, a Node, a PersistentVolume, a ServiceAccount, and the Overview of a Service ──────────────────────────────────────────────────────────────────
//
// These points say WHICH object they are about and no more: its identity, when it was created, what its cluster serves and the facts of its own labels, under the rules at the head of this file. Nothing of its spec or status, no annotation and
// no external address. A Node and a PersistentVolume are in no namespace, so they have no `namespace` fact.

/** The facts of a namespaced object that only says which it is. */
const namespacedObjectFacts = {
  fields: { ...identityFacts, ...objectFacts, ...labelFacts },
  optional: ['createdAt', 'clusterCapabilities', ...labelOptional],
} as const;

/** The facts of a cluster-scoped object: its name and uid, and what a namespaced one says besides. */
const clusterObjectFacts = {
  fields: { name: identityFacts.name, uid: identityFacts.uid, ...objectFacts, ...labelFacts },
  optional: ['createdAt', 'clusterCapabilities', ...labelOptional],
} as const;

const overviewSchema = { label: 'string', value: 'string' } as const;

/** A tab on the detail page of an Ingress, with the facts of `namespacedObjectFacts`. */
export const ingressTabs = definePoint(
  'kubernetes',
  'ingress-tabs',
  defineProtocol('kubernetes/ingress-view@1', { kind: 'view', ...namespacedObjectFacts }),
  { label: 'Ingress detail tabs', placement: 'detail-tab' },
);

/** A card in the Overview of an Ingress, with the facts of its tabs. */
export const ingressOverview = definePoint(
  'kubernetes',
  'ingress-overview',
  defineProtocol('kubernetes/ingress-section@1', { kind: 'section', ...namespacedObjectFacts, schema: overviewSchema }),
  { label: 'Ingress overview sections', placement: 'overview-section' },
);

/** A tab on the detail page of a Node, with the facts of `clusterObjectFacts`. */
export const nodeTabs = definePoint(
  'kubernetes',
  'node-tabs',
  defineProtocol('kubernetes/node-view@1', { kind: 'view', ...clusterObjectFacts }),
  { label: 'Node detail tabs', placement: 'detail-tab' },
);

/** A card in the Overview of a Node, with the facts of its tabs. */
export const nodeOverview = definePoint(
  'kubernetes',
  'node-overview',
  defineProtocol('kubernetes/node-section@1', { kind: 'section', ...clusterObjectFacts, schema: overviewSchema }),
  { label: 'Node overview sections', placement: 'overview-section' },
);

/** A tab on the detail page of a PersistentVolume, with the facts of `clusterObjectFacts`. */
export const persistentVolumeTabs = definePoint(
  'kubernetes',
  'persistentvolume-tabs',
  defineProtocol('kubernetes/persistentvolume-view@1', { kind: 'view', ...clusterObjectFacts }),
  { label: 'PersistentVolume detail tabs', placement: 'detail-tab' },
);

/** A card in the Overview of a PersistentVolume, with the facts of its tabs. */
export const persistentVolumeOverview = definePoint(
  'kubernetes',
  'persistentvolume-overview',
  defineProtocol('kubernetes/persistentvolume-section@1', { kind: 'section', ...clusterObjectFacts, schema: overviewSchema }),
  { label: 'PersistentVolume overview sections', placement: 'overview-section' },
);

/** A tab on the detail page of a ServiceAccount, with the facts of `namespacedObjectFacts`. */
export const serviceAccountTabs = definePoint(
  'kubernetes',
  'serviceaccount-tabs',
  defineProtocol('kubernetes/serviceaccount-view@1', { kind: 'view', ...namespacedObjectFacts }),
  { label: 'ServiceAccount detail tabs', placement: 'detail-tab' },
);

/** A card in the Overview of a ServiceAccount, with the facts of its tabs. */
export const serviceAccountOverview = definePoint(
  'kubernetes',
  'serviceaccount-overview',
  defineProtocol('kubernetes/serviceaccount-section@1', { kind: 'section', ...namespacedObjectFacts, schema: overviewSchema }),
  { label: 'ServiceAccount overview sections', placement: 'overview-section' },
);

/** A card in the Overview of a Service. It says which Service it is about; the facts of its `type` and `clusterIP` are those of its tabs and menu alone. */
export const serviceOverview = definePoint(
  'kubernetes',
  'service-overview',
  defineProtocol('kubernetes/service-section@1', { kind: 'section', ...namespacedObjectFacts, schema: overviewSchema }),
  { label: 'Service overview sections', placement: 'overview-section' },
);
