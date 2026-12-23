# Configuration

Clusters, debug templates and metric sources.

## Cluster Connections

The plugin automatically discovers clusters from your `~/.kube/config` file. You can also:

- Add clusters manually with custom kubeconfig paths
- Configure per-cluster display preferences (name, color, avatar)
- Set namespace restrictions per connection
- Configure node shell image and command overrides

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

## Debug templates and defaults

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

## Prometheus Integration

For finite host-owned Pod metrics, configure a Grafana provider connection in global **Settings → Metrics** and discover its Prometheus datasource. Kubernetes supplies the owner catalog: 24 Pod definitions, including the canonical CPU/memory IDs and 22 `kubernetes.pod.*` recipes, plus two native-only Node definitions. Grafana executes mappings but does not own Kubernetes definitions. Global settings can override shared mappings. Then open the owning Kubernetes connection's **Cluster Settings → Metrics**, bind the provider connection and datasource, set **Cluster label value** to the actual exporter label, and save the connection metrics binding. Choose **Supplement native metrics** or **Replace mapped metrics** explicitly. A provider health test alone does not prove datasource query access.

The logical native source uses the owning plugin and connection with `native: true` and empty datasource kind/UID. Kubernetes keeps metrics-server internal and supplies current Pod/Node CPU/memory only, never range history. Mapped Prometheus observations can supply genuine retained Pod series, while missing counters and unsupported native history remain unavailable. Owner-declared resource projections use only observed `/metadata/name` and `/metadata/namespace` scalars; no per-object GET repairs missing context. Existing cluster/namespace Prometheus consumers still use their genuine legacy endpoint/query configuration; the owner-connection binding does not migrate those consumers. See [Kubernetes-owned metrics](native-metrics.md) for IDs, units, scope, and provenance.

For a manual real Kind/Prometheus/Grafana fixture, see [the metrics lab](../hack/metrics-lab/README.md). It uses private kubeconfig credentials, loopback-only forwards, and two actual application Pods.
