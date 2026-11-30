import { definePoint, defineProtocol, defineRead } from '@omniviewdev/runtime/ui/extensions/v1';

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

/** A one-hop, read-only snapshot of declared relationships in the selected Service's namespace.
 * Inbound: routes-to (Ingress) and publishes-for (EndpointSlice). Outbound: selects (Pod),
 * has-endpoint (Pod), aliases (DNSName). A row is evidence, not traffic or permission.
 * Every row says its neighbour's kind, namespace and name: all a contributor needs to address that object in its own backend. */
export const serviceNeighbors = defineRead('kubernetes/service-neighbors@1', {
  row: {
    direction: 'string',
    relation: 'string',
    kind: 'string',
    namespace: 'string',
    name: 'string',
    evidence: 'string',
  },
});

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

/** Inside a verified v1 Service, with the facts of `serviceFacts` (its identity, `createdAt` and `clusterCapabilities`, `type`, `clusterIP` and the facts of its own labels) and the related read: every row carries the Service's namespace and a neighbour's name (an EndpointSlice is usually named
 * after its Service, a Pod after its workload), so a contributor that asks for the read learns what surrounds the Service as well as which one it is. */
export const serviceTabs = definePoint(
  'kubernetes',
  'service-tabs',
  defineProtocol('kubernetes/service-view@1', { kind: 'view', ...serviceFacts, read: serviceNeighbors }),
  { label: 'Service detail tabs', placement: 'detail-tab' },
);

/**
 * Kubernetes' ordinary resource sidebar: the Extensions group after the plugin's own entries. The mount stays in its owner's workspace and discloses no resource data. Its facts are about the CONNECTION the sidebar is for: what the cluster serves
 * (`clusterCapabilities`), so that an entry can be listed only for a cluster that has what it needs (`when: [{ field: 'clusterCapabilities', includes: 'argo' }]`). **Three states, as the host holds them:** the facts are KNOWN once the plugin has said them (an entry
 * with a condition is listed or not by them), NOT KNOWN YET while the connection's facts are on their way, are the last ones read and not known to still hold, or cannot be read (the host keeps what it last knew, lists no entry with a condition before the first answer, and
 * never takes unknown for true), and the facts of another connection are never carried over. An entry with no condition is listed whatever is known. A new name of `clusterCapabilityNames` is a new VALUE of the fact, not another fact.
 */
export const sidebarTools = definePoint(
  'kubernetes',
  'sidebar-tools',
  defineProtocol('kubernetes/sidebar-view@1', {
    kind: 'view',
    fields: {
      /** What the connection's cluster serves: the notable API groups it has installed and answering, by short name, sorted (the names of `clusterCapabilityNames`): the same fact as the `clusterCapabilities` of the object points. `[]` when it serves none of them. Absent when the plugin has not said it. */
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
// connected cluster and the entries of the sidebar's Extensions group. They publish what a connection says of its cluster (`clusterFacts`), under the rules at the head of this file: a fact that is not known is ABSENT, a text or a list is published whole or not at all, and a
// contributor that needs more reads its own backend. Never published by any point, whatever it says: the address of the API server (a URL, a host name or a port), the user the connection signs in as and anything of its authentication (method, command, role, profile, token,
// certificate), the path of the kubeconfig, the kubeconfig's entries by their own names (the context, the cluster and the user: a connection's `name` is the label its card shows, which is the context's name unless the user renamed it, and it is published only when it is plain: see `name`), the
// cloud account, project or subscription, the reason a start failed (it can name the server), the namespace of the context and everything the cluster says of the user. A fact that is TEXT the kubeconfig or the cluster wrote (`name`, `clusterName`, `provider`, `region`, `kubernetesVersion`) is published only
// when it has the shape of what it says (below), white space around it aside: anything else is no fact, and is never cleaned up into one.

/** What a cluster is, as its connection says it: the facts that the connection menu of the landing and the cluster's Overview have in common. */
const clusterFacts = {
  /** The cloud's own name for the cluster (OpenTelemetry `k8s.cluster.name`), which the plugin's backend reads from an EKS cluster ARN or from a GKE context name (`gke_<project>_<location>_<cluster>`) and never with the account or the project beside it. Absent for every other cluster (kind, minikube, k3s, ...): none says one, and a context name is not one. A plain name: at most 100 letters, digits, `.`, `_` and `-`, beginning and ending with a letter or a digit; anything else is no fact. */
  clusterName: 'string',
  /** The cloud the cluster runs in (OpenTelemetry `cloud.provider`): `aws`, `gcp` or `azure` today; a new cloud is a new VALUE of this fact, not another fact. From what the cluster says of its Nodes while it is observed, else from the labels of the kubeconfig; absent when neither says it. A plain name, as `clusterName` is. */
  provider: 'string',
  /** The cloud region the cluster is in (OpenTelemetry `cloud.region`: `us-east-1`, `europe-west4`): what the cluster says while it is observed, else what the labels of the kubeconfig state. A plain name, as `clusterName` is: a label that holds anything else (a sentence, an address) is no fact. Absent when none is stated. */
  region: 'string',
  /** The version of Kubernetes the API server says it runs (`kubernetes.server.version`), whole and as `kubectl version` prints it, its build included when it has one: `v1.35.0`, `v1.31.4-eks-aeac579`, `v1.30.5+k3s1`. Absent when the cluster has not said it and when what it said is not a version (three numbers, then an optional build). */
  kubernetesVersion: 'string',
  /** What the cluster serves: the notable API groups it has installed and answering, by short name, sorted: the same fact, with the same names (`clusterCapabilityNames`) and the same three states, as the `clusterCapabilities` of the Pod, Deployment and Service points. `[]` when the cluster serves none of them; absent when that is not known. A new name is a new VALUE of this fact, not another fact: a contributor must ignore the names it does not know. */
  clusterCapabilities: 'list',
} as const;

/** The facts of the menu of a connection on the landing. Only `state` is always a fact; every other one is there when known. */
const connectionFacts = {
  fields: {
    /** Where the connection stands, in the four words the landing shows: `connected`, `connecting`, `disconnected` or `failed`. A start that failed is `failed` whatever the class of the failure (a sign-in is needed, access is refused, the certificate is not trusted, the server does not answer): the class and the reason are the page's own words, not facts (a reason can name the server), and a condition tests one value. What the host is doing to a connection (checking it, stopping it, removing it) is not a state; a state the host adds later is `failed` here. Always a fact. */
    state: 'string',
    /** The name the card shows for the connection, as the host holds it (the name of the kubeconfig's context unless the user renamed it; an EKS cluster's context, which is an ARN, is shown as the cluster's name), without the word the page adds to tell two equal names apart (`prod · config`). It is the person's label and not an identifier: two connections can have one name. **Published only when it is a plain label**: at most 100 letters, digits, spaces and `.`, `_`, `-`, beginning and ending with a letter or a digit, with no run of twelve digits and without the cloud account or project that the connection's own labels state. So an email (`ops@example.com`), an ARN, a path, an address and a GKE context name (`gke_<project>_<zone>_<cluster>`) are never published; `clusterName` says the cloud's own name for the cluster where there is one. It is a screen on shape, not a promise that no text embeds anything. */
    name: 'string',
    ...clusterFacts,
  },
  optional: ['name', 'clusterName', 'provider', 'region', 'kubernetesVersion', 'clusterCapabilities'],
} as const;

/**
 * The context menu of ONE connection on the plugin's landing: the ⋯ button and the secondary click on a connection's row or card, on the home page and on the page of all the connections. Contributed items follow the plugin's own (Open, Connect, Check, Disconnect, Copy name, Remove) after a
 * separator. The scope key of the menu is the connection; the host's question before a command and the title of its notice say the connection's name as its card does, never a key.
 *
 * The landing is read in NO connection, and the menu is offered before any connection is made. From here a contributor's item can tell (`info`) and run a command (`command`: the host asks first and names the connection), and a command is given the facts below, `openPage` (a page of the
 * contributor's own plugin, in a background tab) and `copyText`. It reaches its own backend only (never this plugin's: no connection is active here, and a contributor never has one of the owner's) and it cannot read the connection's cluster. An item that opens a view (`openView`) is never
 * offered here: the landing has no sidebar to open it in.
 *
 * The facts are what the plugin knows WITHOUT asking the cluster anything. `state` is always known. The cluster's own are the LAST KNOWN ones, which the card draws muted when they are not current: `kubernetesVersion` and `clusterCapabilities` are what the connection last said, and `region` and
 * `provider` what it said, else what the labels of the kubeconfig state (which `clusterName` is, for the clouds that name a cluster in its context). A connection that was never connected has no `kubernetesVersion` and no `clusterCapabilities`, and `state` is what says whether the others are current.
 * A fact that is not known is a key that is not there, and a condition on it never matches.
 */
export const connectionActions = definePoint(
  'kubernetes',
  'connection-actions',
  defineProtocol('kubernetes/connection-menu@1', { kind: 'menu', ...connectionFacts }),
  { label: 'Connection actions', placement: 'context-menu' },
);

/** The facts of a card in the Overview of a connected cluster. Every one is optional: a connected cluster has no fact that is always known (its facts arrive after it starts, its kubeconfig states a cloud's name for it only for some clouds, and the Nodes are counted by a read that can fail). */
const clusterOverviewFacts = {
  fields: {
    ...clusterFacts,
    /** How many Nodes the cluster has, when the Overview has the WHOLE count without asking again: its own read of the Nodes is complete, answered and not failed. A whole number, `0` included (a count). Absent while that read is on its way, partial (a first page, an estimate), refused (the user may not list the Nodes) or failed. */
    nodeCount: 'number',
  },
  optional: ['clusterName', 'provider', 'region', 'kubernetesVersion', 'nodeCount', 'clusterCapabilities'],
} as const;

/**
 * A card in the Overview of a connected cluster, after the plugin's own sections (Needs attention, Workloads, Cluster), with what its connection says of the cluster (`clusterFacts`, and `nodeCount`). It is placed for the page of a connection that is connected, once the page is ready and
 * not refreshing, and its scope key is the connection. The facts are the CURRENT ones: a value that the cluster said when it was last observed is not known to hold on a connected cluster, so it is absent (the labels of the kubeconfig state `clusterName`, `provider` and `region` for some
 * clouds, and need no observation). A fact that is not known is a key that is not there: a card that TESTS one (a condition on it) is not drawn for a cluster that lacks it, and a card that merely REQUESTS it runs, with the key absent from its input. At most four cards of all contributors
 * are drawn. **It is a passive channel:** the card of every installed contributor runs on every view of the Overview, with the facts it asks for (all six, if it asks) and with no click.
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
