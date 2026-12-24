# Features

What the plugin does, view by view.

## Capabilities

| Capability     | Description                                                               |
| -------------- | ------------------------------------------------------------------------- |
| **Resource**   | Browse, create, edit, and delete any Kubernetes resource                  |
| **Exec**       | Open an interactive shell in pod or node containers                       |
| **Logs**       | Stream and inspect container logs with filtering                          |
| **Networking** | Port-forward from pods, services and workloads to localhost               |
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

## Resource Management

Every resource type gets a dedicated, sortable table with:

- **Global search** across all visible columns
- **Namespace filtering** shared across resource views per connection
- **Column visibility** controls with persistent preferences
- **Resizable columns** with saved widths
- **Dynamic label/annotation columns** — promote any label or annotation to a first-class column
- **Inline create** — open a YAML editor pre-populated with a template for the resource kind
- **Row actions** — click any row to open a detail sidebar with tabs for overview, YAML, events, and more

## Resource Navigation

Both sidebar layouts use the host's shared `TreeList`, with one virtualized scroll viewport, keyboard navigation, and persistent expansion. Arrow keys move focus and expand or collapse groups; Enter or Space activates the focused destination or group. Plugin-contributed parent pages remain navigable.

Expansion stays connection-specific. Sidebar order and edit mode remain global preferences. Unlock the sidebar to reorder sibling items with explicit drag handles, using pointer input or Space, arrow keys, and Space to drop. Items cannot move between sections or parents. Reset restores the default order without clearing expansion.

New API groups and resource kinds appear as the catalog changes. Watch-state badges update independently of the navigation structure; errors take precedence over syncing indicators. Empty categories and unavailable primary resources do not become invalid navigation destinations. Global command search continues to reuse the same destinations.

For the supported frontend cohort, see [Prerequisites](development.md#prerequisites). The host owns the shared component singleton; plugin dependencies do not replace it.

## Scoped Command Search

The runtime provides transactional settings, connection/server metadata, collection-wide resource views, connection-route protection, live-Pod debug recovery, asynchronous resource actions, opening a connection in a new tab or window, and the shared search and resource-icon contracts. Exact standalone dependency pins live in `ui/package.json` and `ui/pnpm-lock.yaml`; the plugin's minor version is independent of the host version.

Cmd/Ctrl-K opens Omniview's single global search surface, including on Kubernetes pages. Type a connection name and press Tab to scope it, then scope a resource type and resource. Enter opens the selected destination or existing action. The sidebar's **Find in this connection** control opens that same surface with a visible connection chip.

Kubernetes routes automatically scope global search to the active connection only, including on Pod and other resource lists. Deeper scopes require explicit Tab selection or an explicit `openGlobalSearch` scope.

Empty-input Backspace selects the final chip; another Backspace removes it. Removing a parent also removes dependent scopes and restores the parent search. Resource results show namespaces and retain UID identity so replaced objects cannot inherit stale actions.

Search reuses the sidebar's destinations and eight connection-scoped recent resource types. **Open list matching …** transfers text into the resource table without changing its namespace, node/controller, or other structured filters. Search scans at most the first 200 objects and reports incomplete results; use the list for broader filtering.

Disconnected connections require explicit connection. Authentication, permission, loading, and source failures remain visible. Logs, container choices, and destructive-action confirmations use the same action inventory as resource menus and drawers, even when no table is mounted.

Resource scopes acquire native live-update subscriptions even when no table is open. Failed acquisition keeps current results visible and offers **Retry live updates**; closing or removing scopes releases their subscriptions. Event bursts preserve rows and selection, including updates received during an in-flight read.

Search and resource views share the runtime's `resourceQueryKeys` snapshots. Query refinements reuse resource data for 15 seconds and readiness for 2 seconds. Action execution still reads and validates the current object instead of trusting the discovery snapshot. A deleted or replaced object is an object failure, not a reconnect suggestion.

## Detail Sidebars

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

## Integrated Terminal

Exec into any running container directly from the resource table. The plugin handles:

- Multi-container pods with container selection
- Intelligent shell detection (`bash` > `sh` > `ash`)
- Explicit distroless recovery with targeted ephemeral containers
- Node-level shell access via ephemeral debug pods
- Terminal resize support
- SPDY and WebSocket protocol fallback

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

## Live Pod Debug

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

## Log Viewer

Stream container logs with full control:

- **Follow mode** for real-time tailing
- **Previous container** logs for crash debugging
- **Tail lines** and time-based filtering
- **Multi-container** log merging with timestamps
- Support for init, sidecar, and ephemeral containers

## Port Forwarding

Forward ports of pods, services and workloads to your local machine:

- Configurable local and remote port mapping
- Active connection management
- Automatic cleanup on disconnect

## Helm Integration

Full Helm workflow without leaving Omniview:

- **Charts** — browse available charts from configured repositories
- **Releases** — view installed releases with status, chart version, and revision history
- **Repositories** — add, remove, and refresh chart repositories
- **Install** — install new releases with a YAML values editor and dry-run preview
- **Upgrade** — upgrade existing releases to new chart versions

## Cluster Dashboard

A dedicated dashboard view per cluster with:

- **Health banner** — at-a-glance cluster status
- **Resource gauges** — visual CPU, memory, and pod utilization
- **Workload summary** — running, pending, and failed pod counts
- **Live metrics** — CPU, memory, network, and disk usage over time (requires metrics-server or Prometheus)
- **Event feed** — real-time cluster events
- **Best-practice audit** — workload scoring with [Polaris](https://polaris.docs.fairwinds.com)

## Metrics

The plugin supports two metrics backends:

| Source             | Data                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **metrics-server** | Pod and node CPU/memory usage                                                                                                                                        |
| **Prometheus**     | Time-series metrics: CPU throttle rate, memory working set, network I/O, disk throughput, IOPS, filesystem usage, OOM kills, restart counts, probe latency, and more |

Native Pod CPU and memory cells use one host-owned current observation for mounted virtual rows, including overscan. Targets retain host-issued references, routes, and row membership; table rows remain unchanged. Hiding metric columns or the document pauses collection without remounting table content. Overlapping Pod detail observations share host collection. Missing samples display as missing, never zero, and cells do not invent capacity limits. Native metrics-server samples are current values, not fabricated time-series history. Genuine Prometheus and Node consumers retain their existing paths. See [native metrics](native-metrics.md) for source provenance and backend limits.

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
events. Catalog types without native event retrieval return `UNSUPPORTED`. Kubernetes exports
catalog, get, enumerate, and update access for the five Flux toolkit API groups to consumers with
matching connection requirements. The host enforces the grant and existing connection policy;
credentials and native clients remain in the Kubernetes plugin. Core resources, including Secrets,
are not exported through this grant. Flux-specific actions remain in the Flux plugin.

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
