<p align="center">
  <img src="https://raw.githubusercontent.com/kubernetes/kubernetes/master/logo/logo.svg" width="100" alt="Kubernetes" />
</p>

<h1 align="center">Kubernetes Plugin for Omniview</h1>

<p align="center">
  <strong>A full-featured Kubernetes management experience, built natively into Omniview.</strong>
</p>

<p align="center">
  <a href="https://omniview.dev"><img src="https://img.shields.io/badge/omniview-plugin-326CE5?style=flat-square&logo=kubernetes&logoColor=white" alt="Omniview Plugin" /></a>
  <img src="https://img.shields.io/badge/version-0.16.3-blue?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/license-Apache--2.0-green?style=flat-square" alt="License" />
  <img src="https://img.shields.io/badge/category-cloud-326CE5?style=flat-square" alt="Category" />
</p>

---

## The new UI on `feature/ui-next`

This is the long-lived branch of the new UI (decision A16 of [omniviewdev/omniview](https://github.com/omniviewdev/omniview), `docs/ui-next/decisions.md`).
On it the `ui/` project **is** the new UI: no flavour switch, no sibling directory, and the old UI is deleted from the build.
The native plugin and UI still ship together. `main` keeps the old UI until the flip. Except for this section, the sections below that describe the UI (screens, tables,
editors, the old UI's tests and tooling) describe `main`; they are rewritten when this branch is promoted.

**The bundle.** `ui/dist/assets/entry.js`, one SystemJS bundle that exports `contributionV1` (`ui/src/entry.ts`): the sidebar entry Workloads › Pods and the
Pods list page with its data hook. It imports only `react`, `@omniviewdev/kit` and the runtime's curated `@omniviewdev/runtime/ui/v2`, all served by the
host as shared modules. Hosts that only share `@omniviewdev/runtime/ui/v1` cannot load this bundle. The extension SDK's pure builders and the owner's point references are bundled locally;
The build helper (`omniviewBundleV1()`, in `ui/vite.config.ts`) rejects external imports the host does not share.

**Public UI extension points.** The package [`@omniviewdev/kubernetes-extension-points@2.0.0`](ui/extension-points/index.ts) exposes these named root exports:

| Export | Placement and meaning |
| --- | --- |
| `deploymentTabs` | `kubernetes/deployment-tabs`: tabs inside the current Deployment, with that Deployment's facts (the table below): its identity, `createdAt` and `clusterCapabilities`, its own `replicas` and `readyReplicas` and the facts of its own labels (`managedBy` is its own `extensions.omniview.dev/managed-by` label, never a template label). |
| `serviceTabs` | `kubernetes/service-tabs`: tabs inside the current Service, with that Service's facts (below): its identity, `createdAt` and `clusterCapabilities`, `type`, `clusterIP` and the facts of its own labels. A contributor that needs what surrounds the Service declares `linked` in its offer, and is shown its own resources that the host finds linked to it. |
| `terminalActions` | The menu **inside** a verified interactive Pod terminal. `kind` is `Pod`; optional `managedBy` comes from that Pod's own label, and is absent when the Pod has none or an empty one. The session tab does not inherit it: it has `podActions`. |
| `sidebarTools` | The Extensions group in the ordinary Kubernetes resource sidebar. Views receive one fact, `clusterCapabilities` (what the connection's cluster serves, the fifteen names only; the host's three states: known, not known yet, and unknown is never taken for true), so an entry can be listed only for a cluster that has what it needs: `when: [{ field: 'clusterCapabilities', includes: 'argo' }]`. No resource and no other connection fact. The capabilities follow the cluster while it is connected: an entry gated on one appears or goes as its group is installed or removed. |
| `podTabs` | `kubernetes/pod-tabs`: tabs on the detail page of a Pod, after the owner's Overview. Placed only for the Pod the page shows once it is read, current and in the connection the page names. Facts: below. |
| `podActions` | `kubernetes/pod-actions`: the menu of ONE Pod, with that Pod's facts: the ⋯ menu in the header of its page, the context menu of its row in the Pods list (a row has the facts of its own Pod and nothing of the list) and the context menu of the tab of its shell session. An item that opens a tab of `podTabs` lands on that Pod's page with the tab selected, from a row, the header or the shell tab. |
| `podOverview` | `kubernetes/pod-overview`: a card in the Overview of a Pod, after the owner's sections, with the same facts as `podTabs` and `podActions` (below): the three of the identity always, every other one when known. A card that TESTS a fact the Pod does not have (a condition on it) is not drawn for it, while a card that merely REQUESTS it still runs, with the key absent from its input. **It is the widest passive channel:** the card of every installed contributor runs on every view of a Pod's page, with the facts it asks for (all 23, if it asks) and with no click. |
| `deploymentActions` | `kubernetes/deployment-actions`: the menu of ONE Deployment, with its facts (below): the ⋯ menu in the header of its page and the context menu of its row in the Deployments list (a row has the facts of its own Deployment and nothing of the list). An item that opens a tab of `deploymentTabs` lands on that Deployment's page with the tab selected, from a row or from the header. |
| `serviceActions` | `kubernetes/service-actions`: the menu of ONE Service, as the Deployment's: the ⋯ menu in the header of its page and the context menu of its row in the Services list; an item that opens a tab of `serviceTabs` lands on that Service's page with the tab selected, from a row or from the header. |
| `connectionActions` | `kubernetes/connection-actions`: the context menu of ONE connection on the plugin's landing: the ⋯ button and the secondary click on a connection's row or card, on the home page and on the page of all the connections. Contributed items follow the plugin's own behind a separator. **A contributor is not told WHICH connection it is on** (no name, no key): the host's question before a command names it for the person. At most five facts: `state` always, and when known `provider`, `region`, `kubernetesVersion` and `clusterCapabilities`. The landing is read in no connection and exists before any is made: see "The connection points" below for what a contributor can and cannot do from it. |
| `clusterOverview` | `kubernetes/cluster-overview`: a card in the Overview of a connected cluster, after the plugin's own sections (at most four cards of all contributors), with five optional facts: `provider`, `region`, `kubernetesVersion`, `nodeCount` and `clusterCapabilities`. **It is a passive channel:** the card of every installed contributor runs on every view of the Overview, with the facts it asks for and with no click. |
| `ingressTabs`, `ingressOverview` | `kubernetes/ingress-tabs` and `kubernetes/ingress-overview`: tabs and Overview cards of an Ingress. Facts: its identity, `createdAt`, `clusterCapabilities` and the facts of its own labels, and no other. |
| `serviceAccountTabs`, `serviceAccountOverview` | The same for a ServiceAccount (`serviceaccount-tabs`, `serviceaccount-overview`). |
| `nodeTabs`, `nodeOverview` | The same for a Node (`node-tabs`, `node-overview`), which is in no namespace and so has no `namespace` fact. |
| `persistentVolumeTabs`, `persistentVolumeOverview` | The same for a PersistentVolume (`persistentvolume-tabs`, `persistentvolume-overview`), with no `namespace` fact. |
| `serviceOverview` | `kubernetes/service-overview`: a card in the Overview of a Service, with its identity, `createdAt`, `clusterCapabilities` and labels (not `type` or `clusterIP`, which are its tabs' and menu's). |
| `clusterCapabilityNames` | Not a point: the fifteen names the fact `clusterCapabilities` can hold (`argo`, `cert-manager`, `crossplane`, `external-secrets`, `flux`, `gateway-api`, `istio`, `karpenter`, `keda`, `knative`, `kyverno`, `metrics`, `prometheus-operator`, `tekton`, `velero`). `ui/scripts/extensions-catalogue.test.mjs` holds the list equal to the backend's table (`pkg/plugin/resource/connection_capabilities.go`). A new name is a new value of the fact, not a new fact: a contributor ignores the names it does not know. |

**The facts of every point** (`ui/extension-points/index.ts` says what each means). ● is a fact that is always there (an object that cannot say its name, namespace and uid has no facts at all and places nothing); ○ is one that is there only when it is known, and ABSENT otherwise, never `''`, `0` or `[]` made up. A fact is known (a key of the input), not known (the key is absent) or wrong (never published): a CONDITION on a fact that is not known never matches, so an offer that tests it is not shown, while an offer that merely REQUESTS it still runs, with the key absent from its input. The tabs and the menu of an object are given the SAME facts (the Pod's card too): 23 for a Pod, 15 for a Deployment, 15 for a Service and 2 for the terminal menu.

| Fact | Meaning | Pod (tabs, menu, card) | Deployment (tabs, menu) | Service (tabs, menu) | Terminal menu | Connection menu | Cluster card | Sidebar | Ingress, ServiceAccount, Node, PersistentVolume (tabs, card), Service card |
| --- | --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| `name`, `namespace`, `uid` | the object's `metadata`; `uid` is its incarnation (the page's scope key): a replacement of the same name has another | ● | ● | ● | | ● (no `namespace` for Node and PersistentVolume) |
| `kind` | the terminal point only: the session's Pod's kind, `Pod` (the other points say their kind themselves) | | | | ● |  |
| `createdAt` | `metadata.creationTimestamp`, an RFC 3339 time | ○ | ○ | ○ | | ○ |
| `clusterCapabilities` | what the CLUSTER serves: the names of `clusterCapabilityNames` for the notable API groups the connection reports (`kubernetes.capabilities`); `[]` when it serves none, absent while the connection's facts are not current (a menu on a row takes what the connection has said when it opens). On the connection points only those fifteen names are published (a name the contract does not list is dropped), sorted: a connection's menu on the landing says the LAST KNOWN list (absent for a connection that was never probed), the cluster's card and the sidebar the current one. **It follows the cluster while it is connected:** a CRD added or removed shows without the connection being started again | ○ | ○ | ○ |  | ○ | ○ | ○ | ○ |
| `phase`, `status` | `status.phase`; the word `kubectl get pods` prints (`CrashLoopBackOff` where the phase says `Running`) | ○ | | | |  |
| `node`, `podIP` | `spec.nodeName`; `status.podIP`, else the first of `status.podIPs` | ○ | | | |  |
| `ownerKind`, `ownerName` | the controller's owner reference: none for a bare Pod; the ReplicaSet, not the Deployment above it | ○ | | | |  |
| `serviceAccount` | `spec.serviceAccountName` | ○ | | | |  |
| `containers` | the regular containers' names, a list (no init, ephemeral or debug container) | ○ | | | |  |
| `restarts` | the sum over the regular containers, known only once EVERY regular container of the spec has reported its count (none, or some, is not zero); init containers, sidecars among them, and ephemeral containers are never counted | ○ | | | |  |
| `defaultContainer` | the annotation `kubectl.kubernetes.io/default-container`, only when it is a container name (a DNS label of at most 63) that the Pod's regular containers include: the ONLY annotation ever published | ○ | | | |  |
| `replicas` | a Deployment's `spec.replicas`, the desired count | | ○ | | |  |
| `readyReplicas` | a Deployment's `status.readyReplicas`, known once the controller has reported (its status says an `observedGeneration`). The API leaves out a count of zero, so a Deployment that has reported and whose status has no count has `0` (scaled to zero, or none ready) and `readyReplicas equals 0` holds for it; absent only for a Deployment with no status yet (a wrong value is no fact, never a 0) | | ○ | | |  |
| `type` | a Service's `spec.type` (`ClusterIP`, `NodePort`, `LoadBalancer`, `ExternalName`) | | | ○ | |  |
| `clusterIP` | a Service's `spec.clusterIP`, its PRIMARY address only (the dual-stack `clusterIPs` list is not published): `None` for a headless Service, absent for an ExternalName one. An address inside the cluster, published on a par with a Pod's `podIP`; an external address never is | | | ○ | |  |
| `labelKeys` | the object's own label KEYS, sorted by UTF-16 code unit order (what `Array.prototype.sort` gives: `Z` before `a`, not a locale's order). `[]` means the object has no labels; absent means they cannot be said whole (more than 64 keys, or a key over 256 units). Never a value but the ones below | ○ | ○ | ○ | | ○ |
| `appName`, `appInstance`, `appVersion`, `appComponent`, `appPartOf`, `appManagedBy` | the values of the six recommended `app.kubernetes.io/*` labels of the object itself (`appInstance` is the Application of Argo CD and the release of Helm) | ○ | ○ | ○ | | ○ |
| `managedBy` | the object's own `extensions.omniview.dev/managed-by` label, never a Pod template's; absent when the object has none or an empty one | ○ | ○ | ○ | ○ | ○ |
| `state` | a connection's state in the landing's four words: `connected`, `connecting`, `disconnected`, `failed` (every failed start is `failed`: its class and reason are the page's words, and a reason can name the server) |  |  |  |  | ● |  |  |  |
| `provider` | the cloud: exactly `aws`, `gcp` or `azure` (what the cluster says while it is observed, else the kubeconfig's labels); anything else is no fact, whoever says it |  |  |  |  | ○ | ○ |  |  |
| `region` | the region, in that provider's own naming: an AWS region (`us-east-1`), a GCP region (`us-central1`) or an Azure region of a closed list (`westeurope`), the first two held to the areas and directions that exist; anything else, a zone or a number included (`us-central1-a`, `123456789012`), is no fact, and so is every region while the provider is not known |  |  |  |  | ○ | ○ |  |  |
| `kubernetesVersion` | `v<major>.<minor>.<patch>` and nothing more: the build or distribution suffix is dropped (`v1.31.4-eks-aeac579` is `v1.31.4`); absent when the server said none or what it said does not begin with one |  |  |  |  | ○ | ○ |  |  |
| `nodeCount` | how many Nodes the cluster has, a whole number from 0 to 100,000, when the Overview's own read of them is complete, answered and not failed (`0` is a count); never a read of its own |  |  |  |  |  | ○ |  |  |

**A Pod-wide action is two offers.** `pod-actions` is the menu of the Pod's page header, of the rows of the Pods list and of the tab of a shell session; the menu inside the terminal screen is `terminal-actions`, which carries only its own facts (`kind` and `managedBy`). An item that belongs on a Pod in all of those is one offer bound to each point.
**Why these and no more.** A label VALUE is published only for the six recommended labels and the manager label, and exactly ONE annotation is published (above), because annotations are unbounded and can hold a whole manifest (`last-applied-configuration`) or a secret. A selector, a port, an external address, the environment, the spec, the status, the volumes and the images are never facts. A list that cannot be said whole (more than 64 entries, or an entry over 256 units) is absent, never cut, and a text is published whole (4,096 units) or not at all.
**What a command is chosen for.** The host's question before a command and the title of its notice say which object it was chosen for, and they say the object's NAME, never a key. On the page of one object that is the page's heading, which is the object's name alone (the route's `name`; the plugin gives the host nothing for it). On a row of a list it is the row's `rowLabel` (`ui/src/kinds/definition.ts`, given to every list that has a row menu: the Pods, the Deployments and the Services): the namespace and the name, `shop/api-7d9c6b5f4-x2x8q`, because every list of the plugin reads every namespace and two of its rows can have one name; an object that lives in no namespace has its name alone, and the host says one line of at most 80 characters of it. **So one object has two names in these words:** a Deployment `api` of the namespace `shop` is `shop/api` in the question of a command chosen from its row and `api` in the question of the same command chosen from the header of its page. A row's key (a per-read hash) and an object's uid are identities and are never said by the host. The command's own code is told the facts of its point, and those of a Pod, a Deployment and a Service include `name`, `namespace` and `uid`, so it knows which object it is on (the terminal menu's do not).
**The connection points (K2b-2).** Three points are about a CONNECTION and the cluster it reaches and not about an object: `connectionActions` (at most five facts: `state`, `provider`, `region`, `kubernetesVersion`, `clusterCapabilities`), `clusterOverview` (five, all optional: those four without `state`, and `nodeCount`) and the facts of `sidebarTools` (one: `clusterCapabilities`). **What is published is exactly the table above, and every value is a member of a closed vocabulary or a bounded number** (`state` four words; `provider` three; `region` the naming of its provider, with Azure's a closed list; a version as three numbers; the fifteen capability names; a node count up to 100,000), checked by the plugin whatever its source (the cluster's own facts, or a label of the kubeconfig, which can hold an exec argument such as `--region 123456789012`): a value outside its vocabulary is no fact and is never cleaned up into one. **A contributor is not told which connection it is on:** no name and no key, and nothing the kubeconfig or the cluster wrote in its own words (a cluster or context name, an address, a user, a path, a project or account, the reason a start failed, a namespace). The host names the connection for the person, by its card's name, in its own question before a command and in the title of its notice. **Known or absent:** on the landing the cluster's facts are the LAST KNOWN ones (the card draws them muted when they are not current; `state` says whether they are), and a connection that was never connected has no `kubernetesVersion` and no `clusterCapabilities`, while the labels of its kubeconfig can still state `provider` and `region`. On the Overview and in the sidebar they are the CURRENT ones, and no fact of a connected cluster is always known; `nodeCount` is there only when the Overview's own read of the Nodes is complete, answered and not failed. The sidebar's `clusterCapabilities` is `undefined` (not known yet: the host keeps what it last knew, lists no entry with a condition before the first answer and never takes unknown for true) while the connection's facts are on their way, are the last ones read or cannot be read. **The capabilities are read when the connection starts:** a CRD added or removed later shows only after the connection is started again (a reconnect), so a sidebar entry gated on `includes: 'argo'` appears or goes then, and not when the cluster changes. **What a contributor can do from the landing:** tell information (`info`) and run a command (the host asks first and names the connection); the command is given the facts, `openPage` (a page of its own plugin) and `copyText`, reaches its own backend only (no connection is active there, and a contributor never reaches this plugin's) and cannot read the cluster. **What it cannot:** open a view (`openView` is never offered on the landing, which has no sidebar to open it in). **These facts are minimisation, not isolation:** a contributor is trusted code that runs in the host's own realm (the host's ruling R10), so what the plugin leaves out of them is what it does not hand over, not what a contributor cannot reach by other means. And the Overview card is a passive channel: it runs for every installed contributor on every view of the Overview, with no click.
**Stability.** Under `kubernetes/pod-view@1`, `pod-menu@1`, `pod-section@1`, `deployment-view@1`, `deployment-menu@1`, `service-view@2` and `service-menu@1` the keys, which are optional, their types and their meaning never change. A new fact, a fact that becomes required or one that means something else is a NEW protocol major on a NEW point, and `@1` stays as long as its point is published. Adding a point is a minor version of the package; a comment fix is a patch. 2.0.0 moves the package to extensions v2 and `service-view` to `@2`, which no longer has a read. `service-view@2` is the one exception to the rule above: it replaces `@1` on the same point, which nothing published can be bound to. **A published version is never edited**: a change to the package raises the version in `ui/extension-points/package.json`, and CI refuses a build that differs from the published version of the same number. Before the first publication (the registry has held only `0.0.0-bootstrap.1`), 1.1.0 was edited in place: K2a renamed a fact before then; K2b-1 gave `pod-section@1` the other facts of the Pod, added the two menus, gave K1's two tab protocols (`deployment-view@1`, `service-view@1`) the identity, the label facts, the kind's own and the same two facts as their menus, and took `kind` out of the Deployment's (the point says it), so that a contributor knows WHICH Deployment or Service it is on. A contributor built against the K1 text of those two protocols no longer matches them (the host's author guide says a peer whose definition of a protocol differs parks its binding; this was not tried here). `ui/scripts/extensions-catalogue.test.mjs` holds the fact tables, and holds the vendored package equal to its source: its values, and the text of its declarations and its module, comments included (they are the shipped contract).
**K2b-2 edited 1.1.0 in place too** (before the first publication): `sidebar-view@1` (K1: no fact) now declares the optional `clusterCapabilities`, so a contributor built against K1's text of it no longer matches it (the host parks that binding; not tried here), and `kubernetes/connection-actions` and `kubernetes/cluster-overview` were added. The catalogue test holds all three.

Import points from the package root. A contributor needs no approval (decision A28 of the host): it binds to a declared point and receives only that point's declared fields and, for an offer that declares `linked`, its own resources that the host finds linked to the page's object. To contribute, write `ui/src/extension.ts` against the published package with the host's SDK and build it with the host's packager; the host's [author guide](https://github.com/omniviewdev/omniview/blob/main/docs/ui-next/slices/extension-api-v1.md) is the reference (conditions are `equals` on a scalar fact and `includes` on a list fact; a menu item is `info`, `openView` or `command`). The host shows at most three of one contributor's offers at a point at a time, after their conditions and in the order of their IDs ([visible fan-out](https://github.com/omniviewdev/omniview/blob/main/docs/ui-next/slices/extension-runtime-v1.md)): a contributor with more menu items than that gives them conditions that cannot all hold on one object, or the last by ID is hidden. `ui/fixtures/pod-contributor`, `ui/fixtures/pod-gates` and `ui/fixtures/workload-contributor` are TEST-ONLY contributors written that way: the first two for the Pod points, split so that each stays within the three (the first: two tabs, one of them only for a Pod with a container called `web`, a menu item of each action, and two Overview cards, the second of which tells what it was given; the second: the menu items gated by a fact that may not be known and by `clusterCapabilities` with a label key), the third for the Deployment and Service points (a tab of each, which ask for every fact of their point and draw what they received; the Deployment's menu with an item of each action, the command asking first and logging every fact it received, its name among them; the Service's menu with an item that tells and logs its facts and one that opens its tab). The plugin's tests build and bind them and hold each to three offers at a point, and `node ui/fixtures/package.mjs <pod-contributor|pod-gates|workload-contributor> <archive>` packages one for a real host. No contributor ships here.
`ui/fixtures/landing-contributor` is a fourth TEST-ONLY contributor, for the connection points: a connection menu item of each action (an `info` item, a command that asks first and logs the facts it received, and an `openView` item to its sidebar entry that the landing never offers), a card in the Overview of a connected cluster that tells what it was given, and a sidebar entry listed only for `clusterCapabilities includes argo`; `node ui/fixtures/package.mjs landing-contributor <archive>` packages it.
The canonical owner build generates `assets/extensions.v2.json` alongside `assets/entry.js`; it evaluates no contributor code.
An alternate `PLUGIN_ID` still packages ordinary Kubernetes UI, but does not claim the canonical owner's extension points.
The package is on npm: a push to `feature/ui-next` publishes `<version>-feature-ui-next.<run>.<attempt>` and a release publishes `<version>` as `latest`.
Pin the exact version in the consuming project's `package.json`.

**Where the Pods code came from.** `ui/src/pods/` is the Pods scaffolding the host kept in `ui-next/k8s/` and `ui-next/pods/` while the plugin had no new UI,
moved here with its tests: the branch's history has the move byte for byte, then what it changed.

**The palette.** The plugin registers no palette provider. Its kinds are rows of the host's own "Go to", and each sidebar entry carries the words a person types for it as `keywords`
(the Kind, `Pod`, and the `kubectl` short names, `po`, `svc`, `deploy`, `cm`, `ns`: `ui/src/kinds/index.ts`), which the host ranks as a name. The short names are in
each kind's definition (`shortNames`, in `ui/src/kinds/<kind>/definition.ts`), held by `ui/src/kinds/index.test.ts` to a real server's API discovery (`ui/src/palette/fixtures/discovery.json`). A host that predates the keywords loads the
plugin and ignores them. Resource search will be a `search` provider of the plugin's, later.

**Resource actions.** Omniview projects the backend action catalog into resource menus,
detail headers, and the action palette. Declare actions in Go, not in a page command list.
CronJob Run uses `trigger`, Node taint changes use `add-taint` and `remove-taint`,
and the Pod page's Debug form runs `debug-start`, or `debug-start-root` for root access, which the host asks the person about.
`debug-create` is hidden: it is called by its exact name, and agents are offered neither. Streaming `restart` and unary `rollout-restart` remain distinct.
Typed Logs, Shell, and Forward port controls stay with the owning page where supported.
See [Invocation SDK contract](#invocation-sdk-contract) for authoring guidance.

**Dry run.** Eleven of those actions say what they would change before anyone runs them: Deployment
`scale`, `rollout-restart`, `pause` and `resume`; StatefulSet `scale` and `rollout-restart`; DaemonSet
`rollout-restart`; CronJob `suspend` and `resume`; Node `cordon` and `uncordon`. They declare
`preview: dryRun`. A preview sends the patch the write sends, built by the same function, with the API
server's own dry run (`dryRun=All`), and lists what differs between the object as it was and the object
the server answered, as changes at JSON Pointer paths. Nothing is stored, and the SDK never gives a dry
run to a write handler. The dry run names the `resourceVersion` of the object the preview read, so the
server refuses it as a conflict when the object has changed since; the preview then reads again, at most
three more times, and ends as a `CONFLICT` error when the object keeps changing. The difference is
therefore always the one between the object the server patched and the result. The write names no
version. A change shows its values only at the paths the patch sets (`replicas`, `paused`, `suspend`,
`unschedulable`, the restart annotation); everything else the dry run changed, such as a default the
server fills in or what an admission policy adds, is listed by its path alone. A restart sets the time it
runs at, which no preview knows: its preview says the annotation is "set when the restart runs", the same
on every preview, so two previews of one restart are the same. The fields a server writes into every
object it updates (`managedFields`, `resourceVersion`, `generation`) and the status are left out of the
changes. What the cluster refuses comes back as a blocker, and not as an error, in a sentence of the
plugin's own: that the cluster's access rules forbid the change, that an admission policy or a webhook
denied it, that it forbids it, or that it found it invalid, with the field paths and kinds of fault the
answer lists. The cluster's message is never in it, because a policy or a webhook can quote the object or
a value of it. A
preview reads the object as well as patching it, so it needs `get` as well as `patch`; the write needs
only `patch`. A kind whose history declaration is sensitive (Secrets and ConfigMaps) shows paths and no
values; none of the eleven is one. Streaming `restart`, `drain`, the taint actions, Run Now and the Helm
actions declare no preview, and a request for one of them is refused before it reaches the cluster.
A connection is offered a preview only when its API server says a release that honours a dry run, 1.18 or
later, in the version the connection probe reads (`GET /version`). A server before 1.13 ignores `dryRun`
and would store the patch it was asked only to try, so for a connection to an older server, or to one that
did not say its version or said what is not one, the same actions are listed and none declares a preview.
A server that did not say is asked again by each catalog refresh. A host built on plugin-sdk v0.45.0 or
older refuses the action lists of the five kinds that carry the member, so it lists none of their actions
(see [MIGRATING.md](MIGRATING.md)).

**What it builds against.** The kit, runtime, Vite compiler and this owner's point package, each from npm at the exact version in `ui/package.json`.
Import list, detail and shell contribution types from `@omniviewdev/runtime/ui/pages/v1`.
This entry is types only, not a shared runtime module. The tests take the prose guard (`expectNoProse`) from `@omniviewdev/runtime/ui/testing`, which no bundle imports.
To build against a newer host, move `@omniviewdev/kit`, `runtime` and `vite-plugin` in `ui/package.json` to one published version and run `pnpm install`.
`.github/workflows/bump-host-packages.yml` on `main` does this once a day in one pull request (branch `ci/host-packages`). Its red checks mean that the plugin uses something the host changed.

This plugin builds against the **published** point package although its source is `ui/extension-points/`. A change of a point therefore goes in two steps:
change the source and raise its version, merge, then pin what the merge published. `pnpm run test:scripts` holds the pinned package equal to the source
while their versions are equal.

**Not built on this branch yet.** The managed dev loop (`pnpm run dev` needs the vite plugin's preset for the shared names and the loader's dev path in the host,
steps N19b-2 and N19b-3 of the host's `docs/ui-next/slices/n19-plugin-seam.md`); the host's archive smoke for a new-shell bundle (N19b-4); the channel
and its first release (the owner).

Browse, inspect, edit, and manage Kubernetes clusters without leaving Omniview. The Kubernetes plugin provides real-time resource tables, an integrated terminal, log streaming, port forwarding, Helm chart management, cluster metrics, and full YAML editing — all from a single, unified interface.

Resource visuals are declarative packs that the host loads from `visuals/` (listed under `visuals.packs` in `plugin.yaml`); the host evaluates them and serves the artwork as PNG, and the UI only renders the result. `visuals/kubernetes-kinds.json` gives every kind a type default: each shipped kind, the other built-in groups, Helm releases, charts and repositories, known custom resource groups with their project's mark (cert-manager, Argo, Flux, Istio, KEDA, Prometheus Operator and others), and the generic custom resource glyph for any other type. `visuals/observability.json` and `visuals/platform.json` brand workloads, their Pods' containers, Prometheus Operator resources and Helm releases by exact image repository or installed chart; a workload's style passes to the objects it controls. The rules test facts the plugin derives in Go while it reads each object (`pkg/plugin/resource/facts`: `primaryImage`, a container's `image`, `secretType`, `chart`).

Glyphs (`visuals/glyphs/`) are single-path 24-unit masks: the unlabeled [Kubernetes Icons Set](https://github.com/kubernetes/community/tree/a620d469b204a55912856084eae1f92a299b4852/icons) without its blue badges, used under Apache-2.0, and glyphs drawn in the same style for kinds the set does not cover. Project marks live in `visuals/brands/`. Attribution, trademark notices and modification details are in `visuals/NOTICE`, the license in `visuals/LICENSE`, and each pack's `provenance` records sources and digests. `go test ./visuals/` checks every pack the way the host loads it: schema, ids, assets the host can rasterize, fact names the plugin derives, and a type default for every kind the UI lists.

Buttons and labeled selection controls use the host's shared Base UI control
language: quiet decorative chrome, consistent neutral fills, and distinct
keyboard focus and selection feedback. Avoid plugin-local border or color
overrides. The [shared design language](https://github.com/omniviewdev/ui/blob/main/docs/THEMING.md#native-control-language)
documents measured contrast, nested themes, and screenshots.

Cluster avatar initials tolerate leading, trailing, and repeated whitespace or
dash separators while a display name is being edited. Whitespace-only names use
`NA`; the display name itself is not normalized or changed.

Pod detail metrics use host-owned observations with canonical resource references
and access routes. Metrics-server provides current CPU (cores) and memory working
set (bytes), not historical series. The Metrics view shows native current values
without a time-range control and keeps genuine Prometheus history separate. Missing
samples and unknown capacities are never rendered as zero or inferred limits.
Pod totals are not attributed to individual containers; container resource cards
show only configured requests and limits. Source details distinguish UID-verified
samples from name-scoped measurements.

Metric selection, display, layout, details, and absolute or relative time choices
persist in host profile preferences for the plugin and resource type. Revision
checks protect concurrent writes, and save failures remain visible in the view.

Selection chips, values, charts, and details use the same categorical theme color.
Colors follow the saved metric order and stay consistent during refreshes and Pod changes.

## Production notification compatibility

Plugin notifications use the runtime's `useNotifications` API, not its retired
`useSnackbar` export. In the affected production artifact,
`entry2.js:332:197118` maps to `ClustersPage.tsx:58` calling `useSnackbar`;
its runtime setter assigns that missing export to the minified name `zs`.
The desktop host no longer exports it, so opening the cluster list failed
before any connection request. Current plugin source already uses the supported
notification API; older packaged plugins must be rebuilt and replaced.

The release workflow builds through `hack/package.sh`. The affected release's
frozen dependency typecheck accepted the older runtime API, while component
tests mocked that API. Neither check exercised the actual desktop's shared
runtime namespace. The UI build now also inspects the emitted `System.register`
runtime setters and rejects the retired notification import before packaging.
This targeted artifact check does not prove compatibility with every desktop
API or replace an installed-host render smoke test.

On `feature/ui-next` this guard goes with the old bundle: the build helper reads the new bundle's dependencies instead
(see "The new UI on `feature/ui-next`").
Before publishing, install the packaged plugin in the intended desktop release,
open the cluster list, create and delete a folder, open cluster resources, and
trigger a resource-link resolution error. Confirm notifications appear and
navigation remains usable after a child-route render failure. Host-owned route
boundaries isolate child pages; the plugin does not duplicate those boundaries.

## Cluster explorer

Cluster explorer search supports free text and `region:`, `provider:`, `env:`,
`account:`, `status:`, `tag:`, and available attribute keys. Repeat one key to
match any value; combine different keys to require every field. Quote literal
identifiers containing colons, for example `"arn:aws:eks:cluster"`. Unknown keys
and unfinished quotes show diagnostics and do not silently widen results.
Keyed values match case-insensitive prefixes, so `region:us-` keeps matching
clusters visible while completing a value.
Displayed region, account, project, and environment facts retain their source in
tooltips. Explicit user tags take precedence. A valid EKS cluster ARN supplies
its cluster account before metadata or configuration account hints; authentication
role ARNs never establish cluster ownership. Missing facts leave empty cells.
Known cloud regions show country flags; unknown or multi-country regions have no flag.
Mutable AWS/GCP configuration remains a hint, not verified infrastructure ownership.
Cluster names never establish production or local facts. Metadata freshness is separate from connection readiness and
workload health. The ready cluster resource route records each mounted view once
in the shared backend-backed, 100-entry recent history, covering homepage,
explorer, launcher, tabs and windows. Nested resource navigation does not add
accesses; reconnecting or opening another ready view does. Failed connections,
failed window creation and connect-only actions do not add accesses.

The primary card or row action opens the cluster. Use the independent action menu for Preview, cluster Settings, and opening another tab or window. Search combines keyed completion with result selection: completion owns the arrow keys while its popup is open; otherwise arrows select a cluster and Enter opens it.

Long cluster names remain available in accessible names and full-name tooltips without changing the card height. Opaque context IDs stay literal identifiers, including colons and slashes; quote them when searching. Keyboard users can open results, use action menus, assign folders, and cancel drag operations without relying on pointer-only controls.

Cards use a provider-first header, a single-line display name, one location/account line, and an environment/connection footer. Small card titles inherit `Card.Title` typography; provider captions and location details use the shared annotation scale. Hover shows provider, connection state, the full name once, and only available region/account/environment facts. Saved configuration stays in Preview, and table fact tooltips retain source provenance. The full-width search has a separate filter/view toolbar; provider and environment facets support multiple selections, with additional status/tag/attribute filters under Filters.

New profiles group cards by sourced environment. Existing grouping preferences remain intact. Unknown environments stay in a separate group, never inferred from context names. The unfiltered All clusters Cards view includes up to four recently opened clusters in one horizontal row, with internal scrolling on narrow viewports. Debug uses the same cards in connected/disconnected sections and preserves the selected sort within each section; connection state is not workload health.

Collapse state is local to the current view and grouping, including the attribute key. Collapsing a Cards group does not hide a Debug readiness section with the same value. Recent and main results share one pending-open scope, so activating the same connecting cluster from both entry points opens it once.

Cards, Table, Debug, and Organize share the same scope and filters. Table stays flat regardless of collapsed card groups and retains both account and project facts when both exist. Project is also independently available in the column picker. Account / Project ordering uses both displayed facts when available, including saved lenses. New profiles start with curated identity columns; the column picker can reveal raw context data, and existing saved column choices remain intact.

Table view fills the space below the search and view controls. Only the table
viewport scrolls, vertically or horizontally; the surrounding main area stays
fixed when resizing. The leading cell inset matches the row's vertical padding,
and the action column does not stretch. Cluster cells show one cluster avatar;
provider logos appear only in the Provider column. Open actions keep their normal
hit-target height, with a shared small trailing inset inside the selection surface.

Explorer search, autocomplete, sidebar actions, and folder controls use the shared
small control size. Table density follows the application's global setting, with
no per-table density switch. Sidebar actions stay at the bottom, and attribute
submenus show 20 single-line values per page with Previous/Next navigation.
The column picker uses shared base-ui spacing. Cluster-name tooltips omit repeated
identity values. All card action buttons use the same shared small size, including
the drag handle; `StatusDot` owns label/dot alignment.

Provider logos are bundled locally: Amazon EKS comes from the [Iconify SVG Logos
collection](https://github.com/gilbarbara/logos) (CC0); [Minikube](https://github.com/kubernetes/minikube/blob/master/images/logo/logo.svg)
and [Kind](https://github.com/kubernetes-sigs/kind/blob/main/logo/logo.svg) use their
respective upstream project artwork. Logos remain the property of their owners.


Folders retain preset icons, colors, legacy custom images, manual membership, and automatic rules. Effective membership is the deduplicated union of manual assignments and rule matches. Dragging into a folder adds manual membership; explicit menu actions provide keyboard alternatives. Cancelled and no-target drops leave membership unchanged.

The icon-only folder changer opens a searchable picker with reusable named images. Optional image naming stays inside the popup rather than changing the external trigger's alignment. Browse and drop share validation for PNG, JPEG, and WebP files up to 5 MiB; accepted images are normalized to PNG within 128×128 before profile-backed storage. SVG is not imported. Removing a library image preserves its appearance on folders already using it.

Saved lenses retain query, facets, scope, grouping, sort, and view. Folders, assets, lens order, and shared recent history persist in backend plugin data rather than depending on one browser window.

### Actual IDE evidence

![Actual cluster explorer at the approved mock's 1440×900 CSS viewport](docs/images/cluster-explorer-parity/after-overview-matched-mock-dark-1440.png)

![Actual manual and automatic folder membership with a custom icon](docs/images/cluster-explorer-parity/after-folder-manual-and-auto-dark-1568.png)

These are unmodified captures from the running development IDE, not mockups or packaged-desktop screenshots. The mock-matched capture uses 1440×900 CSS pixels at 1.25 device scale, producing the original mock's 1800×1125 image dimensions. The owned fixture exposes a real Kubernetes v1.36.2 API and etcd with four namespaces, zero Nodes, and no scheduler. All 26 context aliases point to that one fixture; cloud-like names and configured provider hints do not prove a cloud fleet, production ownership, workload health, or cloud connectivity.

The [parity evidence index](docs/images/cluster-explorer-parity/index.json) links the approved mocks, historical before capture, current Cards/Table/Debug views, all nine native palettes, responsive/text-scaling extremes, search completion, explicit Preview, folder editing and custom icons, saved lenses, and actual API access. The measured matrix covers nine themes, five text scales, both densities, and 360/768/1063/1568-pixel widths. Keyboard navigation, direct opening, folder rules/manual membership, icon reuse/removal, lens management, and restart persistence were exercised. Native OS window and file/color-dialog rendering were not proved.

The published Kubernetes plugin 0.19.1 requires Omniview 0.32.1 or newer, runtime/Vite 0.32.1, Base UI 0.17.0, and Editors 6.2.2. This cohort includes shared in-flow Card actions, outline status indicators, compact in-picker upload metadata, and correctly layered rule dropdowns. Upgrade the desktop before installing the plugin; runtime packages with a Base UI `~0.16.0` peer are incompatible with this cohort even if local source links resolve imports.

Kubernetes 0.20.0 requires Omniview 0.35.0 or newer, runtime/Vite 0.35.0, Base UI 0.17.2, and Editors 6.2.4. Upgrade the desktop before installing this plugin. This cohort includes `useTableMetricObservation`, per-cell loading, and the shared renderer improvements; npm publication alone does not update an installed desktop. The experimental per-cell subscription was removed because it forced an extra synchronous React commit. The published 0.19.1 compatibility notice above does not apply to 0.20.0. See the [0.20.0 release notes](docs/releases/0.20.0.md) for measured gains, tradeoffs, and remaining frame stalls. Publish and verify the compatible desktop and npm cohort before distributing this plugin.

Container log requests with an explicit `SinceTime` use that timestamp instead
of `SinceSeconds`. Kubernetes accepts only one time filter per log request.

Standalone release 0.15.1 used SDK 0.14.6 for completed-source handling with stock grpc-go. Historical live explorer evidence used SDK `6ce85c8b42cab1547396217510196b29e63ffe55`; it does not establish evidence for this candidate or the integrated activity release.

Standalone release 0.16.0 used published SDK `v0.15.0` (`427ef1da1f1d`) and the
SDK-compatible grpc-go fork for activity streams and completed-source handling.

## MCP resource actions

The resource catalog exposes unary `rollout-restart` actions for Deployments, StatefulSets and
DaemonSets. The existing streaming `restart` action remains available to the UI. CronJobs expose
`trigger`, `suspend` and `resume`; triggered Jobs use a controller owner reference to the CronJob.

Streaming restarts publish typed activity progress and completion alongside validated business
output. Notifications show updated, ready, and old replica or node counts against the actual
desired count; zero desired units remain indeterminate. Completion requires the controller to
observe the patched generation; StatefulSets also require matching current and update revisions.
Watch errors, deletion, and closed watches fail observation rather than report success.
The producer adds no guessed resource-navigation target; host-provided actions remain host-owned.

Node `cordon` and `uncordon` remain finite actions. Node `drain` requires streaming execution
and publishes typed activity stages and removed, remaining, and skipped pod counts.
Drain cordons first and completes only after the selected pod incarnations disappear, not when
evictions are accepted. Mirror pods, completed pods, and optionally DaemonSet pods are skipped.
The Node drain confirmation warns that evicting pods permanently deletes their emptyDir data.
Setting `deleteEmptyDirData` to false refuses selected pods with emptyDir volumes.
Grace defaults to 30 seconds; -1 preserves each pod's native termination grace period.
Eviction rejection fails the activity unless explicit force deletion succeeds. Drain does not
retry PDB rejection. Cancellation and observation errors fail without uncordoning or rollback.
Node replacement stops execution; pod UID preconditions protect replacement pods from mutation.
Drain diagnostics emit a structured completion log and trace with the node, connection, stage,
operation, outcome, pod counts, and cordon state when known. Eviction, force-deletion, and
observation failures identify the affected pod by namespace and name. Kubernetes failures include
a status code and recognized reason without API error messages or pod contents. Preflight failures
are reported separately before drain execution. Observation does not log each poll.

Rollout, scale, CronJob, node and Pod exec actions emit correlated traces and structured logs
for action admission and execution, including the target, connection, phase and outcome.
Streaming rollout diagnostics identify the failed operation without logging each observation.
Helm action diagnostics record admission and execution, including release configuration and run
phases. Failures report safe classifications and recognized Kubernetes status reasons when available;
they do not record raw errors, action parameters, commands, output, credentials or resource contents.
Interactive Pod exec diagnostics cover setup and stream lifecycle; native terminal execution after
handoff is outside the plugin's visibility.

Pods expose a one-shot, non-TTY `exec` action. Its input contains a command array, an optional
container and a timeout from 1 to 100 seconds (30 seconds by default). Each output stream keeps
at most 256 KiB. Invalid UTF-8 bytes become replacement characters. The remote command can
continue after a timeout. Explicit container selection currently supports regular containers only.

Native resource types, including custom resources without specialized helpers, expose Kubernetes
events. Catalog types without native event retrieval return `UNSUPPORTED`.

Kubernetes shares every type that is not sensitive with other plugins, for reading (catalog, get,
and enumerate), and update access for the five Flux toolkit API groups alone. A plugin gets only the
types that its own manifest names, on a connection that the person's window can read. The host
enforces the grant and the existing connection policy; credentials and native clients remain in the
Kubernetes plugin. Flux-specific actions remain in the Flux plugin. This needs host 0.37.0 or later.

Never shared are Secrets, ConfigMaps, Helm releases and Helm repositories, and these kinds of other
projects, whose published schema can hold a credential itself (AI agents do not read their values
either):

| Project | Types |
| --- | --- |
| OpenShift | `route.openshift.io`: `routes`; `oauth.openshift.io`: `oauthclients`, `oauthaccesstokens`, `useroauthaccesstokens`; `build.openshift.io`: `buildconfigs`; `machineconfiguration.openshift.io`: `controllerconfigs`, `machineconfigs` |
| Cluster API (kubeadm, Talos) | `bootstrap.cluster.x-k8s.io`: `kubeadmconfigs`, `kubeadmconfigtemplates`, `talosconfigs`, `talosconfigtemplates`; `controlplane.cluster.x-k8s.io`: `kubeadmcontrolplanes`, `kubeadmcontrolplanetemplates`, `taloscontrolplanes` |
| Prometheus Operator | `monitoring.coreos.com`: `prometheuses`, `prometheusagents`, `thanosrulers`; `monitoring.rhobs`: `prometheuses`, `prometheusagents`, `thanosrulers` |
| VictoriaMetrics | `operator.victoriametrics.com`: `vmagents`, `vmsingles`, `vmusers` |
| Grafana Operator | `grafana.integreatly.org`: `grafanas`, `grafanadatasources` |
| Rancher | `management.cattle.io`: `tokens`, `samltokens`, `clusterregistrationtokens`, `catalogs`, `clustercatalogs`, `projectcatalogs` |
| Keycloak | `k8s.keycloak.org`: `keycloakrealmimports`; `keycloak.org`: `keycloakclients`, `keycloakrealms`, `keycloakusers` |
| Argo Rollouts and Workflows | `argoproj.io`: `analysisruns`, `analysistemplates`, `clusteranalysistemplates`, `clusterworkflowtemplates`, `cronworkflows`, `workflowartifactgctasks`, `workfloweventbindings`, `workflows`, `workflowtaskresults`, `workflowtasksets`, `workflowtemplates` |
| KEDA | `keda.sh`: `triggerauthentications`, `clustertriggerauthentications` |
| Datadog | `datadoghq.com`: `datadogagents`, `datadogagentprofiles`, `datadogagentinternals` |
| Kong | `configuration.konghq.com`: `kongcertificates`, `kongkeys`, `kongcredentialapikeys`, `kongcredentialbasicauths`, `kongcredentialhmacs`, `kongcredentialjwts`; `konnect.konghq.com`: `konnectapiauthconfigurations` |
| MetalLB and frr-k8s | `metallb.io`: `bgppeers`; `frrk8s.metallb.io`: `frrconfigurations` |
| Zalando Postgres | `acid.zalan.do`: `postgresqls`, `operatorconfigurations` |
| Submariner | `submariner.io`: `submariners`, `servicediscoveries` |
| Velero | `velero.io`: `downloadrequests` |

The list is in `pkg/plugin/resource/facts/history.go`.

**A kind that nobody marked is lent as its page shows it**, with a password or a key that is in an
ordinary field. The host still takes out what the kind's schema marks `writeOnly`.

## Table column workspace

Tables opt into a searchable **Columns** workspace through their resource view. Browse
Fields, Labels, Annotations, or Selected; the Selected pane stays visible while
you browse. Search matches full column names and metadata keys across groups.
Checkboxes and remove buttons apply changes immediately, while required columns
remain locked. Select results and Clear affect only the current results.
Reset restores the table's default fields and removes metadata columns.
Field and metadata selections retain their existing persisted settings.

Resource views opt in with `ResourceTable`'s `columnPicker` component slot. The Pod
view supplies `ColumnPicker`; the shared table and toolbar do not inspect resource
keys or kinds to choose UI. Views without an opt-in retain the standard picker.
The picker receives the owner's immutable `columnVisibility` snapshot. Column
handles stay stable across updates, so their getters alone do not form a reactive
input for memoized UI.
Columns that cannot be hidden and are visible by default remain visible over saved
preferences. Optional columns retain their existing preferences.

## Creating and editing resources

Create and edit use the same compact resource editor. The original Pod,
Deployment, StatefulSet, Service, Ingress, ConfigMap, Secret, and
PersistentVolumeClaim forms remain available alongside API-group editor providers
for the native baseline and selected ecosystem APIs. Providers match exact
discovered group, version, kind, resource, and scope; installing a form does not
install its CRDs or grant authorization. Request-only and controller-owned APIs
use their appropriate action or inspection flow.

The Form/YAML switch appears only when a compatible form is available. Other
resources retain the same frame and an honest source fallback, without an empty
form switch. Unsupported versions and fields remain intact for API admission.

The expanded editor-provider catalog requires Omniview 0.24.0 or newer and the
matching runtime/Vite-plugin package cohort. Update the desktop application before
installing Kubernetes plugin 0.14.0.

Nonsecret Form and YAML views edit one document. Controls patch individual AST
nodes, preserving unsupported fields, comments, omitted defaults, sibling fields,
and exact integers. YAML changes appear in supported form fields. Invalid or
unsafe source remains intact in YAML, never regenerated from a partial form.
Unquoted numeric PVC quantities stay YAML-only to preserve their original spelling.
Pending, uncommitted form inputs block submission and mode changes until repaired
or canceled.

**Secret YAML starts as a read-only, redacted projection**, never a mutation
source. Credentials, annotation values, comments, and unknown fields are excluded
from the projection. Explicit confirmation enables raw YAML editing, including
unsupported Secret types and invalid source that needs repair. Raw editing uses a
separate editor model. Hiding it or leaving the view remasks without discarding
source edits; diffs always remain redacted and read-only.

Existing credentials remain unchanged until explicit replacement or removal.
Reveal does not modify the draft; cancel restores only the selected key,
including its original encoding and AST metadata. API errors do not display
credential material. Secret values and raw-edit consent are never persisted as
preferences.

The last explicitly selected mode is remembered in the user's local browser
profile across resources, create/edit views, submit, and cancel. Temporary YAML
fallbacks and diff previews do not overwrite that preference. A single selected
table namespace preselects the creation destination; all/multiple selections
require an explicit namespace.

Forms cover metadata, containers, images, ports, CPU/memory requests and limits,
environment variables, controller replicas, Deployment strategy, and StatefulSet
claim templates and mounts. Secret/ConfigMap environment references remain
unchanged and are edited in YAML. Editing locks resource identity and immutable
fields: existing Pod forms permit image and metadata changes, while StatefulSet
claim templates and governing Service names remain locked. Native API admission
remains authoritative.

Service controls distinguish numeric and named target ports, headless discovery,
DNS aliases, selectors, and external exposure. Ingress routes retain independent
hosts and use same-namespace Service port lookups; unresolved names remain
editable. TLS stores existing Secret references and hostname tokens without
fetching Secret bodies or promising certificate validity.

ConfigMap entries preserve exact text, whitespace, and explicit binary upload
bytes. Secret forms support Opaque, TLS, and Docker credentials with masked inputs
and explicit discard/replacement confirmations. Immutable data stays locked.
PVC controls distinguish default, explicitly classless, and named StorageClasses; preserve exact
capacity through unit changes; and prevent shrinking. Guided expansion requires
actual StorageClass permission; unknown permissions remain an API-validated YAML
operation. No companion workloads, certificates, DNS records, or volumes are
silently created.

Creation and editing retain original mutation routing, incarnation, and revision
safeguards. Failed requests preserve the draft. Passive refresh cannot discard
local form input or replace the optimistic revision after interaction begins.
A changed name or namespace cannot retarget an edit. Native dialogs own their
portaled menus, help, and confirmations,
so these controls remain visible and interactive inside the browser's top layer.

### Detail YAML editor

The **Editor** tab on the detail page of each listed kind offers
YAML, a diff, and **Save changes**. Omniview tries the change with a dry run and
asks before it writes. Each open detail tab owns its draft; switching tabs keeps
it, but closing the detail tab or reloading discards it.

The YAML and the **Data** tab follow one rule. Both are read-only, with the reason
on screen, for a Node, ComponentStatus, CSINode, CSIStorageCapacity or VolumeAttachment; an object that a controller owns; an immutable object; the
Endpoints of a Service; the objects Kubernetes keeps for itself (`system:` roles,
the default roles, `system-` PriorityClasses); and when the cluster does not let
you update the object. For an object that Helm, Argo CD or Flux manages, or one in
`kube-system` or `kube-node-lease`, a warning is shown and repeated before a save.

If an object is deleted and made again while you edit it, the tab offers your
draft to copy and to discard.

A Secret's YAML is always read-only and holds no value: each key shows only its
size. Read and change values in the **Data** tab.

**Live** source follows the cluster until edited. A **Draft** keeps its original
UID and resource version; compare with the latest source or reset explicitly.
Local checks reject changes to Kubernetes identity and server-owned fields.
Snapshot-only, incomplete, or projected observations are **Read-only**. Schema
assistance is optional and loads only when the editor needs it.

## Frontend CI

On `feature/ui-next` the `UI checks` job of `PR Validation` (`.github/workflows/pr.yml`) runs the plugin's own checks: frozen install, lint, tests, the
script tests, and the build, which type-checks and bundles with `omniviewBundleV1()`, which refuses a bundle the host would refuse. The host's `--kubernetes-checks`
runner of `main` is not run here: it drives the old UI, which this branch no longer builds. The kit, the runtime and the point package come from npm at the
versions `ui/pnpm-lock.yaml` pins (see "The new UI on `feature/ui-next`").

## Resource v2 boundary

The resource provider uses one `resourcev2` domain and transport. Catalog operations are qualified by an explicit connection, type, and declared scope. Get, bounded enumeration, native queries, create, update, delete, actions, and advisory updates remain independent capabilities. Native label queries declare their language and input schema in the catalog.

Native types use `k8s:<actual-api-group>/<resource>`. The core API group stays empty (`k8s:/pods`), so a custom group named `core` remains distinct (`k8s:core/pods`). Helm uses `helm:releases`, `helm:repositories`, and `helm:charts`; the Polaris audit uses `audit:polaris`. Synthetic types cannot collide with native API groups. Served API versions belong to representation and schema bindings, not logical identity. The catalog retains the UI default and separately declares a managed-field-free model representation. IDs are native object names; namespace is an adapter-declared scope dimension. UID is an optional incarnation, and resourceVersion is an opaque observation or mutation precondition.

Only the host issues authority and row keys. A readable kube-system namespace UID supplies a nonauthoritative `kubernetes.namespace-uid.v1` hint with **connection-local** continuity on native resource Types and cluster-backed Helm releases. Local Helm repositories/charts have no cluster hint and remain isolated and unknown. Hints are Type-qualified, never catalog-wide; endpoints and credentials never establish backing identity.

For history and correlation, never for authorization, every cluster-backed Type also declares `Environment`: a set of fingerprints of the cluster itself that stays equal across connection stops, profile edits, restarts and kubeconfigs. A connection declares only what its caller can read, because most users cannot read the `kube-system` Namespace, so no single fingerprint is required. `kubernetes.namespace-uid.v1` (the UID above) is strong and exclusive. `kubernetes.root-ca.v1` is the SHA-256 of the public key of each certificate (at most 8) in the `kube-root-ca.crt` ConfigMap that the controller manager publishes to every namespace, read from the first namespace the caller can read among its own, the watched ones, `default`, `kube-system` and `kube-public`; it is strong, so a caller with access to one namespace identifies the cluster. A caller that can read no ConfigMap gets the root of the verified TLS chain under the same scheme, strong only when the serving certificate names `kubernetes.default.svc` and the operating system does not trust the root, otherwise weak. `kubernetes.cluster-property.v1` is the About API cluster ID, strong only when it is a UUID. A weak fingerprint never identifies and never joins two clusters; a connection with no strong fingerprint declares no durable identity, and neither do local Helm repositories and charts or the audit. No value comes from a kubeconfig path, a context or connection name, an endpoint or a credential. Everything but the namespace UID is read once, when the connection starts, and a refresh carries it forward and re-reads only the UID.

**Known limit.** Two different clusters that share a root certificate authority (a private fleet CA, or local profiles created by one tool) are told apart by the `kube-system` namespace UID, the only exclusive fingerprint. A user who cannot read `kube-system` on either is identified by the CA alone, so for that user the two can be taken for one environment. Reading the Namespace (`get` on `kube-system`) removes the ambiguity; a cluster property ID is strong but not exclusive, so it does not.

Finite reads use native client-go operations and source-only continuation tokens. Enumeration keeps unknown totals unknown. The implementation-candidate `omniview.resource-wire-policy.v1` separates 16 MiB resource documents, 32 MiB aggregate frames, and at most 256 records from the host's smaller predicate/projection limits. Resource-only HTTP clients bound decompressed finite responses and each native watch frame before client-go materialization. Their actual SDK connection-generation context also cancels discovery APIs that internally use background contexts. Independent logs, exec, and metrics streams keep their native framing rather than receiving a finite aggregate body cap.

Kubernetes enumeration and label queries size each native List to the room left in the source page, never above the requested page size, so a page costs about one List per namespace it touches instead of one per object. A Kubernetes continue token names the snapshot revision and the next key, not the limit, and resumes after the last object of the List that returned it. Every List is therefore sized so that all of its objects can join the page, and each page's cursor is the token of its last List. When the wire budget ends a page early, the same position is requested again with exactly the objects that fit; when the resource response transport refuses a List for exceeding 32 MiB decoded, the List is repeated at half the limit. A server that ignores the limit can return a complete unpaginated list only when the entire list fits; otherwise acquisition fails without truncation. Cursors bind the request and connection generation, expired continuations require a fresh acquisition, and an individually oversized object fails with `RESOURCE_LIMIT`.

Resource tables, namespace selectors, repository chart drawers, and native dashboard adapters request `collection: true`. The runtime follows bounded source pages in the background and exposes the full acquired collection; source cursors are transport details, not UI navigation. Searches, filters, sorting, selections, and dashboard counts operate across that collection. Table selections use host record keys in one collection-wide selection state, reset when the target context changes. Unknown source totals remain unknown, and collection acquisition does not strengthen best-effort consistency.

Workload cards open the same canonical resource tables as the sidebar and search, preserving the selected connection. Metadata fields and collection health badges wrap independently on narrower views instead of overlapping. Dashboards and namespace selectors show no source-page controls.

Collection acquisition exposes loading and errors with an explicit retry action. Retry reacquires the failed catalog, target resolution, or collection stage. Changing target, scope, representation, route, plugin, or catalog identity must not mix records or selection from different target contexts.

Resource table errors display the safe detail from structured host errors instead of converting error objects to text.

Repository chart drawers resolve the selected native repository before background pagination through the chart Type's declared `repository` query dimension. Chart identity remains `helm:charts` with native opaque ID and only `domain=helm-client` identity scope; repository is not another identity field. Only configured repository bindings participate, and unrelated indexes are not loaded for a repository-scoped collection.

Valid empty `oneOf` selections for Helm release namespaces, repository domains, or chart repositories return an empty source page before any native or filesystem acquisition. Empty selections never become unscoped queries; pages retain explicit coverage and best-effort consistency without continuation.

Existing informer updates remain explicitly **bestEffort**. Cache readiness does not prove an atomic snapshot, replay, gap-free delivery, or P05 source continuity. Native `{namespace,GVR}` acquisitions are shared only while consumers remain; the final consumer stops the underlying LIST/WATCH and releases its cache. Connection teardown stops all remaining sources.

Watch failures use SDK error codes. `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND` and `UNSUPPORTED` (a native method the cluster does not support) are terminal for the host. Failures that clear on their own report a code the host reopens the source on: `UNAVAILABLE` for throttling (HTTP 429), server errors, dropped connections and the informer cache-sync deadline; `CONNECTION_ERROR` for refused, reset or unresolvable connections; `TIMEOUT` for deadlines, gateway timeouts and TLS handshake timeouts. Certificate failures report `CERTIFICATE_ERROR` and other unclassified failures report `PROVIDER_ERROR`. Unrepresentable records retain their classified conversion error. These states do not claim source continuity.

Once a snapshot is delivered, one shared `GET /version` probe per connection (every 8-12 seconds, 15 second timeout) watches for an unreachable API server. Any HTTP response, including 429, 5xx, 401 and 403, proves the server is reachable. Every source of the connection is reset with `continuityLost` only after three probes in a row get no response and no informer of the connection received a watch event or bookmark in that time, because a reset stops the informers and relists everything against a server that may already be struggling. A probe that cannot be built, such as a missing REST configuration, never resets sources.

Connection startup acquires bounded discovery, scope and native identity only. Catalog representations contain body-format ID/revision, never schemas. Default catalog observation performs no native network work; explicit eligible refresh reacquires discovery at most once every 30 seconds. A failed refresh cannot poison observation of the installed valid snapshot. A refresh that involves an API group that does not answer never takes a kind away on the strength of it (below). Kubernetes advertises consumer-owned best-effort updates without ordinary acquire-on-connect inventory.

**What the catalog promises (interim).** It is complete for every API group that answered discovery; groups that did not are listed in the connection fact `kubernetes.unavailable_api_groups` (see Connection/server metadata). The host refuses a connection whose catalog is not complete, and one broken aggregated API (metrics-server down is the usual one) must not keep a user out of a working cluster. This is an interim: the intended end state is an SDK coverage that can say "complete except these named groups", which the host admits; the plugin then reports its coverage honestly again and the fact goes.

**Where the line is.** The start fails, and no catalog is published, when the discovery index (`/api`, `/apis`) cannot be read, when discovery lists no API resource at all, when a group version answers 401 or 403 (credentials or permissions are refused, never "unavailable"), when a group version answers as another one, when a built-in group version (core `v1`, `apps/v1` and the other groups kube-apiserver serves in process) does not answer or serves a document that parses and is wrong, and when the index or a built-in group version has not answered when the acquisition deadline ends (they have no bound of their own). A group version of an extension group whose document fails after the index was read for any other reason (an error answer, a body that is not a discovery document, a version the aggregator marks stale) is unavailable. So is one whose document parses and is wrong (a resource without a name or a kind, the same resource twice, versions of a group that disagree on whether a resource is namespaced: reason `invalid`) and one whose document has not answered within a bound (reason `timeout`): a read that hangs, as an aggregated API's does when a network policy black-holes its backend, must not keep a user out of a working cluster. On a server without aggregated discovery each group version is a request; those of the extension groups are all made at once, as client-go makes them, and each has half of what is left of the acquisition deadline after the index, at most 5 seconds (client-go gives each 32 seconds, longer than the default 10-second deadline, and the API server's own availability check gives up on a backend after about 5), so however many hang together they cost one bound. With aggregated discovery the server answers for a backend that hangs and marks it stale. The kinds of a group version that was never read are left out of the catalog; a group version the catalog knew keeps what the catalog knew of it (below).

Limits of the bound, measured and not fixed: the connection's rate limiter (50 requests a second, burst 100) refuses at once a read that would have to queue longer than the bound, and the group version is named `failed`, not `timeout`: on legacy discovery with more than 100 group versions and a short acquisition deadline healthy groups are named (29 of 150 at 1 second, 54 of 250 at 4 seconds, none at the 10-second default) and every heal attempt repeats it; a slow index (8.8 seconds of 10) leaves a short bound and names slow but healthy extension groups `timeout` until a later attempt finds the index fast; reading every extension group at once is a burst of goroutines and connections for at most one bound (about 7 goroutines per hung read: 465 for 150 healthy groups, 1055 for 150 hung ones, and about 70 HTTP/1.1 connections).

**What a refresh keeps.** When the catalog lacks a group, or a refresh finds a group version that does not answer, the kinds of a built-in group and of a group version that is listed and does not answer stay, and everything else follows the server: a kind a successful answer lists is added; a kind it no longer lists, and a group the index no longer lists, is gone. But only a healthy index removes a kind: one that lists none of the extension groups the catalog knew is a stale replica, a filtering gateway, an aggregator that restarted without its cache, or every one of them deleted, and discovery cannot say which, so nothing is removed, the groups whose kinds stay are named with the reason `absent`, and the heal goes on (a kind gone stale is cheaper than one that vanished with the loop that would have brought it back). The limit: if every extension group the catalog has kinds of is deleted at once, their kinds stay until a reconnect and the heal keeps reading every 5 minutes; a catalog whose only extension groups are down (metrics-server is the usual one) has no kind to lose, so deleting them ends the heal. An index that fails to answer fails the attempt and removes nothing; a version the aggregator flags stale is listed and keeps its kinds. A degraded answer for one extension group, a document that lists no resource where the catalog knew some, is believed. A refresh of a connection that never lacked a group replaces the catalog as it always did. A discovery that lists nothing is refused, not taken for the removal of every kind.

**The heal.** While the catalog lacks a group the provider reads discovery again after 30 seconds, then after 1, 2 and 4 minutes, then every 5 minutes, until every group answers or the connection stops; a group that answers adds its kinds without a reconnect. One wait is pending for a connection, with no timer or goroutine for each group; an attempt on a server without aggregated discovery starts one goroutine and one timeout for each extension group version, for at most one bound. An attempt costs the discovery (two requests on a server with aggregated discovery, one more for every group version on a server without it) and one request for the cluster identity; a group that never answers costs that every 5 minutes, and a group that hangs holds its request open for one bound on top of it, however many hang together. The host reads the new kinds at its next demand and does not push them: an open graph observation answers `RESET_REQUIRED` once, drops its demand and shows the failure until it is synchronised, and growth while it is failed produces nothing more. Across a restart the first discovery has no earlier catalog, so a group that is down then has no kinds until it answers.

`ResolveSchema` accepts one exact current representation or one auxiliary resource/key/revision. Native schema demand fetches only its discovered group/version, coalesces concurrent owners and reuses fresh results for 30 seconds. Revalidation occurs only on later demand, never on a timer or catalog refresh. Schema-only changes never change support revision or native authority. Missing or denied OpenAPI leaves independently admitted raw browsing usable.

Before publication, the provider sets `nullable: true` on exactly
`io.k8s.apimachinery.pkg.apis.meta.v1.Time` and
`io.k8s.apimachinery.pkg.apis.meta.v1.MicroTime`.
It preserves the fetched source bytes and resource bodies.
It changes only those component spans in the published document.
The document revision hashes the published bytes; the host digest also reflects the correction.
The correction uses exact `components.schemas` spans, not case-different aliases.
`GetSchemaDocument` serves bytes whose SHA-256 equals the binding revision.
Generic host null checks remain strict.

One provider-wide 32 MiB retained-schema budget covers every connection. At most four demanded documents may be read or decoded concurrently; each remains capped at 16 MiB. Identical corrected bytes share retained accounting only after independent route admission. Each connection generation owns at most 256 demanded group/version entries, including failures. Aggregate retention pressure returns retryable `RESOURCE_LIMIT`, rather than caching invalid content. Replacement, failed publication, served-version withdrawal and teardown release owned bytes. One canceled waiter cannot cancel another owner; the final waiter and generation retirement cancel owned work. The host remains the sole schema normalizer.

Helm values enrichment selects only `helm:releases`, auxiliary key `values`, one exact namespaced release reference and its optional observed release-version `SourceRevision`. Native metadata lookup filters that release name; there is no enumerate-all-release schema work. A changed source revision fails with `RESET_REQUIRED`, while a current chart without a values schema is positively absent. An installed-release values schema never describes a selected replacement chart. Helm failures never require or grant Secret access for native Pod schemas. Native errors remain public-safe, and all requests reuse the existing authenticated bounded client.

Tables and navigation use canonical references, routes, target membership, and host keys. Raw tagged integer Values stay exact; display adapters narrow only safe integers to numbers and retain wide integers as `bigint`. Restart counts and image-byte totals preserve exact mixed integer arithmetic. Mutation and action requests retain known UID and revision guards. Native connection discovery, explicit overrides, and disabled routes remain separate; host persistence owns desired profiles, not provider-side kubeconfig edits. Specialized React Router routes retain decoded colons and protect native Type slashes as `%2F`.

Legacy built-in Kubernetes resource page paths and table column preferences migrate using an explicit provider-owned mapping. Preference migration uses configured connection IDs and explicit plugin-wide keys, never a guessed connection/type boundary. Unknown types, missing connections, and ambiguous connection prefixes are reported and retained. Column and toolbar preference originals remain in place and are also copied under the `kubernetes-legacy-preference-backup:` prefix within their existing storage namespace; existing canonical preferences are never overwritten. Both plugin-local preferences and active host-profile table preferences migrate independently. Resource tables wait for connection discovery and migration before reading their initial choices. Reloading does not replace either backup or canonical values.

The provider exposes `PreferenceMigrationGate` for host-owned resource tables. It waits for configured connections and completes the same migration before rendering table children. Unconvertible entries remain intact and are reported once per stored issue; newly encountered issues are reported separately.

Historical `events_v1_Event` routes and `events::v1::Event` preferences use the
registered `k8s:events.k8s.io/events` binding. Saved `kubernetes-sidebar-order`
items and nested child IDs migrate before sidebar state initializes. Group IDs
and current canonical choices stay intact. Unknown resource IDs are reported and
retained; the first complete order is backed up under
`kubernetes-legacy-preference-backup:kubernetes-sidebar-order` before any rewrite.
Later drag saves and reloads do not replace that original backup.

Native and Helm resource sidebars and drawer factories register through `extensionRegistrations` at `omniview/resource/sidebar/infopanel` and `omniview/resource/drawer`. Exact `{pluginId, resourceKey}` metadata selects each opaque logical Type without parsing its spelling. Standard views and shared actions are identical for table and linked-resource drawers; the supported default drawer factory remains available for CRDs and other dynamically discovered resources without a dedicated sidebar.

Standard resource YAML drawers submit through the resource-v2 mutation hook using the original contextual route, reference, known incarnation, and observed revision. The editor requires catalog-advertised `mutationUpdate` support for the exact scope; the catalog's `update` capability describes advisory watch updates, not writes. Missing identity, unavailable catalog metadata, and non-mutating resources cannot submit. YAML integers retain their exact values through tagged Value conversion. Pending writes reject duplicate submits, parse and native failures retain the draft, and only a successful native mutation replaces the dirty baseline with the returned record. Target/reference changes retire the old editor state, so late results cannot overwrite another resource. Successful writes use the runtime's canonical resource-query invalidation.

Relationships are declared in the SDK's vocabulary and read by the host's one extractor from the body of each object; the plugin resolves none on request. The declarations (`resourcers/relationships.go`) are owner references (the owned object holds `owns`), what a Pod spec reads (the account it runs as, the claims, ConfigMaps and Secrets its volumes and variables name, what it pulls images with, its Node), selectors (a Service's, a NetworkPolicy's, a PodDisruptionBudget's), the Service an EndpointSlice is `member_of` and the Pods its endpoints `expose`, the Deployment or StatefulSet an HPA `manages`, the Role or ClusterRole a binding `uses` (by `roleRef.kind`), the Service a TargetGroupBinding of the AWS load balancer controller `uses` (`spec.serviceRef.name`), the Pods a SecurityGroupPolicy `selects` (`spec.podSelector`), and what an Ingress routes to. What no path in the body says is a derived link of the facts of its kind (`resource/facts`): every object holds `owns` for its single controlling owner, a StatefulSet `uses` the claims its templates make (`<template>-<name>-<ordinal>`), a binding holds `kubernetes.grants` for each ServiceAccount among its subjects, and a Helm release holds `member_of` for each member it rendered. The host records a link only for a type that holds a declaration, so a kind that needs links has one too. A relation of the plugin's own is named under its ID (`pkg/pluginid`), which the host checks. `TestTheRelationshipsTheHostIsGivenAreTheGolden` holds all of this, for every type of a catalog and the links of a small cluster, as `testdata/relationships/relationships.golden.json`.

The graph records changes to a Pod's `ready` (all regular containers ready, once any report) and `startedAt` (`status.startTime` in Unix milliseconds). RoleBindings and ClusterRoleBindings list up to 64 `subjects` as `Kind/namespace/name` within 1 KiB of JSON; users and groups have an empty namespace. The list is independent of the links to ServiceAccounts. A ConfigMap observation can report `dataChangedAt`, the latest `managedFields` time for `f:data`, in Unix milliseconds. It reads no data keys or values. **ConfigMaps remain sensitive:** history records neither the timestamp nor any label or fact. A Secret never derives this timestamp.

Pods, Nodes, Jobs, CronJobs, Deployments, StatefulSets, DaemonSets, ReplicaSets, HorizontalPodAutoscalers, Namespaces, PersistentVolumes and PersistentVolumeClaims report `status` (the list's word) and `statusRole` (how the list marks it). A word with no assigned role, such as `SchedulingGated`, has no `statusRole`. A Pod's `status` can say `CrashLoopBackOff` while its `phase` is `Running`. History records each change of role, but keeps the word only as last known: a change of word alone does not start a version.

Keys join what no relationship relates, across plugins: two resources that both carry a value that identifies one thing (an ARN, the DNS name of a load balancer, a security group identifier) are linked by the host that keeps history, and the plugin never names the other plugin. The plugin declares where such values are in a body (`resourcers/keys.go`, `KeyTable()`, in the SDK's `link` vocabulary), and the host reads them from the same bodies it reads relationships from. Every key is a reference: the object that carries the value names a resource of the cloud, under the relationship that reads from the object to what it names, so the object is the origin of the link (a Node `runs_on` its instance, and the instance does not run the Node). A field is read only for the objects it is about, which its condition says (`link.KeyCondition`: the text at a path is one of a few values, or begins with one). An object that does not meet it gives no key of the field and counts nothing; one that meets it and carries a value its kind does not accept (a security group named by its name, a Node of Fargate, which runs on no instance) makes no key, and the host counts the value as unresolved. These are the keys, and the host reads them for every object of the type it follows:

| Type | Path | Kind | Relationship | Condition |
| --- | --- | --- | --- | --- |
| `k8s:/nodes` | `spec.providerID` | `aws.ec2.instance` | `runs_on` | `spec.providerID` begins with `aws://`: a Node of another cloud is not read |
| `k8s:/persistentvolumes` | `spec.csi.volumeHandle` | `aws.ebs.volume` | `backed_by` | `spec.csi.driver` is `ebs.csi.aws.com` |
| `k8s:/persistentvolumes` | `spec.csi.volumeHandle` | `aws.efs.filesystem` | `backed_by` | `spec.csi.driver` is `efs.csi.aws.com` |
| `k8s:/persistentvolumes` | `spec.csi.volumeHandle` | `aws.efs.accesspoint` | `backed_by` | `spec.csi.driver` is `efs.csi.aws.com`: a handle that names no access point counts one unresolved value |
| `k8s:/persistentvolumes` | `spec.awsElasticBlockStore.volumeID` | `aws.ebs.volume` | `backed_by` | none (the in-tree volume, as `vol-…` or `aws://<zone>/vol-…`) |
| `k8s:/serviceaccounts` | `metadata.annotations.eks\.amazonaws\.com/role-arn` | `aws.arn` | `authenticates_with` | none |
| `k8s:/pods` | `spec.containers.#.image` | `oci.repository` | `uses` | none: one key for each repository, whatever the tag or the digest. The images of the init containers (`spec.initContainers.#.image`) are not declared, and no digest is: a path that almost no object has keeps the scan of the body of every Pod going to the end, which cost 15 points of ingest on the host's benchmark of a cluster of Pods for almost no key |
| `k8s:elbv2.k8s.aws/targetgroupbindings` | `spec.targetGroupARN` | `aws.arn` | `uses` | none |
| `k8s:crd.k8s.amazonaws.com/eniconfigs` | `spec.subnet`, `spec.securityGroups` | `aws.vpc.id` | `uses` | none |
| `k8s:vpcresources.k8s.aws/securitygrouppolicies` | `spec.securityGroups.groupIds` | `aws.vpc.id` | `uses` | none |
| `k8s:networking.k8s.io/ingresses` | `alb.ingress.kubernetes.io/security-groups` (a comma list) | `aws.vpc.id` | `uses` | none |
| `k8s:networking.k8s.io/ingresses` | `alb.ingress.kubernetes.io/certificate-arn` (a comma list) | `aws.arn` | `uses` | none |
| `k8s:networking.k8s.io/ingresses` | `status.loadBalancer.ingress.#.hostname` | `aws.elb.dns` | `uses` | none: the Ingresses of one IngressGroup share one load balancer, so each lists its host name |
| `k8s:/services` | `service.beta.kubernetes.io/aws-load-balancer-security-groups` (a comma list) | `aws.vpc.id` | `uses` | `spec.type` is `LoadBalancer` |
| `k8s:/services` | `service.beta.kubernetes.io/aws-load-balancer-ssl-cert` (a comma list) | `aws.arn` | `uses` | `spec.type` is `LoadBalancer` |
| `k8s:/services` | `status.loadBalancer.ingress.#.hostname` | `aws.elb.dns` | `uses` | `spec.type` is `LoadBalancer`; the name may begin `dualstack.` (the alias form of Route 53), which is the load balancer's name without it |
| `k8s:/services` | `spec.externalName` | `dns.name` | `exposes` | `spec.type` is `ExternalName`; `dns.name` is shared and weak, so a host shows the link only when it is asked for weak links |
| each type that discovery finds in a group that ends `.services.k8s.aws` (ACK), and has no row above | `status.ackResourceMetadata.arn` | `aws.arn` | `manages` | none |
| each type that discovery finds in a group that ends `.aws.upbound.io` (Crossplane), and has no row above | `status.atProvider.arn` | `aws.arn` | `manages` | none |

The annotations that list security groups and certificates are comma lists, which the declaration names as its separator; a path that names a list reads each of its elements. AWS writes its identifiers in lower case, and the controller of the load balancer reads `SG-0123abcd` as the name of a security group: the kinds of the identifiers refuse a value with a capital in it, so it makes no key. The kinds read the forms that a body carries and write the identifier: the provider ID of a Node (`aws:///<zone>/<id>` and the older `aws://<zone>/<id>`), the in-tree identifier of a volume, the handle of a volume of EFS (`<fs-id>[:<path>][:<fsap-id>]`, as a file system and as an access point when it names one) and the `dualstack.` alias. A TargetGroupBinding `uses` the Service of `spec.serviceRef.name` and a SecurityGroupPolicy `selects` the Pods of `spec.podSelector`, both in their own namespace, as relationships (`resourcers/relationships.go`), so that the links of the keys are reachable from the Kubernetes side. The host follows at most 48 types of a connection, the types of relationships first and then the types that bear keys: a cluster that serves every type the tables name spends 30 of them (the 29 that take part in relationships, with the TargetGroupBinding and the SecurityGroupPolicy, and the ENIConfig), and each kind of ACK or of Crossplane that a cluster serves spends one more, so a cluster with many of them is cut, and the host reports the cut.

A connection whose cluster's identity is readable declares the cluster as its key (`k8s.cluster`, the UID of the kube-system namespace, which is also its authority hint), so that two connections to one cluster carry one value. The UID lasts as long as the cluster does, through a reconnect and through a change of context or credentials; a cluster that was cloned from a copy of the etcd of another has the same one, so a host joins the two as one cluster. A caller who may not read the namespace declares no cluster key, so its connection joins no cluster holder through it, and the references of its objects are declared as before. The declarations are sent only to a host that announced the `linkKeys` feature, and a catalog that declares a condition needs a host that reads it: plugin-sdk v0.47.0 and the host change that reads `when` in the scan of the body (a host built on an SDK before v0.47.0 refuses such a catalog, and one built on v0.47.0 without the change would read the field for every object). `native_keys_test.go` runs the SDK's `linktest` over the catalog and joins what the objects refer to with what the cloud holds, and `resourcers/testdata/keys.golden.json` holds the declarations as the host reads them (`go test ./pkg/plugin/resource/resourcers -run TestTheKeysTheHostIsGivenAreTheGolden -update` rewrites it).

A connection also holds keys that its kubeconfig states, so that they are known while it is closed (`types.Connection.Keys`). They are read when the list of connections is built, from the cluster entry of the connection's context, with no call to the cluster: `http.origin`, the origin of `server` (scheme and host in lower case, the default port and the path left out; a URL with a user in it gives none), and `x509.spki`, the SHA-256 of the public key of each certificate of the certificate authority, from `certificate-authority-data` or, when the entry has none, from the `certificate-authority` file (read when the list is built; a relative path is relative to the directory of the kubeconfig; a file that cannot be read gives none, and no error). The hash is the SDK's `link.SPKIDigests`, the one way this plugin hashes a certificate into a key or a fingerprint (`kubernetes.root-ca.v1` is written by it too), so a certificate renewed with the same key keeps its key. A connection holds at most 16 keys: the origin and the first 15 public keys in the order of their values. Two contexts that name one cluster entry hold the same keys. The list is built again when the plugin starts, when the settings change, and when a file in the directory of a kubeconfig changes, so an authority file in another directory is read again at the next of those and not when it changes. A key that the SDK would refuse is left out and counted in a debug record, never listed, because one refused key refuses the whole list of connections. The SDK sends the keys only to a host that announced the `connectionKeys` feature; a host that did not is sent the connection without them. The cluster key of the catalog (above) comes in addition once the connection is connected.

The SDK's pair rule says that two things that hold the same origin and the same public key are one cluster: a connection and the EKS cluster it reaches (its endpoint and its certificate authority, in the AWS plugin), and two connections to one cluster, also while they are closed. One of the two alone joins nothing, because one authority signs many clusters and one address may front several. Contexts that reach several clusters through one gateway with one address and one authority hold the same keys, and the pair rule joins them; the kubeconfig says no more. **A cluster entry that sets `insecure-skip-tls-verify`, or names no authority, states none**, so its connection holds an origin and no public key, and no pair makes it the same cluster as its EKS cluster. Nothing weaker takes its place. The keys are public: an address and the hash of a public key. Nothing is read from the user entry or from the exec credential, so no key is a credential, and no key holds an account: the EKS cluster refers to the account of its ARN, and the AWS connection holds the account, which is what groups a cluster connection under it. The name of a context is display text even when it is an EKS cluster ARN, and so is the `cloud.account.id` label. `testdata/connection-keys.golden.json` holds the keys of the estate's kubeconfig as the host reads them (`go test ./pkg/plugin/resource -run TestTheConfiguredKeysOfTheEstateKubeconfigAreTheGolden -update-connection-keys` rewrites it).

A connection also says how it signs in (`types.Connection.SignIn`) when the kubeconfig says it: the exec block is an EKS one that names a profile, and the plugin reads all of it. It then names that profile as the key a connection of the AWS plugin holds for it (`aws.profile`, the profile's name and a digest of the path of its file: the block's `AWS_CONFIG_FILE`, else the plugin process's, else `~/.aws/config`), with the cluster, the region and the role of the block, and a role also by its ARN. No secret is read, and nothing is stated for a profile that only the environment of the process names.

What the keys cover is what the table says, and no more. No key comes of the security groups of the frontend NLB of an Ingress (`alb.ingress.kubernetes.io/frontend-nlb-security-groups`) or of the cloud provider's `service.beta.kubernetes.io/aws-load-balancer-extra-security-groups`; of the certificates that an IngressClassParams sets or that the controller discovers from host names; of what the controller creates itself or finds by tag; of the Gateway API; of `spec.loadBalancerClass`, which names the controller that serves a Service and no load balancer (only the status does); of the subnets and security groups of the network annotation of a Pod (`vpc.amazonaws.com/pod-eni` holds JSON in a text, which no path reads: an ENIConfig and a SecurityGroupPolicy name them instead); of an IP address (a private range repeats across networks); of a digest of an image (no plugin holds one); of a Node of another cloud; of the namespaced kinds of Crossplane's provider (`.aws.m.upbound.io`); or of what the add-ons of EKS, External Secrets and the CSI driver of secrets name. One thing is still read wrongly, because a condition reads the object itself and nothing else: an Ingress whose IngressClassParams set `certificateArn`, which the controller reads in place of the annotation, still refers to the certificates of its annotation. The three faults of the first declarations are fixed: a Service that is no longer of type LoadBalancer refers to nothing (its fields carry the condition), `SG-0123abcd` is a name and joins no group, and a host name that begins `dualstack.` joins its load balancer.

Relationship declaration membership uses the complete route catalog, including Helm and audit types, rather than only discovered Kubernetes API bindings. Catalogued types without declarations return an empty declaration set; unknown types still fail with `NOT_FOUND`. Connection-generation leasing remains required for all metadata reads.

Native object-reference links use exact catalog bindings by observed API group and kind, never legacy GVK tokens or guessed plurals. Known core Pod endpoint references use `k8s:/pods` independently of OpenAPI availability, including the controller shape with omitted API version and known UID. Namespaces and known incarnations remain guarded; incomplete, ambiguous, or unavailable bindings stay explicitly unresolved.

Resource-scoped terminals, logs, metrics, and port forwarding carry original tagged Values plus actual canonical references and routes, never decoded display objects. Built-in stream selectors check supplied observations against the explicit matching route, provider, Type, scope, name, and known UID without acquiring another target Get permission. Fresh external Pod shells additionally verify the authoritative Pod with Get, as described under Integrated Terminal. Neither body data nor a reference grants authorization. Pod and Node terminals retain native container/command behavior; PATCH-only node cordon/uncordon keep their native permissions and atomic UID guards. Native utility stream engines remain unchanged. Per-connection Prometheus overrides use string query parameters (`prometheus_service_name`, `prometheus_service_namespace`, `prometheus_service_port`), not fabricated observation fields. Ordinary cluster metrics omit resource intent.

The Kubernetes API, network, and certificate error classifier preserves native causes for local inspection but exposes only fixed, public-safe classification messages. Server messages, endpoints, network diagnostics, and certificate details stay in the wrapped cause, not this classifier's public error fields or serialized error text. The resource gRPC transport independently preserves its existing sanitization; asynchronous logs use a separate event path and are not covered by this classifier guarantee.

A request that produced no API response is classified by cause rather than reported as an opaque failure. Timeouts (including a TLS handshake that never completes) report `TIMEOUT`; refused, reset, unreachable, and unresolvable connections report `CONNECTION_ERROR`; a stream that ends early or a lost HTTP/2 connection reports `UNAVAILABLE`; certificate verification failures report `CERTIFICATE_ERROR`. Kubernetes 502 and 503 report `UNAVAILABLE`, 504 and a 500 with reason `ServerTimeout` report `TIMEOUT`, and other 5xx statuses report `PROVIDER_ERROR`. Failed connection starts, native resource operations, and log streams log the closed class and reason (`error_class`, `error_reason`) and the Go type of the innermost cause (`error_type`), never the error text. Native log operations return the reviewed class of a failure (`FORBIDDEN`, `NOT_FOUND`, `INVALID_REQUEST`, `UNAVAILABLE`, and so on) instead of `INTERNAL`.

Metric queries and subscriptions use the SDK's sole connected-generation lease, never a stopped profile or first-connection fallback. Canonical connection retirement evicts native metric clients, detection results, proxy-failure state, and SPDY tunnels; pending work cannot publish into a later generation, and unrelated connections remain active. Helm configurations are operation-local rather than cached: HTTP-only Helm clients reuse the existing bounded TLS/exec/EKS transport, merging RPC cancellation with the source connection lifetime without mutating shared clients or reimplementing Helm storage.

Native logs borrow a streaming client constructed once alongside each resource connection generation, from the same configured TLS/exec/EKS transport. The streaming client does not use finite resource-response buffering: both emitting and silent follow streams return after HTTP headers, before body completion. Log readers and source watchers retain the SDK's sole generation lease until closure or cancellation. Retirement cancels active streams before destroying their client and closing idle transport connections. Finite resource and JSON watch budgets remain unchanged; finite log limits remain in the log adapter.

**Replay markers.** A log reader built on plugin-sdk v0.22.0 or later that asks for them (the session parameter `omniview.log.replay-markers` = `1`) is told where each source's replay ends: the SDK flags the first n lines of a source's stream `replay` and sends `SOURCE_CAUGHT_UP` after the n-th. The Pod log handler declares the count (`Handler.ReplayCount`), so every source streamed through it has one: the containers of a Pod (init, regular, ephemeral, and the previous instance) and the containers of the Pods that a workload resolves to. The count is one more read of the very stream the follow opens (the same container, `tailLines`, `sinceTime` or `sinceSeconds`, `previous`, `limitBytes` and timestamps, and none of the finite read's clamps) with follow off, counted as it arrives through one 32 KiB buffer whatever the tail, the byte limit or the length of a line. A line is what a line feed ends; the last record that has none is a line only when the stream ends where the body does (a previous instance; a byte limit that cuts a record that is whole in the log, which the count tells by asking for a little more than the limit). A window of `sinceSeconds` is resolved once, to a second, for the count and the stream of an opening that asks, so that both start at the same instant. The count costs one read of the tail for each opened source (the SDK's review measured +12 ms for the default 1,000-line tail of 100-byte lines and +86 ms and 10 MB for a tail of 10 MB, on loopback) and is bounded to 5 s. **A count that could not be had within 5 s returns a number the stream never reaches: this opening is never marked caught up; a consumer must treat a source that is not yet marked as UNKNOWN and must not use the per-line flag of an unmarked source as a fact** (every line of that opening is flagged replay, live ones too; the stream opens at once; no number is guessed). That is a workaround for a missing producer signal: the SDK needs an answer of its own from `ReplayCount`, specified in `docs/status/SDK3-k8s.md`. A refusal (403, 404, a container that has not started, no previous instance) is an error of the class the stream's open gets, never 0. A reader that does not ask gets the stream it always got and is never counted. The host does not read the markers yet. Details and measurements: `docs/status/SDK3-k8s.md`.

The old mandatory CRUD/Find registration generator, public resource DTO stack, and duplicate `get_resource`, `list_resources`, `delete_resource`, `list_namespaces`, and `get_pod_logs` custom tools are retired. Kubernetes no longer registers a standalone tools capability or constructs a separate resource-tool client stack. The host generates MCP resource tools from the admitted route catalog, negotiates namespace values through scope discovery, and consumes bounded native log sessions through the existing resource controller. Shared native utilities remain available to their other consumers.

The replacement resource path retains native label selectors, every served API version, and the declared managed-field-free model projection without changing the UI default. Omitted list namespace selects the admitted all-namespace scope; namespaced Get/delete require a namespace and cannot widen configured restrictions. Native pages remain capped at 256 items while the host can collect up to 500 with truthful continuation metadata. Delete sends observed UID and resourceVersion preconditions. Finite pod logs default to 200 tail lines, clamp at 5,000, and cap output at 1 MiB; omitted container selection is delegated to Kubernetes, not promised to mean the first container. Logs do not add a hidden Pod Get requirement.

The owned kind/history audit fixture below is unchanged. Helm release enumeration is bounded through native Secret/ConfigMap storage; other Helm storage drivers are not advertised as bounded enumeration sources.

Node drain accepts `gracePeriodSeconds: -1` to leave Kubernetes eviction grace unset, preserving each pod's native termination grace period. The drawer sends that sentinel explicitly. Omitting the parameter retains the 30-second action default; zero requests immediate termination, nonnegative integers override the grace period, and all other negative values fail before cordon or eviction.

## Resource event and table performance

Informer updates with the same nonempty resource version and the same UID, name,
namespace, API version, and kind now stop before JSON encoding and watch delivery.
Changed or empty versions and identity replacements still emit updates. Initial
ADD replay remains intact.

Resource tables discover label and annotation columns from their existing
unfiltered resource result, without another resource subscription. Existing
per-resource storage keys remain shared across connections. New keys start
unselected; updates with no new keys preserve selection state and write nothing
to localStorage. Combined table columns retain their reference until inputs change.

Column discovery reads each retained row body once. A source view keeps the immutable
body of every unchanged record, so a sparse update reads only the bodies it brings
while every row, offscreen rows included, still contributes its keys; keys are only
ever added. Toolbar value filters (the Pod table's node and controller, for example)
take their options from the same complete, unfiltered collection, one pass per update,
and keep the same option arrays while their members are unchanged, so a status-only
update leaves the toolbar nothing to render. An option leaves with the last row that
has it. Cells whose renderers read only their row's data (select, name, namespace,
age and actions, the audited Pod columns, label and annotation columns, and metric
columns) declare `dataTableCellDependencies: 'data'`, so the base-ui virtual body keeps
them through selection, sort, filter and search changes; the select and namespace
cells follow their own state through table subscriptions. The row action trigger
reads no collection snapshot: only the open menu resolves its row's record. One scope
per table reads the host's drawer and activity contexts once and hands rows stable
forwarding actions, so rows and link chips do not render again when the drawer opens
or an activity arrives; a chip outside a table opens a scope of its own. Namespace
cells keep a native copy button reachable by keyboard, but defer its glyph and the
filter subscription until pointer entry or keyboard focus. Reserved width prevents
text movement. Copy failures show feedback and remain retryable. Metric cells share
one table observation (see `docs/native-metrics.md`).

Resource tables opt into shared immutable-row sorting with `meta.dataTableImmutableRows`.
Row bodies stay read-only, and accessors for cached built-in text sorts must be pure.
Nonsort updates retain the existing order while returning rows from the current model.
The changing admitted-record map wraps only the active row menu, not the virtualized row
tree. An open menu still loses its actions when its record leaves the collection.

The fixed-height viewport keeps at least 32 rows of overscan on each side. Compared with the
previous 24, this adds 240 pixels of buffer in each direction at the 30-pixel row
height without mounting the collection. Overscan is a finite buffer, not a
substitute for bounding main-thread work.

The renderer sprint ([#459](https://github.com/omniviewdev/omniview/issues/459),
[#465](https://github.com/omniviewdev/omniview/issues/465)) measures the combined
runtime, shared-table and plugin changes with a local, complete 5,000-Pod fixture.
Individual gains are not isolated, CPU slowdown is not M1 certification, and
contended-host frame timings are not acceptance evidence.

Dashboard events now render a measured, overscanned viewport rather than mounting
every event. Filtering, search, warning counts, ordering, and object links still
cover the full event collection. The overview owns its Pod subscription and passes
its namespace-filtered result to the Pod summary card, avoiding duplicate live
event delivery and cache application. Initial List calls were already query-deduplicated.
Namespace scope changes reset the event viewport to its newest entries; live
updates preserve the current viewport. CI also runs age-clock tests explicitly
under `America/New_York` to enforce DST boundary coverage.

Age cells share one visibility-aware scheduler per renderer package. They preserve
second/minute/day formatting, stop while the document is hidden, refresh on resume,
and remove the final timer and visibility listener on unmount. Pod metrics acquire
only when CPU or memory columns are visible in a visible document. Persisted column
visibility applies before the observer mounts; pausing the observer does not
remount table rows or discard selection, filtering, focus, or scroll. Dashboard
metric consumers also pause while the document is hidden.
Pod and Node tables discover current-value metric columns from the admitted source
catalog. Custom columns start hidden and appear in the column picker without a
Kubernetes plugin rebuild. Visible metric columns contribute to one shared host
observation over mounted rows; cells never fetch. Catalog and observation use the
same durable source choice, including explicit native or external selection.
The single visible clock also checks wall-clock and time-zone changes once per
second, refreshing old labels after clock corrections without formatting them
on ordinary young-cell ticks.

Synthetic provider measurements for 300 representative pods: unchanged replay
0.054 ms, zero encoded bytes and allocations; changed updates 7.442 ms,
1,453,200 encoded bytes and approximately 6.63 MB allocations. These are different
workloads on the new handler, not a native before/after CPU comparison. Warm
informer List still serializes complete objects: 300 pods took 8.132 ms and
1,452,900 bytes; 3,000 took 75.024 ms and 14,529,000 bytes with fake clients.

These changes reduce provable event and storage work. They do not establish a
reduction in the reported 53.5% Graphics and Media / 35.6% WebContent CPU on a
300-pod connection. Native acceptance requires matched cluster, viewport, event
rate, warmup, and repeated dashboard/table/hidden-view captures.

Remaining work includes generalized single-owner ingestion, bounded transport,
projected resource representations, and source paging with complete query
membership and sorting. Event virtualization bounds mounted DOM, not event
acquisition, deduplication, or sorting. Do not truncate results or remove initial
ADD replay without proving List/watch handoff correctness. The
[performance tracker](https://github.com/omniviewdev/omniview/issues/212) links
agent-ready work, measured receipts, and SDK-v2 carry-forward requirements.
[FreeLens watch ownership](https://github.com/freelensapp/freelens/blob/0c8f34ac6c5fe6546e25c7591abe335c8ca2b689/packages/core/src/renderer/kube-watch-api/kube-watch-api.ts#L107-L196)
and its [virtual list](https://github.com/freelensapp/freelens/blob/0c8f34ac6c5fe6546e25c7591abe335c8ca2b689/packages/core/src/renderer/components/virtual-list/virtual-list.tsx#L46-L123)
provide source references, not measured performance parity.

Regression checks:

```bash
cd ui
pnpm exec vitest run src/components/tables/ColumnFilter/useDynamicResourceColumns.test.tsx
pnpm exec vitest run src/utils/ageClock.test.tsx src/components/kubernetes/table/shared/TableMetrics.test.tsx src/components/shared/table/ResourceTable/index.test.tsx
pnpm exec vitest run src/components/shared/table src/components/shared/ResourceLinkChip.test.tsx src/components/kubernetes/table/shared/cells src/components/kubernetes/table/shared/columns
AGE_CLOCK_BENCH=1 pnpm exec vitest run src/components/kubernetes/table/shared/cells/AgeCell.benchmark.test.tsx --silent=false --reporter=verbose
cd ..
GOWORK=off GOFLAGS= go test ./pkg/plugin/resource/resourcers -count=1
GOWORK=off GOFLAGS= go test ./pkg/plugin/resource/resourcers -run '^$' -bench 'Benchmark(MakeEventHandler|Base_ListRepresentativePods)' -benchmem
```

The hook regression includes a zero-storage-write smoke check for unchanged keys
and empty results. Release 0.8.1 consumes the published runtime 0.9.1 reducer fix
through the `~0.9.1` dependency range and its matching pnpm lock entry.

The opt-in age benchmark mounts 300 and 3,000 real cells with controlled time;
its counters are not native CPU measurements. `AGE_CLOCK_BASELINE=1` requires
preserved pre-change cell source and asserts its old timer behavior, so it cannot
silently label the current implementation as the baseline. Storybook
`Dashboard/EventsTable` fixtures `Viewport300`, `Viewport3000`, and `Viewport30000`
exercise bounded mounting, final-item search, keyboard scrolling, varying row
heights, resizing, reordering, loading, and empty transitions.

## Connection route encoding

Cluster IDs are opaque values, including EKS ARNs containing `/`. Encode the ID with `encodeURIComponent` whenever constructing `/cluster/:id` links, including resource navigation, dashboard shortcuts, and connection settings. React Router returns decoded parameters; encode them again when constructing a new URL. Do not encode the entire path or decode an ID before inserting it into a path.

## Connection readiness

The resource route subtree uses the shared runtime `ConnectionBoundary`, so direct URLs, history, search, and sidebar navigation cannot mount resource hooks before the connection is ready. Navigation does not connect automatically: use **Connect and continue** to start the connection and resume the exact destination. Cluster selection and connection editing remain available offline.

Connection failures offer retry and credential-edit recovery. A disconnect removes protected resource content; watch progress and individual resource permission errors remain separate from connection readiness. The host protects detached resource drawers using the same runtime boundary.

Cluster connect and disconnect failures use the runtime's single structured error notification. Hub, grid, and list actions consume the rejected lifecycle promise without adding a second raw JSON notice. Returned unsuccessful connection statuses still show their existing warnings, failed starts do not navigate, and row loading indicators clear after settlement. Unrelated errors, such as clipboard failures, keep their own notifications.

The splash shows the saved cluster identity while checking, connecting, or recovering: avatar, provider, display name and description, context, auth-user name, kubeconfig path, and full connection ID. Display overrides are honored. Metadata loads independently without connecting; a missing or failed metadata read leaves the route ID and recovery controls visible. Credential contents and arbitrary metadata are not displayed. Successful connection replaces the splash with the requested resources.

Storybook's **Connections/ConnectionBoundary** stories provide mocked loading, disconnected, connecting, authorization, missing-connection, and error states, including metadata loading/failure. Interactive recovery opens a mocked Pod table instead of a redundant connected splash. The preview makes no backend connection requests.

Kubernetes plugin 0.13.0 requires Omniview 0.19.0 or later for native Pod exec and pins the published `@omniviewdev/runtime` and `@omniviewdev/vite-plugin` 0.19.0 cohort with `@omniviewdev/base-ui` 0.10.0 and `@omniviewdev/editors` 6.1.3. Native-command planning uses SDK 0.12.0. The shared TreeList contract is available in Omniview 0.17.0 or later. Profiling support was introduced in SDK 0.11.0 and stays off by default. Historical plugin 0.12.0 retains the 0.14.0 UI/runtime cohort and requires Omniview 0.15.0 for profiling controls; 0.11.0 requires Omniview 0.14.0 for transactional settings; 0.10.0 requires Omniview 0.13.0 for connection/server metadata; 0.9.0 requires Omniview 0.12.0 for resource-v2 integration and collection-wide views, and 0.8.2 uses its older compatible producer cohort.

## Plugin-process profiling

Profiling is off by default. In Omniview 0.15.0 or later, enable plugin profiling in the developer settings, save, and restart the Kubernetes plugin. Capture CPU, heap, or Go execution traces from the plugin process, not the desktop host or Kubernetes workloads. Disabling profiling also requires saving and restarting the plugin; the old endpoint closes when the process stops.

The SDK serves profiling on a loopback-only endpoint. Treat profile files as sensitive process data; do not expose the endpoint or publish captures containing private data.

When host telemetry is enabled, each Kubernetes informer source emits a
`kubernetes.source.snapshot` span. The span ends when its initial snapshot
finishes; it does not remain open for the lifetime of the watch.
`resource.provider.request` shows each GET, LIST or WATCH attempt through
response headers, including retries and HTTP status when available. Resource
kinds outside the built-in allowlist appear as `other`. These spans omit
cluster and object names, request URLs and API error messages.

SDK v0.19.1 adds the host's optional Client ID to plugin trace resources as
`omniview.client.id` and to Pyroscope profiles as `omniview_client_id`.
Set the value in the host telemetry settings, then restart Omniview and the
plugin. Empty Client IDs add no label.

## Connection/server metadata

The resource provider publishes facts about a connection that is connected through the optional SDK `connectionMetadata` trait. The keys are the exported `Fact*` constants of `pkg/plugin/resource/connection_metadata.go`, which says what each means; where a label (`connection_labels.go`) says the same thing the fact has the label's own key, so one name means one thing in both layers. Each fact is read on its own, bounded and at once with the others: a read that fails, or that the user may not make, loses no other fact. A fact the cluster does not state, or that the user is refused, is absent (never an error shown to the user); a read that gave no answer leaves the last value, which the SDK marks stale. No value holds a credential, a token or certificate material.

| Key                                                         | Source                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kubernetes.server`                                         | Resolved REST endpoint, without userinfo, query, or fragment                                                                                                                                                                                                                            |
| `kubernetes.server.version`                                 | `/version.gitVersion` as the server says it, with its leading `v` and build (`v1.31.4-eks-aeac579`), the way `kubectl version` prints it                                                                                                                                                  |
| `kubernetes.server.platform`                                | `/version.platform`: the operating system and architecture the API server is built for (`linux/arm64`), not where the cluster runs                                                                                                                                                      |
| `kubernetes.cluster.uid`                                    | The UID of the `kube-system` Namespace, which the start of the connection already read (no request of its own); absent for a user who may not read it                                                                                                                                   |
| `kubernetes.distribution`, `kubernetes.distribution_source` | `eks`, `gke`, `aks`, `openshift`, `k3s`, `rke2`, `k0s`, `kind`, `minikube`, `microk8s` or `talos`, as the cluster says it: its version string, an API group only that distribution serves, a cloud's own API server address, or what the first Nodes say. Source: `server_version`, `api_group`, `server_endpoint` or `node`. Absent when it says nothing |
| `kubernetes.user.name`, `kubernetes.user.groups`            | Who the cluster says the user is (SelfSubjectReview, `authentication.k8s.io/v1`); the groups are a list of at most 64. Absent on a server without the API and for a user who may not make the review                                                                                     |
| `kubernetes.user.cluster_admin`                             | `true` or `false` (a string, as every fact a decision may read): one SelfSubjectAccessReview for verb `*`, resource `*` and group `*`                                                                                                                                                   |
| `kubernetes.capabilities`                                   | The notable API groups installed, by short name, sorted and separated by a comma (`argo,cert-manager,istio,metrics`), from the discovery the catalog already read. The table of groups is `capabilityGroups`                                                               |
| `kubernetes.unavailable_api_groups`                         | The API group versions discovery could not read, while the catalog lacks them: an object with `count` and `groups`, the first 32 as `{groupVersion, reason}` (reasons `stale`, `unavailable`, `timeout`, `too_large`, `invalid`, `absent`, `failed`). Absent while every group answers. Interim: see the discovery paragraphs near the top of this file |

Where the cluster runs reuses the labels' keys, from connection configuration, the resolved endpoint, the version response and, for what the configuration does not say, the first Nodes:

| Keys                                                | Meaning                                                                                                                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kubernetes.platform`, `kubernetes.platform_source` | What the cluster runs on, in the label's words (`eks`, `gke`, `aks`, `kind`, `k3d`, `minikube`, `docker-desktop`), and its source: `connection_config`, `server_endpoint` or `server_version` |
| `cloud.provider`                                    | `aws`, `gcp` or `azure`: from the platform, else from the provider ID of the Nodes                                                                                                            |
| `cloud.region`                                      | From an EKS cluster ARN or address, a GKE context name, or the Nodes' topology label; a region the Nodes disagree on is not stated                                                            |
| `cloud.availability_zone`                           | From a GKE zone, or the zones of the Nodes read: one, or all of them, sorted and separated by a comma                                                                                         |
| `cloud.account.id`                                  | The account of a valid configured EKS cluster ARN (never an authentication role's), the GCP project of a GKE context name, the Azure subscription of the kubeconfig                           |
| `k8s.cluster.name`                                  | The cloud's name for the cluster, from an EKS cluster ARN or a GKE context name                                                                                                               |
| `azure.resource_group`                              | The resource group of the kubeconfig                                                                                                                                                          |

What the configuration states is weighed against what the cluster says and is never replaced by it; the Nodes only fill what the configuration leaves out. Unknown optional facts are omitted, and a fact that no longer holds is explicitly removed on refresh. These are display and correlation facts, not verified hosting or feature-gating authority. Recognition uses bounded patterns rather than arbitrary display-name substrings. A Docker runtime is not evidence of Docker Desktop, kind, or a cloud provider.

Environment badges and location chips appear in Cluster Info and the compact overview. Provenance is available on hover or keyboard focus; stale hints use amber history indicators. Account/project/subscription identifiers appear only in settings and support copying. The server platform field is labeled **Server OS / architecture** to distinguish it from hosting.

Badges and observation indicators use keyboard-focusable buttons with concise names. Tooltips provide accessible descriptions without repeating the full provenance in the control name.

The metadata callback makes at most four requests, all at once and each bounded by 5 s: `GET /version`, one SelfSubjectReview, one SelfSubjectAccessReview and `GET /api/v1/nodes?limit=20` (one page of at most 20 Nodes, read whole because the provider ID that names the cloud is in their spec; no count, and the continuation is never followed). The cluster UID and the capabilities come from the catalog the start of the connection already read: no request. There is no watch and no informer. A user who may not list Nodes, make a review or read `kube-system` simply lacks those facts and still connects. Overview and Cluster Info read the shared runtime metadata store rather than enriched `Connection.Data`. Stop retains stale display values; reconnect observes a new client generation. Metadata never grants resource support or authorization.

Endpoint metadata uses client-go's effective URL normalization, including scheme-less hosts and configuration-based TLS defaults, before removing credentials, query strings, and fragments.

Cluster Info presents a compact server identity panel; overview keeps an inline fact strip. Values remain primary. Clock indicators expose observation times on hover or keyboard focus, amber history indicators identify stale values, and unavailable facts show a dash with their reason in a tooltip. Initial reads use skeletons rather than status prose. Connected Cluster Info offers an explicit refresh action.

The overview's node count uses the full acquired node collection, and health uses the acquired node, pod, and event collections with the selected namespace scope applied to pods and events. API-group counts and resource health remain resource/catalog information, not metadata.

Folder rules use `metadata:<namespaced-key>` for observed facts. Existing endpoint/version/platform rules migrate in memory and persist through normal folder edits. Retired inventory/last-checked rules remain visible for review and do not match, including negative operators. Configuration-backed `data:*` rules retain their existing meaning.

Metadata folder rules read only own string-valued keys. Inherited properties and invalid values remain unknown, including for negative operators.

## Local audit evidence fixture

`hack/history-audit.mjs` creates a separate, randomly named local kind sandbox.
It does not connect Omniview history, provide historical reads, or resolve the
blocked production query/evaluator gates.

Requirements: Node.js 26.13.0, `kubectl` compatible with Kubernetes 1.32, kind
**v0.27.0**, and a running local Docker engine using a Unix-socket Docker context.
Unset `DOCKER_HOST` and `DOCKER_CONTEXT`; remote Docker endpoints are refused.
Docker must permit bind mounts from the chosen directory. The node image is
`kindest/node:v1.32.2@sha256:f226345927d7e348497136874b6d207e0b32cc52154ad8323129352923a3142f`,
published for amd64 and arm64 in the
[kind v0.27.0 release](https://github.com/kubernetes-sigs/kind/releases/tag/v0.27.0).
Initial setup may download this image and kind's standard system images.
No fixture workload or external application image is needed.

Run from this repository. Choose an absolute, canonical path whose final directory
does **not** exist; do not use a symlinked parent (`/tmp` is symlinked on macOS).
For example, use a new directory below your real home directory:

```bash
SANDBOX="$HOME/omniview-history-audit-smoke"
node hack/history-audit.mjs create "$SANDBOX"
node hack/history-audit.mjs exercise "$SANDBOX"
node hack/history-audit.mjs inspect "$SANDBOX"
node hack/history-audit.mjs delete "$SANDBOX"
node --test hack/history-audit.test.mjs
```

Creation prints the generated name, private kubeconfig path, and explicit context.
Every cluster operation uses that kubeconfig/context, never the user's kubeconfig
or current cluster. Existing directories/clusters are never adopted. Ownership
checks require the exact kind label, sandbox host mount, and recorded container ID.
The private directory contains credentials: do not upload or commit it.

Exercise runs once per fresh sandbox. It performs ConfigMap create, patch, server
dry-run, RBAC-denied create, delete, and recreate, and asserts distinct incarnation
UIDs. It also creates a core Event, a namespaced custom resource with an explicit
CRD, and a status-subresource patch. Synthetic Secret and TokenReview probes check
the metadata-only boundary. CRD creation itself is metadata-only.

The mounted `audit/audit.jsonl` contains actual API-server audit events. The policy
captures RequestResponse only for fixture-namespace ConfigMap, Event, and Sample
writes. Secret, authentication, authorization, other namespaces, and other resources
remain metadata-only. `RequestReceived` is omitted. Inspect rejects malformed JSONL,
unexpected RequestReceived events, and bodies outside the allowlist; its evidence
lists audit IDs, stages, HTTP outcomes, request URIs (including dry-run), and UIDs.
Compare completed ConfigMap create UIDs with `exercise.json`; look for a 403 denied
request, a `dryRun=All` URI, and the Sample status patch. Synthetic unit-test audit
records are not real-cluster evidence.

Subprocess deadlines, output caps, and a 24 MiB inspection limit bound local work.
The audit log rotates at 20 MiB with one backup; inspect reads only the active file,
so run it promptly after exercise. This fixture does not prove durable retention,
watch ingestion, historical authorization, numeric query safety, or host history.
An interrupted create retains its sandbox and any partial cluster for explicit
cleanup. Run `delete` with the same directory; it refuses unknown/replaced containers
and retains evidence. A failure before a container exists leaves only local files.
After deletion, archive desired evidence, then remove the private directory yourself.

## Highlights

- **70+ resource types** across every major Kubernetes API group, with automatic discovery of Custom Resource Definitions
- **Real-time sync** via Kubernetes informers — resources update live as your cluster changes
- **Integrated terminal** — exec into any pod container, with intelligent shell detection for distroless images
- **Log streaming** — tail container logs with follow mode, timestamps, and multi-container support
- **Port forwarding** — forward pod ports to your local machine in one click
- **Helm management** — browse charts, install releases, manage repositories, and upgrade deployments
- **Cluster dashboard** — health overview, live CPU/memory metrics, workload summaries, and event feeds
- **YAML editor** — Monaco-powered editor with schema validation for creating and editing resources
- **CIS benchmarks** — built-in security compliance scoring for your clusters

## Capabilities

| Capability     | Description                                                               |
| -------------- | ------------------------------------------------------------------------- |
| **Resource**   | Browse, create, edit, and delete any Kubernetes resource                  |
| **Exec**       | Open an interactive shell in pod or node containers                       |
| **Logs**       | Stream and inspect container logs with filtering                          |
| **Networking** | Port-forward from pods to localhost                                       |
| **Metrics**    | CPU, memory, network, and disk metrics from metrics-server and Prometheus |
| **UI**         | Custom tables, sidebars, dashboards, and dialogs                          |

## Supported Resources

<details>
<summary><strong>Core API</strong> <code>v1</code></summary>

Pod, Service, Namespace, Node, ConfigMap, Secret, PersistentVolume, PersistentVolumeClaim, ServiceAccount, Endpoints, Event, LimitRange, ResourceQuota, ReplicationController, PodTemplate, ComponentStatus

</details>

<details>
<summary><strong>Workloads</strong> <code>apps/v1</code> <code>batch/v1</code></summary>

Deployment, StatefulSet, DaemonSet, ReplicaSet, ControllerRevision, Job, CronJob

</details>

<details>
<summary><strong>Networking</strong> <code>networking.k8s.io/v1</code></summary>

Ingress, IngressClass, NetworkPolicy

</details>

<details>
<summary><strong>RBAC</strong> <code>rbac.authorization.k8s.io/v1</code></summary>

Role, ClusterRole, RoleBinding, ClusterRoleBinding

</details>

<details>
<summary><strong>Storage</strong> <code>storage.k8s.io/v1</code></summary>

StorageClass, VolumeAttachment, CSIDriver, CSINode, CSIStorageCapacity

</details>

<details>
<summary><strong>Policy &amp; Scheduling</strong></summary>

PodDisruptionBudget, PriorityClass, HorizontalPodAutoscaler (v1, v2, v2beta2)

</details>

<details>
<summary><strong>Admission, Auth &amp; Discovery</strong></summary>

MutatingWebhookConfiguration, ValidatingWebhookConfiguration, ValidatingAdmissionPolicy, TokenRequest, TokenReview, SubjectAccessReview, EndpointSlice, Lease, FlowSchema, PriorityLevelConfiguration

</details>

<details>
<summary><strong>Extensions</strong></summary>

CustomResourceDefinition, APIService, RuntimeClass, CertificateSigningRequest

</details>

<details>
<summary><strong>Helm</strong> <code>helm/v1</code></summary>

Chart, Release, Repository

</details>

## Feature Overview

### Resource Management

Every resource type gets a dedicated, sortable table with:

- **Global search** across all visible columns
- **Namespace filtering** shared across resource views per connection
- **Column visibility** controls with persistent preferences
- **Resizable columns** with saved widths
- **Dynamic label/annotation columns** — promote any label or annotation to a first-class column
- **Inline create** — open a YAML editor pre-populated with a template for the resource kind
- **Row actions** — click any row to open a detail sidebar with tabs for overview, YAML, events, and more

### Resource Navigation

Both sidebar layouts use the host's shared `TreeList`, with one virtualized scroll viewport, keyboard navigation, and persistent expansion. Arrow keys move focus and expand or collapse groups; Enter or Space activates the focused destination or group. Plugin-contributed parent pages remain navigable.

Expansion stays connection-specific. Sidebar order and edit mode remain global preferences. Unlock the sidebar to reorder sibling items with explicit drag handles, using pointer input or Space, arrow keys, and Space to drop. Items cannot move between sections or parents. Reset restores the default order without clearing expansion.

New API groups and resource kinds appear as the catalog changes. Watch-state badges update independently of the navigation structure; errors take precedence over syncing indicators. Empty categories and unavailable primary resources do not become invalid navigation destinations. Global command search continues to reuse the same destinations.

For the supported frontend cohort, see [Prerequisites](#prerequisites). The host owns the shared component singleton; plugin dependencies do not replace it.

### Scoped Command Search

The runtime provides transactional settings, connection/server metadata, collection-wide resource views, connection-route protection, live-Pod debug recovery, asynchronous resource actions, opening a connection in a new tab or window, and the shared search and resource-icon contracts. Exact standalone dependency pins live in `ui/package.json` and `ui/pnpm-lock.yaml`; the plugin's minor version is independent of the host version.

Cmd/Ctrl-K opens Omniview's single global search surface, including on Kubernetes pages. Type a connection name and press Tab to scope it, then scope a resource type and resource. Enter opens the selected destination or existing action. The sidebar's **Find in this connection** control opens that same surface with a visible connection chip.

Kubernetes routes automatically scope global search to the active connection only, including on Pod and other resource lists. Deeper scopes require explicit Tab selection or an explicit `openGlobalSearch` scope.

Empty-input Backspace selects the final chip; another Backspace removes it. Removing a parent also removes dependent scopes and restores the parent search. Resource results show namespaces and retain UID identity so replaced objects cannot inherit stale actions.

Search reuses the sidebar's destinations and eight connection-scoped recent resource types. **Open list matching …** transfers text into the resource table without changing its namespace, node/controller, or other structured filters. Search scans at most the first 200 objects and reports incomplete results; use the list for broader filtering.

Disconnected connections require explicit connection. Authentication, permission, loading, and source failures remain visible. Logs, container choices, and destructive-action confirmations use the same action inventory as resource menus and drawers, even when no table is mounted.

Resource scopes acquire native live-update subscriptions even when no table is open. Failed acquisition keeps current results visible and offers **Retry live updates**; closing or removing scopes releases their subscriptions. Event bursts preserve rows and selection, including updates received during an in-flight read.

Search and resource views share the runtime's `resourceQueryKeys` snapshots. Query refinements reuse resource data for 15 seconds and readiness for 2 seconds. Action execution still reads and validates the current object instead of trusting the discovery snapshot. A deleted or replaced object is an object failure, not a reconnect suggestion.

### Detail Sidebars

Click any resource row to open a rich sidebar panel with contextual information:

| Resource                                 | Sidebar Highlights                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Pod**                                  | Container statuses, ports, volumes, environment, probes, resource requests/limits, live metrics graphs |
| **Deployment / StatefulSet / DaemonSet** | Replica status, rollout progress, selector details                                                     |
| **Service**                              | Port mappings, endpoint resolution                                                                     |
| **Ingress**                              | Rule table with host, path, and backend mapping                                                        |
| **Job / CronJob**                        | Completion status, schedule, parallelism                                                               |
| **Node**                                 | System info, capacity, images, topology, conditions, live metrics                                      |
| **Namespace**                            | Resource quotas, pod counts, events                                                                    |
| **ConfigMap / Secret**                   | Key-value viewer                                                                                       |
| **PV / PVC**                             | Binding status, storage details, access modes                                                          |

All sidebars include a **YAML editor** tab with diff view and schema-validated editing.

Resource forms and YAML share a host-owned canonical document. The original eight
native forms use the same editor resolver as contributed forms through
`kubernetes/resource/editor/v1`; contributions do not receive a raw source setter.
Scoped patches are atomic and session/revision-bound. Untouched YAML nodes,
comments, unknown fields, and exact wide integers remain intact. Map omission is
not deletion: forms remove fields explicitly.

Canonical validation errors block submission, not format switching. Uncommitted
input stays in the form until committed or cleared; switching never discards it.

The host owns create identity, locks edit identity and optimistic revision, and
hides Namespace for cluster-scoped APIs. Editor and mode preferences store only
IDs, never manifests or credentials. Sensitive projections cannot be written
back. Raw source and sensitive action results require separate explicit
disclosure and remask on editor, session, mode, or pending-operation changes.
Unknown-resource fallback starts with a protected preview.

Ordinary registered resources show the editable canonical YAML, including unknown
fields and comments. Sensitive registered resources show a useful, read-only full
projection with protected values replaced, never a mutation document. Such
projections omit comments; unknown, unloaded, or crashed editors retain the
protected fallback. Protected paths survive provider replacement within a session.

Both standalone builds and the host's shared Monaco 0.52.2 cohort declare the
word-highlighter promise-ownership backport from [upstream VS Code](https://github.com/microsoft/vscode/blob/e57fbd7a49486f12be089ec5800293f3453eefbd/src/vs/editor/contrib/wordHighlighter/browser/wordHighlighter.ts#L294-L315).
Closing YAML immediately after cursor or Find activity disposes the editor
normally; pending highlight cancellation belongs to its callers, and unexpected
errors still use Monaco's error handler. No feature is disabled or global error
filter installed.

Both Create and Submit prepare the canonical snapshot before mutation, regardless
of Form/YAML mode. This includes pure validation and optional read-only
`validateSubmission` prerequisite checks. A changed session, revision, provider,
or cancelled check cannot commit an earlier snapshot. Domain admission services
cannot execute mutation protocols. Provider unload/crash retains the draft;
pending local input and unavailable required admission must be resolved before
submission. Controller/system inspection never unlocks generic YAML Save.

Submission temporarily locks write callbacks without invalidating completed
read-only reference evidence. A changed query, source revision, session, or
reference service still cancels stale lookups.

Inspectors keep resource values readable without enabling edits. Unavailable
write prerequisites do not block switching an inspector to read-only YAML.

Generator Secret selector names and keys accept public reference metadata as
text. Existing protected references remain write-only; credential subtrees and
unknown sensitive siblings stay opaque and are preserved by leaf updates.

Public webhook, module, monitoring, and event-sink references display only safe,
credential-free values. Unsafe or opaque references remain write-only and are
preserved until explicit leaf replacement.

Image catalogs accept exact canonical major-version integers across Form/YAML
switches while rejecting duplicates, fractions, and unsupported integer ranges.
Read-only Calico numeric projections and Kyverno retry counters also preserve
canonical integers without coercing them through JavaScript `Number`.

**Requests & inspection** in the cluster sidebar opens request-only APIs and
read-only inspectors without pretending they support named-resource creation.
It supports exact discovered resource loading and validated local captures.
Nonpersistent reviews, service-account token requests, discovery, and metric
queries use host-whitelisted transports. Run-now fetches a saved CronJob afresh,
checks Job-create authorization, and opens a separate ordinary Job-create review
without an owner reference.

### Integrated Terminal

Exec into any running container directly from the resource table. The plugin handles:

- Multi-container pods with container selection
- Intelligent shell detection (`bash` > `sh` > `ash`)
- Explicit distroless recovery with targeted ephemeral containers
- Node-level shell access via ephemeral debug pods
- Terminal resize support
- SPDY and WebSocket protocol fallback

Built-in sessions run on the SDK's pty, which the plugin hands to the stream and never closes. Since plugin-sdk v0.22.1 the SDK writes an end mark after a command's last output and
waits for its reader to take it, for at most 500 ms, before it closes the pty and sends the Close signal, so a command that prints and exits at once keeps its tail (measured on kind through
the plugin binary: 0 of 800 sessions lost bytes on v0.22.1, 27 of 800 on v0.22.0, which lost up to 1,024 bytes of the end); output that the reader has not taken within the bound is still lost,
and the Close signal follows it. The plugin also keeps the output of a session that ended before anyone attached for the first attach (at most 32 sessions, one minute), but the current host's own
attach after the Close signal still answers NotFound before it asks the plugin, so that output does not reach the UI until the host changes.
Details: `docs/status/SDK4-k8s.md`.

On macOS, supported Pod **Exec** menus in both the row and drawer show an explicit
**container — Open in Native Terminal** choice beside each ordinary container's
built-in action. Native choices stay disabled while launching. A successful
launch closes the drawer; a native error leaves it open and never creates a
built-in terminal. Init containers, ephemeral attach, and Node debug shells keep
their existing built-in behavior.

The SDK v0.12.0 native-command capability plans a **fresh external shell** only
for ordinary Pod exec. The host preserves the selected connection, canonical
Pod reference, explicit container, and literal remote command arguments. The
plugin verifies the current Pod UID and ordinary-container membership with a
Kubernetes Get before returning structured `kubectl` arguments. Deleted,
replaced, terminating, or mismatched Pods fail instead of redirecting the shell.
Attach, ephemeral-container sessions, init containers, and Node debug shells do
not support this capability. No PTY state, shell history, or remote working
directory transfers; there is no built-in-session fallback.

Native plans reference the existing local kubeconfig with explicit context and
namespace flags, always enable stdin, and enable TTY only when requested.
`kubectl` must be available locally. Native exec supports reusable static token,
certificate, and basic authentication from the existing local kubeconfig only.
Credentials stay in that file; the plugin never exports tokens, keys, passwords,
or a generated kubeconfig. Connections without a reusable local file, all exec
credential helpers (including EKS), legacy `auth-provider` entries, opaque proxy
callbacks, and custom in-memory transports return typed `UNSUPPORTED` errors.
Exec-auth is rejected before client acquisition because client-go helper
execution cannot be bounded by the planning request context. The authoritative
Pod check requires Get permission in addition to the eventual exec permission.
Plans must be requested immediately before launch:
Kubernetes resources and local files can still change between planning and
`kubectl` execution.

### Live Pod Debug

Use **Debug** beside Exec and Logs in a Pod header. One running application
container opens a toolbox shell immediately; multiple containers show a
names-only target picker. No shell is required in the application image.
The command palette exposes the same **Debug: container** actions after scoping
to a Pod, including when its details drawer is closed.
Named targets remain pinned when other containers start or stop; a vanished
target never redirects the action to another container.

**Debug options** is secondary: choose a template or image, then expand
**Customize** only when needed. Its controls use `@omniviewdev/base-ui`.
Genuine missing-shell Exec errors offer **Debug this container**; other Exec
errors do not inject a debugger automatically. Node shell remains a separate
Node action.

The toolbox shares Pod networking and requests the selected container's process
namespace. Runtime support controls process visibility. Its root filesystem,
environment, user and trust store remain separate. `/proc/PID/root` inspection
also depends on permissions; the plugin does not automatically chroot, mount
credentials or elevate privileges.

The restricted default runs as UID 1000, drops all capabilities and disables
privilege escalation. Network-admin and privileged profiles require explicit
confirmation on every launch and remain subject to admission policy.
Required feature permissions are `get` on `pods`, `update` on
`pods/ephemeralcontainers`, and `get` plus `create` on `pods/attach` for the two
streaming transports.

Debug sessions retain their original Pod UID and exact container name.
Image failures show the actual waiting reason; inspect status before opening
a terminal. Reconnect attaches an existing running debugger rather than adding
another container. Completed entries cannot restart or reconnect. Closing a
terminal does not remove an ephemeral container, and Kubernetes does not allow
editing or deleting individual ephemeral entries. Correcting an image requires
an explicit new launch. An unconfirmed creation blocks duplicate submissions
until status can establish its outcome.

### Log Viewer

Stream container logs with full control:

- **Follow mode** for real-time tailing
- **Previous container** logs for crash debugging
- **Tail lines** and time-based filtering
- **Multi-container** log merging with timestamps
- Support for init, sidecar, and ephemeral containers

### Port Forwarding

Forward pod ports to your local machine:

- Configurable local and remote port mapping
- Active connection management
- Automatic cleanup on disconnect

### Helm Integration

Full Helm workflow without leaving Omniview:

- **Charts** — browse available charts from configured repositories
- **Releases** — view installed releases with status, chart version, and revision history
- **Repositories** — add, remove, and refresh chart repositories (`refresh-repository`)
- **Install** — install new releases with a YAML values editor and dry-run preview
- **Upgrade** — upgrade existing releases to new chart versions
- **Uninstall** — the destructive `uninstall` action requires native host consent and the
  reviewed release's `expectedSourceRevision`. A missing or stale revision blocks it;
  Helm releases do not offer generic Delete.

### Cluster Dashboard

A dedicated dashboard view per cluster with:

- **Health banner** — at-a-glance cluster status
- **Resource gauges** — visual CPU, memory, and pod utilization
- **Workload summary** — running, pending, and failed pod counts
- **Live metrics** — CPU, memory, network, and disk usage over time (requires metrics-server or Prometheus)
- **Event feed** — real-time cluster events
- **CIS benchmarks** — security compliance scoring against CIS Kubernetes benchmarks

### Metrics

The plugin supports two metrics backends:

| Source             | Data                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **metrics-server** | Pod and node CPU/memory usage                                                                                                                                        |
| **Prometheus**     | Time-series metrics: CPU throttle rate, memory working set, network I/O, disk throughput, IOPS, filesystem usage, OOM kills, restart counts, probe latency, and more |

Native Pod CPU and memory cells use one host-owned current observation for mounted virtual rows, including overscan. Targets retain host-issued references, routes, and row membership; table rows remain unchanged. Hiding metric columns or the document pauses collection without remounting table content. Overlapping Pod detail observations share host collection. Missing samples display as missing, never zero, and cells do not invent capacity limits. Native metrics-server samples are current values, not fabricated time-series history. Genuine Prometheus and Node consumers retain their existing paths. See [native metrics](docs/native-metrics.md) for source provenance and backend limits.

## Installation

Install directly from the Omniview plugin marketplace:

```
Omniview > Settings > Plugins > Browse > Kubernetes
```

Or install via the Omniview CLI:

```sh
omniview plugin install kubernetes
```

## Configuration

### Cluster Connections

The plugin automatically discovers clusters from your `~/.kube/config` file. You can also:

- Add clusters manually with custom kubeconfig paths
- Configure per-cluster display preferences (name, color, avatar)
- Set namespace restrictions per connection
- Set the node shell image and namespace in the plugin settings, for every connection

Connection discovery asks the API server for aggregated discovery, which returns
every group, version and resource from `/api` and `/apis` in two requests. Servers
that do not serve it are read as before, with up to four concurrent requests per
group/version. Both paths retain client-go throttling and server retry handling and
share the same byte and served-version budgets. Inside the acquisition timeout, a
discovery or cluster-identity request that fails with a closed or reset connection,
a handshake or network timeout, or HTTP 429/5xx is repeated up to twice after a
short jittered backoff; authentication and authorization failures and cancellation
are never retried. A cluster identity that cannot be read is reported as
unavailable and retryable, never as a changed identity: only a different UID that
was read requires a reconnect. Optional OpenAPI work starts only
for demanded group/versions. One provider-wide gate bounds concurrent reads and
decodes to four documents, each at most 16 MiB; retained bytes remain capped at
32 MiB. Transient memory also includes the transport's separate response buffers.
EKS token refresh remains serialized, but cached-token HTTP requests do not hold
the token mutex while waiting on the server.

**Connection acquisition timeout (seconds)** configures the shared SDK policy
`connection_acquisition_timeout_seconds`: 1-300 whole seconds, default 10.
Changes apply to the next connection acquisition, explicit catalog refresh or
demanded schema acquisition without a restart; they do not extend an operation
already running, retained client lifetimes, or watches. Earlier caller deadlines
still cancel that caller's demand. Kubernetes discovery and schema logic remain
in this plugin; the SDK helper is provider-neutral and
requires explicit registration and adoption by other providers.

### Debug templates and defaults

Open **Templates & defaults** from the Pod's secondary Debug options. Shell
(`busybox:1.37.0`) and Network toolbox (`nicolaka/netshoot:v0.14`) are immutable
starters: duplicate them to customize. Custom templates support a unique name,
image, JSON argv array, access profile, image pull policy and explicitly entered
non-secret environment values. Customize starts collapsed. Do not store secrets:
template values are ordinary plugin preferences, not a secret store.
Per-launch drafts reset when the Pod, target or resolved default changes.
Existing-volume mounts require canonical absolute paths; validation errors stay
beside the mount field before any creation request.

Templates and the all-cluster default persist in the plugin Data Store under
`debug_templates`. A cluster stores only its chosen template ID in its existing
connection-ID-keyed preferences (`cluster_overrides.debugDefaultTemplateId`).
The cluster choice wins over the all-cluster choice, then built-in Shell.
**Inherit all-cluster default** follows later parent changes rather than copying
the current image. Missing or invalid selections show an error and resolve to
restricted Shell.

**Save template** does not select a default or launch a container. **Save default**
persists the scope's selection separately. Cancel discards template drafts;
persistence errors remain visible without reporting success. Changes affect
future launches only. Pod identity, target container and volume bindings are
never template fields. An elevated saved template or default never authorizes
an elevated launch: each invocation still requires fresh confirmation and remains
subject to Kubernetes authorization and admission policy.

### Prometheus Integration

For finite host-owned Pod metrics, configure a Grafana provider connection in global **Settings → Metrics** and discover its Prometheus datasource. Kubernetes supplies the owner catalog: 24 Pod definitions, including the canonical CPU/memory IDs and 22 `kubernetes.pod.*` recipes, plus two native-only Node definitions. Grafana executes mappings but does not own Kubernetes definitions. Global settings can override shared mappings. Then open the owning Kubernetes connection's **Cluster Settings → Metrics**, bind the provider connection and datasource, set **Cluster label value** to the actual exporter label, and save the connection metrics binding. Choose **Supplement native metrics** or **Replace mapped metrics** explicitly. A provider health test alone does not prove datasource query access.

The logical native source uses the owning plugin and connection with `native: true` and empty datasource kind/UID. Kubernetes keeps metrics-server internal and supplies current Pod/Node CPU/memory only, never range history. Mapped Prometheus observations can supply genuine retained Pod series, while missing counters and unsupported native history remain unavailable. Owner-declared resource projections use only observed `/metadata/name` and `/metadata/namespace` scalars; no per-object GET repairs missing context. Existing cluster/namespace Prometheus consumers still use their genuine legacy endpoint/query configuration; the owner-connection binding does not migrate those consumers. See [Kubernetes-owned metrics](docs/native-metrics.md) for IDs, units, scope, and provenance.

For a manual real Kind/Prometheus/Grafana fixture, see [the metrics lab](hack/metrics-lab/README.md). It uses private kubeconfig credentials, loopback-only forwards, and two actual application Pods.

## Development

### Manual real-cluster metrics development

Use [hack/metrics-lab](hack/metrics-lab/README.md) to install the pinned monitoring stack and two bounded CPU/HTTP/I/O workloads into an existing disposable local Kind cluster. Follow its setup, direct telemetry verification, and IDE connection steps. The fixture never writes ambient kubeconfig or creates/deletes a cluster; it rejects unowned release/object collisions. Do not reset another lab or replace existing port-forwards. This manual fixture adds no CI workflow and does not install metrics-server.

Resource-toolbar Create, search, filter and settings controls should consistently request `size="sm"` and rely on the shared density scale rather than fixed pixel heights. The host supplies shared `@omniviewdev/base-ui`, so shared styling fixes reach the plugin through the host's library release.

Resource tables set horizontal cell padding on the table root so header checkboxes, body checkboxes, and loading skeletons share the same inset. Keep the 30px row height and zero vertical cell padding scoped to the body; the header retains the shared library's height and interactions. The shared `@omniviewdev/base-ui` DataTable owns sticky selection and action column behavior.

### Invocation SDK contract

Declare resource actions with `pkg/action.Descriptor` from the SDK, including an explicit
scope and effect. For a native kind, add the descriptor to its resourcer's `GetActions` and
implement its handler there. Catalog assembly publishes the declaration for the served
type and scope. Keep action requests, resource references, and tagged values in `pkg/resource/v2`.
Keep destructive confirmation on the descriptor; the native host requests approval.
Do not add page-local copies of action lists or a second action approval dialog.

An action that is one patch of its object (scale, pause, cordon, restart) can declare
`Preview: sdkaction.PreviewDryRun`. Build its patch once, in `resourcers/native_patch.go`; the write
sends it, and the resourcer's `PreviewAction` sends the same bytes through `previewPatch`, which asks the
API server for a dry run and describes the difference. Declare a preview only when the backend honours a
dry run: an action that is not one patch (a stream, a create, a delete, a Helm release) cannot be
answered this way, and a backend that ignores a dry run would perform the change. The plugin declares none
for a connection whose server is not known to honour one (`withoutPreviews`, `native_release.go`). A patch
whose value is the time of the run takes a marker for the preview (`restartedAtMarker`), so that previews
do not differ by the time they were made. The declarations are listed in
`TestActionPreviewDeclarationsAcrossThePlugin`, so a new one is a change to that list.

For a worked cordon example and migration steps, see the host's
[action author docs](https://github.com/omniviewdev/omniview/tree/main/docs/actions).
Keep typed Logs, Shell, and port-forward controls separate from resource actions.
A dedicated view that needs a finite protocol read uses `callAction` from
`@omniviewdev/runtime/ui/v2`, with the caller's abort signal. Quiet reads do not create Activity.

Restart streams emit `ready` only after the native patch succeeds and the rollout watch is established. Native failures return through the SDK classifier; unsupported stream actions return typed `UNSUPPORTED` errors. An open failure does not roll back a Kubernetes mutation already committed before watch establishment.

Restart activity progress counts nonterminating Ready pods carrying the requested restart annotation and owned by the patched workload (through owned ReplicaSets for Deployments). Old Ready pods never advance the percentage. Progress waits for the patched generation to be observed; replacement UIDs or superseding generations fail observation instead of reporting another rollout's success. This requires pod list access and, for Deployments, ReplicaSet list access. Updated, total Ready, and old workload counts remain separate diagnostic metrics; zero desired pods remains indeterminate.

Readiness refreshes on workload watch events and once per second, including when pod changes leave aggregate workload status unchanged. Pod and ReplicaSet lists use the workload namespace and selector; UID ownership and the restart annotation further constrain counted pods. The periodic workload read also detects replacement or supersession without waiting for another watch event.

Streams emit progress only when its counters change. Completion and failure checks remain active on every observation, including unchanged refreshes.

The five-minute observation deadline also bounds readiness GET/LIST calls. Deadline expiry retains the rollout `TIMEOUT` error; caller cancellation remains caller cancellation.

These action semantics require a compatible host/runtime cohort. Source integration does not publish a plugin release.

Resource watch streams acknowledge actual SDK listener registration before the host admits connections. Build the plugin and host with compatible declared SDK dependencies; the host rejects streams without that acknowledgement.

### Settings and shared dependency migration

Rebuild both the backend and UI when upgrading to this release. Older plugin
archives are not compatible with the host's current shared dependency contract:
the host shares React 19 and `@omniviewdev/base-ui`, not MUI, Emotion, or the
legacy `@omniviewdev/ui` package.

Settings validation uses the SDK's single structured
`Validator func(interface{}) settings.ValidationResult` callback. The shared
connection-acquisition timeout setting supplies its bounded integer validator;
host-managed settings use the same validation and draft-validation RPC.
Do not add an error-returning validator or a separate `ValidateValue` callback.

The host owns persisted SDK settings and hydrates them when the plugin starts.
Changing the `kubeconfigs` path list requires restarting the Kubernetes plugin:
connection discovery installs file watchers for the startup paths. Edits to the
contents of those watched files still refresh connections without a restart.
The host reports pending restart state through the SDK's generic metadata.
Client log level applies after hydration and on later committed changes without
a restart. Sidebar layout also remains live through the qualified
`kubernetes.layout` value in `PluginContext`. Global Prometheus defaults are read
for each request; explicit per-cluster Prometheus query parameters take precedence.
Cluster preferences and sidebar ordering remain plugin-data preferences, not SDK
settings. Rebuild and reload both plugin artifacts after upgrading the coordinated
SDK/runtime release; restarting an old executable alone does not migrate it.

The plugin manifest schema has no minimum-host-version field. Marketplace
publication uses the release workflow's supported `min-ide-version` input,
set to `0.36.0` for Kubernetes 0.21.0. This is an explicit compatibility floor,
not a test-cohort selector: archive smoke tests host `main` and records its
resolved commit. Keep the host, backend SDK, runtime, and Vite plugin coordinated
rather than adding unsupported manifest fields. Publish and verify the compatible
host desktop and npm packages before distributing the plugin.

### Prerequisites

- Go 1.27+
- Node.js 26.13.0
- pnpm 12.14.0 (pinned by `ui/package.json`)

CI and release workflows pin `pnpm/setup` v3.1.2 at
`fa36a5ef7dcdefc3a7cb25655c122e00cf6e636e`. Its maintained native downloader
verifies npm's signature and package checksum instead of depending on GitHub
release-archive availability. pnpm remains 12.14.0, dependency installation
still uses the frozen lockfile, and explicit Node setup remains authoritative.

Registry installs retain pnpm's 24-hour release-age protection. Only coordinated
`@omniviewdev/*` packages are exempted; linked source worktrees resolve locally.
The declared frontend cohort uses `@omniviewdev/base-ui` 0.17.0,
`@omniviewdev/editors` 6.2.2, and runtime/Vite plugin `~0.33.0`.
The coordinated host v0.33.0 and npm cohort are published. Coverage-aware panels
use that runtime's `useMetricObservation().isPartial` and `.stepMs` APIs with
the matching host backend. Registry-only CI consumes the published packages
through the checked-in frozen lockfile, without a source-workspace fallback.
The published runtime and Vite plugin must match; host application builds use the host lockfile.
The backend replaces grpc-go with `github.com/omniviewdev/grpc-go` at
`v1.85.1-0.20261221020036-f971715c210a` for source-session receive controls
and recovery after a server write failure. With local diagnostics enabled,
the SDK can save a bounded writer-failure report in the plugin crash directory.
Set `OMNIVIEW_FLIGHT_RECORDER=off` to disable that capture.
The shared partial-status row has a tracked transient layout limitation:
[`omniviewdev/ui#117`](https://github.com/omniviewdev/ui/issues/117).
No Kubernetes-specific CSS or copied panel composition hides that gap.
Debug preferences discard unsaved drafts when reopened or switched to another
connection, but preserve active drafts when saved defaults refresh.

### Building

This checkout uses [Plugin SDK v0.40.0](https://github.com/omniviewdev/plugin-sdk/releases/tag/v0.40.0).
Use a matching Omniview host that supports resource wire `4` and shares
`@omniviewdev/runtime/ui/v2` for the UI bundle. Prepared dispatch requires negotiated
`FeaturePreparedActions`; same-wire peers without it select ordinary discovery and dispatch
before starting the action. The SDK release does not imply a compatible desktop release.

```sh
# Build the backend and UI (Make forces GOWORK=off)
make build

# Build the UI
cd ui && pnpm install && pnpm build
```

`make package` runs `hack/package.sh`, which packs one archive for each
platform into `dist/` with the SDK's `ov plugin pack` (pinned by `tools/ov`).
It always builds the UI into `ui/dist` first, even when the environment contains
a workspace-owned Vite output directory. Direct workspace UI builds continue to
honor `OMNIVIEW_BUILD_OUTPUT_DIRECTORY`.

### Tests

```sh
# In a git worktree (a `go.work` above it) `go build` and `go vet` need GOWORK=off too, not only `go test`.
GOWORK=off go build ./... && GOWORK=off go vet ./...
GOWORK=off GOFLAGS= go test ./... -count=1
node --test hack/cluster-config.test.mjs

# Run every standalone UI PR check before pushing.
cd ui
pnpm install --frozen-lockfile
pnpm run lint
pnpm exec node node_modules/@typescript/native/bin/tsc --noEmit
pnpm test
pnpm run test:scripts
pnpm run build   # type-checks, bundles, and reads the bundle the way the host's loader does
```

PR validation also runs on stacked branches, so each resource-view PR receives
the same checks before merge.

UI persistence tests use the test document's real JSDOM storage, including on
Node versions that also expose process-global Web Storage.

### Frontend lint contract

Run `pnpm lint` from `ui/` to check both rule sets in parallel. Oxlint runs
JavaScript and TypeScript checks, including type-aware checks on production
sources. ESLint runs the React, import, accessibility and view rules with a
content cache. `pnpm lint:fix` runs both fixers in sequence.
React checks map explicitly to `@eslint-react`; import and accessibility checks
use `import-x` and `jsx-a11y-x`. Current React Hooks/compiler diagnostics cover
compiled sources without enabling a broader React preset.

React Compiler owns value and component memoization. The obsolete react-perf
allocation heuristic is not retained; it would recommend manual memoization and
legacy `sx` workarounds in compiler-optimized code. Correctness and compiler lints
remain enabled. The local nested-component adapter preserves `allowAsProps: true`
for table render callbacks; the JSX text check retains unescaped-entity diagnostics.
TypeScript handles duplicate/undefined JSX props, string refs, removed `isMounted`,
and invalid class render return types. Existing prop-types/display-name allowances
remain unchanged.

Run local ESLint adapter and shared-guard integration tests from the plugin root:

```sh
node --test ui/scripts/eslint/*.test.mjs
```

For live feedback on an edited plugin view, run `pnpm lint:views src/rbac/Permissions.tsx` from `ui/`.
The full ESLint config and the view-only config both use `@omniviewdev/vite-plugin/eslint`.
Both check `src/**/*.{ts,tsx}` except `*.test.ts` / `*.test.tsx` files.
The guards flag native `<select>` elements and background-fetch checks that hide readable content.
The fast command does not load a TypeScript project, run tests, or start a browser.
Use `node scripts/bench-view-guards.mjs` from `ui/` to compare the same files with the rules off and on.

For another plugin, add `viewGuards({ files, ignores })` to its ESLint flat config.
Set `files` and `ignores` to that plugin's view scope. The returned config does not
choose a parser; use the plugin's existing parser or supply a syntax-only parser
in a separate fast config. The `plugin-view/*` rule IDs are the same in both configs.

### Isolated workspace development

Select this plugin in an Omniview feature workspace and start its host with the
host-owned `omniview-dev workspace up` command. The workspace owns package/SDK
links, plugin generations, Vite ports and rebuilds. Use `workspace paths` for the
resolved state root; never infer it from a custom directory or copy production
plugin executables into it.

`make install` delegates the actual source transaction to the live host:

```sh
OMNIVIEW_WORKSPACE_FILE="$FEATURE/workspace.json" \
OMNIVIEW_STATE_DIR="$RESOLVED_STATE_ROOT" \
OMNIVIEW_DEV_CLI="$ABSOLUTE_OMNIVIEW_DEV_CLI" make install
```

All three values are required. No production fallback, direct state-tree copy,
independent build/install runner or `installui` shortcut remains. The canonical
host validates the selected source, builds with its verified SDK and returns the
operation result. UI edits use the managed Vite feedback loop.

Optional local tools need their own explicit assignments when used concurrently:

```sh
make cluster CLUSTER_NAME=my-feature CLUSTER_HTTP_PORT=28080 \
  CLUSTER_HTTPS_PORT=28443 CLUSTER_KUBECONFIG="$FEATURE/.local/kubeconfig"
```

The kind ports bind loopback; the explicit kubeconfig avoids changing the human
current context. Existing clusters are checked against the requested ingress
ports before reuse; changing those ports requires deliberate deletion/recreation
or a different cluster name. `KIND_EXPERIMENTAL_PROVIDER` defaults to `docker`;
set it to `podman` or `nerdctl` to use the same provider for kind and port inspection.
Generated configurations are published atomically. Cluster creation/seeding is a
separate deliberate operation, not a workspace-start prerequisite or permission
to use a production cluster.

### Project Structure

```
.
├── pkg/                    # Go backend
│   ├── resourcers/         # Resource CRUD implementations
│   ├── exec/               # Terminal exec handlers
│   ├── logs/               # Log streaming
│   ├── portforward/        # Port forwarding
│   ├── metrics/            # Metrics collection
│   └── helm/               # Helm integration
├── ui/                     # The new UI (this branch): assets/entry.js, which exports contributionV1
│   ├── src/
│   │   ├── entry.ts        # the bundle's one export
│   │   └── pods/           # the Pods list page: definition, cells, usePodsPage
│   │       └── data/       # the Pods data layer: row model, Pod definition, usePods
│   └── scripts/            # the script tests and the compatibility lint
├── visuals/                # Visual packs (kinds, observability, platform), glyphs/, brands/, LICENSE and NOTICE
└── plugin.yaml             # Plugin manifest
```

### Releasing

Commit matching versions in `plugin.yaml` and `ui/package.json`
before creating a `vX.Y.Z` tag (or dispatching the release workflow with
`X.Y.Z`).
The release workflow checks those committed values; it never pushes version
changes back to `main`. The Go module and UI lockfile must resolve published
dependencies without a sibling checkout or workspace replacements. Local
`go.work` files are not release inputs: development SDK selection belongs to the
host's isolated workspace, and direct Go commands must use `GOWORK=off GOFLAGS=`.

Commit curated notes in `docs/releases/X.Y.Z.md`, starting with
`# Kubernetes X.Y.Z`, alongside the version bump. Include user-facing changes,
linked feature PRs and real IDE screenshots. The workflow validates and publishes
that file as the GitHub release body; it does not append generated notes.
Kubernetes 0.21.0 requires IDE 0.36.0 or newer. Publish compatible npm packages
and the desktop before distributing the plugin; npm publication alone is not a
desktop release. Keep already-published versions and tags unchanged.

The existing packager builds five platform archives once, then generates
`dist/checksums_sha256.txt` in the same build step. `archive-smoke` consumes that
same-run `plugin-archives` artifact through Omniview's reusable workflow on
`main`, with host `main`. It verifies the checksum manifest before extraction.
The publisher verifies the same manifest before marketplace upload; GitHub
releases include both archives and the generated checksum manifest. No manually
maintained host SHA, npm cohort stamp, or public archive download selects this
gate.

The harness uses the host's production renderer, SystemJS loader, and actual
shared exports, not a plugin source link. It checks the homepage, empty cluster
route, search interaction, browser errors, named shared imports from every
shipped module including lazy chunks, and installed-plugin chunk retirement.
Marketplace publication depends on build → archive smoke → publish; dry runs
also run the smoke. Merge the host's reusable workflow and source runner API
into `main` before merging the Kubernetes workflow caller.

The harness uses an in-page Wails fixture, not a real Kubernetes backend or
WKWebView. Keep unit, connection/backend integration, and real application E2E
checks. Manual native upgrade acceptance must retain an existing profile and
verify that updating a loaded plugin does not reuse old child chunks. Never
clear `~/.omniview` as a test prerequisite: doing so hides upgrade-state defects.

The release workflow uses the Go version declared in `go.mod`, Node.js 26.13.0,
and native pnpm 12.14.0 to build five platform archives on a GitHub-hosted runner.
Marketplace publishing runs on the self-hosted `omniview` runners, which can
reach the API inside its cluster. Set `OMNIVIEW_API_URL` to the intended marketplace;
the publisher action's default is not a substitute for the configured target.
`OMNIVIEW_API_KEY` must authorize publisher `omniview` on that marketplace.
The publisher action submits the version for review; a successful workflow does
not establish marketplace approval. Confirm approval and installability in the
target registry before announcing availability. GitHub release notes are only
created after the build/submission job succeeds.

### Resource editor request transport

Resource editor requests use explicit SDK actions, not named-object CRUD for
nameless review APIs. Supported protocols cover authentication/authorization
reviews, service-account tokens, CSR approval, pod eviction, generic scale,
resource/custom/external metrics, aggregated API discovery, and reference lookups.
Action DTOs such as approval, scale reads, and metric queries are object inputs
whose exact target comes from the admitted action; only review envelopes require
an explicit matching `apiVersion` and `kind`. Custom-metric wildcard names are
sent as wildcard path segments, not literal percent-encoded object names.
The Kubernetes API server remains the authorization and admission authority.
Approval and eviction preserve observed object identity and optimistic-write
preconditions. A CronJob run-now handoff reads the saved template into a separate
Job create review; it does not create a hidden companion resource.
Service-account TokenRequests bind `metadata.uid` to the freshly observed
service-account UID and reject conflicting input identities without retrying.
[Kubernetes v1.35 TokenREST](https://github.com/kubernetes/kubernetes/blob/v1.35.0/pkg/registry/core/serviceaccount/storage/token.go)
rejects a replaced account before minting when
`TokenRequestServiceAccountUIDValidation` is enabled (Beta, default-on since
v1.34). Earlier servers or an explicitly disabled gate do not provide that
server-side UID guarantee; a version tag alone does not prove gate configuration.
Before delivering any returned token, the transport privately checks standard JWT
service-account UID/name/namespace claims from the trusted API response against
the requested identity. This is response consistency checking, not signature
verification or an authentication claim. Mismatched or unprovable credentials are
discarded without retries or token/claim diagnostics. On a gate-disabled server,
the server may already have minted a replacement-account token before the transport
discards it; no such credential is delivered to the caller.

Reference lookups negotiate `PartialObjectMetadataList` by default. Secret type
lookups require a negotiated Kubernetes `Table` and never retry with full Secret
JSON. Other projections expose only whitelisted Service ports/selector presence,
StorageClass facts, or IngressClass facts. Denied, missing, unavailable, cancelled,
and successful empty responses remain distinct. Lookup responses are bounded;
an incomplete paginated response is not represented as a complete result.

Four hidden reads target the connection directly; there is no `kubernetes:editor-queries` type:

- `kubernetes.server-info.v1` reads authenticated `/version`. Version evidence does not prove optional runtime gates.
- `kubernetes.discovery.v1` reads negotiated discovery from `/api` or `/apis`.
- `kubernetes.metrics.v1` discovers and queries metrics adapters. Custom and external metric queries
  validate the requested API version and exact resource and metric against live discovery. The transport accepts no arbitrary URL.
- `kubernetes.tigera-evidence.v1` reads fixed, redacted operator evidence.

Metrics resource types separately retain a hidden, type-bound `kubernetes.metrics.v1` read.
It lists the bound API group, version and resource using a selector; it is not the adapter query.
These reads are backend protocols, not automatic page requests. Where an editor runs automatic
submission preflight, it admits only pure reads. Mixed preview/execute and credential-bearing
review protocols require an explicit request workflow.
Requests use caller cancellation, and errors never include API diagnostic bodies
that could echo credentials. Review responses omit the submitted review spec.
The cert-manager workflow uses fresh object identity/revision observations,
preserves unrelated status, and checks signer approval authorization before
CertificateRequest approval or denial. Certificate renewal uses the same
`Issuing=True`, `ManuallyTriggered` status transition as the cert-manager CLI.
Canonical integer values remain exact through SDK `Value` encoding; unsafe
JavaScript integer numbers are rejected instead of rounded.

Crossplane revision activation uses a separate preview/execute protocol. Preview
verifies the real controller owner UID, explicit `Manual` package activation,
all competing Active revisions, and patch authorization for every touched name.
Execute requires explicit confirmation of every reviewed UID/resourceVersion,
re-reads the owner and active set before each write, and uses UID/resourceVersion
JSON Patch tests. Reviewed siblings become Inactive before the target becomes
Active. This follows the [pinned Crossplane v2.0.0 package API](https://github.com/crossplane/crossplane/blob/b639502e2f93680ff83417a0f517ec459ce079cc/apis/pkg/v1/interfaces.go).
Kubernetes provides no cross-object transaction: partial failures list applied
and pending revisions; uncertain request outcomes require refresh before retry.
An accepted activation request does not claim controller readiness or health.

Tigera evidence reads only the operator Deployment and fixed
`operator.tigera.io/v1` Installation/APIServer/Goldmane `default` objects.
The projection excludes environment values, Secret bodies, computed configuration,
and condition diagnostic messages. Each prerequisite independently reports denied,
absent, unavailable, unknown, or observed facts. Controller image tags are observed
configuration only, not signed release proof; absent generation evidence is not
invented. The group-specific validator checks the pinned operator/Calico cohort
and complete ImageSet inventory before authoring is admitted.

## License

[Apache-2.0](LICENSE)

---

<p align="center">
  Built by <a href="https://omniview.dev">Omniview</a>
</p>
