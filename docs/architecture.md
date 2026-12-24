# Architecture and host contracts

How the plugin works with the Omniview host, SDK and runtime.

## Interface conventions

Resource icons come from the upstream [Kubernetes Icons Set](https://github.com/kubernetes/community/tree/aeee117fa02e25b68298999d699fb45bdc91acb7/icons), bundled under Apache-2.0. Source attribution and license live in `ui/src/icons/kubernetes/NOTICE` and `LICENSE`. The plugin registers one `ResourceIconSetV1` at `omniview/resource/icons`; both sidebar layouts and the host search palette reuse it. Icons use exact native logical Types, independent of served API version. Unknown resources and custom groups use the host fallback.

Native artwork is adapted to monochrome resource glyphs without blue badges and uses inherited `currentColor` in every theme. Trusted bundled SVG geometry is imported inline, so sidebar and search icons need no image requests or cross-origin asset URLs. Sanitized assets contain no scripts, embedded HTML, external references, or style URLs; regression tests enforce the geometry and attribute allowlists. Modification details remain in `NOTICE`.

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

Run the guard regressions with
`node --test ui/scripts/check-runtime-imports.test.mjs`. After a UI build, inspect
its assets with `node ui/scripts/check-runtime-imports.mjs ui/dist/assets`.
Before publishing, install the packaged plugin in the intended desktop release,
open the cluster list, create and delete a folder, open cluster resources, and
trigger a resource-link resolution error. Confirm notifications appear and
navigation remains usable after a child-route render failure. Host-owned route
boundaries isolate child pages; the plugin does not duplicate those boundaries.

## Resource v2 boundary

The resource provider uses one `resourcev2` domain and transport. Catalog operations are qualified by an explicit connection, type, and declared scope. Get, bounded enumeration, native queries, create, update, delete, actions, and advisory updates remain independent capabilities. Native label queries declare their language and input schema in the catalog.

Native types use `k8s:<actual-api-group>/<resource>`. The core API group stays empty (`k8s:/pods`), so a custom group named `core` remains distinct (`k8s:core/pods`). Helm uses `helm:releases`, `helm:repositories`, and `helm:charts`; the Polaris audit uses `audit:polaris`. Synthetic types cannot collide with native API groups. Served API versions belong to representation and schema bindings, not logical identity. The catalog retains the UI default and separately declares a managed-field-free model representation. IDs are native object names; namespace is an adapter-declared scope dimension. UID is an optional incarnation, and resourceVersion is an opaque observation or mutation precondition.

Only the host issues authority and row keys. A readable kube-system namespace UID supplies a nonauthoritative `kubernetes.namespace-uid.v1` hint with **connection-local** continuity on native resource Types and cluster-backed Helm releases. Local Helm repositories/charts have no cluster hint and remain isolated and unknown. Hints are Type-qualified, never catalog-wide; endpoints and credentials never establish backing identity.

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

Connection startup acquires bounded discovery, scope and native identity only. Catalog representations contain body-format ID/revision, never schemas. Default catalog observation performs no native network work; explicit eligible refresh reacquires discovery at most once every 30 seconds. A failed refresh cannot poison observation of the installed valid snapshot. Partial refresh cannot prove removal and does not replace installed support. Kubernetes advertises consumer-owned best-effort updates without ordinary acquire-on-connect inventory.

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

Relationship resolution receives one canonical source Get and explicit host-admitted target bindings. Native links use the matching target Type, scope, route, and authority; source authority never substitutes for another Type. Missing or out-of-scope bindings fail explicitly, and overlapping bindings reject admission. Native acquisition failures remain errors rather than complete empty relationships. Resolvers follow observed references and native ownership, not an all-Type inventory scan.

Relationship declaration membership uses the complete route catalog, including Helm and audit types, rather than only discovered Kubernetes API bindings. Catalogued types without declarations return an empty declaration set; unknown types still fail with `NOT_FOUND`. Connection-generation leasing remains required for all metadata reads.

Native object-reference links use exact catalog bindings by observed API group and kind, never legacy GVK tokens or guessed plurals. Known core Pod endpoint references use `k8s:/pods` independently of OpenAPI availability, including the controller shape with omitted API version and known UID. Namespaces and known incarnations remain guarded; incomplete, ambiguous, or unavailable bindings stay explicitly unresolved.

Resource-scoped terminals, logs, metrics, and port forwarding carry original tagged Values plus actual canonical references and routes, never decoded display objects. Built-in stream selectors check supplied observations against the explicit matching route, provider, Type, scope, name, and known UID without acquiring another target Get permission. Fresh external Pod shells additionally verify the authoritative Pod with Get, as described under Integrated Terminal. Neither body data nor a reference grants authorization. Pod and Node terminals retain native container/command behavior; PATCH-only node cordon/uncordon keep their native permissions and atomic UID guards. Native utility stream engines remain unchanged. Per-connection Prometheus overrides use string query parameters (`prometheus_service_name`, `prometheus_service_namespace`, `prometheus_service_port`), not fabricated observation fields. Ordinary cluster metrics omit resource intent.

The Kubernetes API, network, and certificate error classifier preserves native causes for local inspection but exposes only fixed, public-safe classification messages. Server messages, endpoints, network diagnostics, and certificate details stay in the wrapped cause, not this classifier's public error fields or serialized error text. The resource gRPC transport independently preserves its existing sanitization; asynchronous logs use a separate event path and are not covered by this classifier guarantee.

A request that produced no API response is classified by cause rather than reported as an opaque failure. Timeouts (including a TLS handshake that never completes) report `TIMEOUT`; refused, reset, unreachable, and unresolvable connections report `CONNECTION_ERROR`; a stream that ends early or a lost HTTP/2 connection reports `UNAVAILABLE`; certificate verification failures report `CERTIFICATE_ERROR`. Kubernetes 502 and 503 report `UNAVAILABLE`, 504 and a 500 with reason `ServerTimeout` report `TIMEOUT`, and other 5xx statuses report `PROVIDER_ERROR`. Failed connection starts, native resource operations, and log streams log the closed class and reason (`error_class`, `error_reason`) and the Go type of the innermost cause (`error_type`), never the error text. Native log operations return the reviewed class of a failure (`FORBIDDEN`, `NOT_FOUND`, `INVALID_REQUEST`, `UNAVAILABLE`, and so on) instead of `INTERNAL`.

Metric queries and subscriptions use the SDK's sole connected-generation lease, never a stopped profile or first-connection fallback. Canonical connection retirement evicts native metric clients, detection results, proxy-failure state, and SPDY tunnels; pending work cannot publish into a later generation, and unrelated connections remain active. Helm configurations are operation-local rather than cached: HTTP-only Helm clients reuse the existing bounded TLS/exec/EKS transport, merging RPC cancellation with the source connection lifetime without mutating shared clients or reimplementing Helm storage.

Native logs borrow a streaming client constructed once alongside each resource connection generation, from the same configured TLS/exec/EKS transport. The streaming client does not use finite resource-response buffering: both emitting and silent follow streams return after HTTP headers, before body completion. Log readers and source watchers retain the SDK's sole generation lease until closure or cancellation. Retirement cancels active streams before destroying their client and closing idle transport connections. Finite resource and JSON watch budgets remain unchanged; finite log limits remain in the log adapter.

The old mandatory CRUD/Find registration generator, public resource DTO stack, and duplicate `get_resource`, `list_resources`, `delete_resource`, `list_namespaces`, and `get_pod_logs` custom tools are retired. Kubernetes no longer registers a standalone tools capability or constructs a separate resource-tool client stack. The host generates MCP resource tools from the admitted route catalog, negotiates namespace values through scope discovery, and consumes bounded native log sessions through the existing resource controller. Shared native utilities remain available to their other consumers.

The replacement resource path retains native label selectors, every served API version, and the declared managed-field-free model projection without changing the UI default. Omitted list namespace selects the admitted all-namespace scope; namespaced Get/delete require a namespace and cannot widen configured restrictions. Native pages remain capped at 256 items while the host can collect up to 500 with truthful continuation metadata. Delete sends observed UID and resourceVersion preconditions. Finite pod logs default to 200 tail lines, clamp at 5,000, and cap output at 1 MiB; omitted container selection is delegated to Kubernetes, not promised to mean the first container. Logs do not add a hidden Pod Get requirement.

The owned kind/history audit fixture below is unchanged. Helm release enumeration is bounded through native Secret/ConfigMap storage; other Helm storage drivers are not advertised as bounded enumeration sources.

Node drain accepts `gracePeriodSeconds: -1` to leave Kubernetes eviction grace unset, preserving each pod's native termination grace period. The drawer sends that sentinel explicitly. Omitting the parameter retains the 30-second action default; zero requests immediate termination, nonnegative integers override the grace period, and all other negative values fail before cordon or eviction.

## Connection route encoding

Cluster IDs are opaque values, including EKS ARNs containing `/`. Encode the ID with `encodeURIComponent` whenever constructing `/cluster/:id` links, including resource navigation, dashboard shortcuts, and connection settings. React Router returns decoded parameters; encode them again when constructing a new URL. Do not encode the entire path or decode an ID before inserting it into a path.

## Connection readiness

The resource route subtree uses the shared runtime `ConnectionBoundary`, so direct URLs, history, search, and sidebar navigation cannot mount resource hooks before the connection is ready. Navigation does not connect automatically: use **Connect and continue** to start the connection and resume the exact destination. Cluster selection and connection editing remain available offline.

Connection failures offer retry and credential-edit recovery. A disconnect removes protected resource content; watch progress and individual resource permission errors remain separate from connection readiness. The host protects detached resource drawers using the same runtime boundary.

Cluster connect and disconnect failures use the runtime's single structured error notification. Hub, grid, and list actions consume the rejected lifecycle promise without adding a second raw JSON notice. Returned unsuccessful connection statuses still show their existing warnings, failed starts do not navigate, and row loading indicators clear after settlement. Unrelated errors, such as clipboard failures, keep their own notifications.

The splash shows the saved cluster identity while checking, connecting, or recovering: avatar, provider, display name and description, context, auth-user name, kubeconfig path, and full connection ID. Display overrides are honored. Metadata loads independently without connecting; a missing or failed metadata read leaves the route ID and recovery controls visible. Credential contents and arbitrary metadata are not displayed. Successful connection replaces the splash with the requested resources.

Storybook's **Connections/ConnectionBoundary** stories provide mocked loading, disconnected, connecting, authorization, missing-connection, and error states, including metadata loading/failure. Interactive recovery opens a mocked Pod table instead of a redundant connected splash. The preview makes no backend connection requests.

Kubernetes plugin 0.13.0 requires Omniview 0.19.0 or later for native Pod exec and pins the published `@omniviewdev/runtime` and `@omniviewdev/vite-plugin` 0.19.0 cohort with `@omniviewdev/base-ui` 0.10.0 and `@omniviewdev/editors` 6.1.3. Native-command planning uses SDK 0.12.0. The shared TreeList contract is available in Omniview 0.17.0 or later. Profiling support was introduced in SDK 0.11.0 and stays off by default. Historical plugin 0.12.0 retains the 0.14.0 UI/runtime cohort and requires Omniview 0.15.0 for profiling controls; 0.11.0 requires Omniview 0.14.0 for transactional settings; 0.10.0 requires Omniview 0.13.0 for connection/server metadata; 0.9.0 requires Omniview 0.12.0 for resource-v2 integration and collection-wide views, and 0.8.2 uses its older compatible producer cohort.

## Connection/server metadata

The resource provider publishes core server facts through the optional SDK `connectionMetadata` trait:

| Key                          | Source                                                       |
| ---------------------------- | ------------------------------------------------------------ |
| `kubernetes.server_url`      | Resolved REST endpoint, without userinfo, query, or fragment |
| `kubernetes.server_version`  | `/version.gitVersion`                                        |
| `kubernetes.server_platform` | `/version.platform`                                          |

Optional environment hints reuse connection configuration, the resolved endpoint, and the existing version response:

| Keys                                                        | Meaning                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `kubernetes.provider`, `kubernetes.provider_source`         | Recognized environment and its inference source: `connection_config`, `server_endpoint`, or `server_version` |
| `kubernetes.distribution`, `kubernetes.distribution_source` | Recognized server build distribution, separate from hosting                                                  |
| `cloud.provider`                                            | AWS, GCP, or Azure hint                                                                                      |
| `aws.region`, `aws.account_id`                              | Region and account; account comes only from a valid configured EKS cluster ARN, never an authentication role |
| `gcp.region`, `gcp.zone`, `gcp.project_id`                  | Configured or recognizable GKE context details                                                               |
| `azure.subscription_id`, `azure.resource_group`             | Configured Azure details                                                                                     |

Unknown optional facts are omitted, and obsolete hints are explicitly removed on refresh. These are display hints, not verified hosting or feature-gating authority. Recognition uses bounded patterns rather than arbitrary display-name substrings. A Docker runtime is not evidence of Docker Desktop, kind, or a cloud provider.

Environment badges and location chips appear in Cluster Info and the compact overview. Provenance is available on hover or keyboard focus; stale hints use amber history indicators. Account/project/subscription identifiers appear only in settings and support copying. The server platform field is labeled **Server OS / architecture** to distinguish it from hosting.

Badges and observation indicators use keyboard-focusable buttons with concise names. Tooltips provide accessible descriptions without repeating the full provenance in the control name.

The metadata callback makes a bounded `/version` request; it does not list Nodes or other resources. Overview and Cluster Info read the shared runtime metadata store rather than enriched `Connection.Data`. Stop retains stale display values; reconnect observes a new client generation. Metadata never grants resource support or authorization.

Endpoint metadata uses client-go's effective URL normalization, including scheme-less hosts and configuration-based TLS defaults, before removing credentials, query strings, and fragments.

Cluster Info presents a compact server identity panel; overview keeps an inline fact strip. Values remain primary. Clock indicators expose observation times on hover or keyboard focus, amber history indicators identify stale values, and unavailable facts show a dash with their reason in a tooltip. Initial reads use skeletons rather than status prose. Connected Cluster Info offers an explicit refresh action.

The overview's node count uses the full acquired node collection, and health uses the acquired node, pod, and event collections with the selected namespace scope applied to pods and events. API-group counts and resource health remain resource/catalog information, not metadata.

Folder rules use `metadata:<namespaced-key>` for observed facts. Existing endpoint/version/platform rules migrate in memory and persist through normal folder edits. Retired inventory/last-checked rules remain visible for review and do not match, including negative operators. Configuration-backed `data:*` rules retain their existing meaning.

Metadata folder rules read only own string-valued keys. Inherited properties and invalid values remain unknown, including for negative operators.

## Invocation SDK contract

The backend consumes the published SDK pinned in `go.mod`. Restart streams emit `ready` only after the native patch succeeds and the rollout watch is established. Native failures return through the SDK classifier; unsupported stream actions return typed `UNSUPPORTED` errors. An open failure does not roll back a Kubernetes mutation already committed before watch establishment.

Restart activity progress counts nonterminating Ready pods carrying the requested restart annotation and owned by the patched workload (through owned ReplicaSets for Deployments). Old Ready pods never advance the percentage. Progress waits for the patched generation to be observed; replacement UIDs or superseding generations fail observation instead of reporting another rollout's success. This requires pod list access and, for Deployments, ReplicaSet list access. Updated, total Ready, and old workload counts remain separate diagnostic metrics; zero desired pods remains indeterminate.

Readiness refreshes on workload watch events and once per second, including when pod changes leave aggregate workload status unchanged. Pod and ReplicaSet lists use the workload namespace and selector; UID ownership and the restart annotation further constrain counted pods. The periodic workload read also detects replacement or supersession without waiting for another watch event.

Streams emit progress only when its counters change. Completion and failure checks remain active on every observation, including unchanged refreshes.

The five-minute observation deadline also bounds readiness GET/LIST calls. Deadline expiry retains the rollout `TIMEOUT` error; caller cancellation remains caller cancellation.

These action semantics require a compatible host/runtime cohort. Coordinate changes with [the host invocation contract](https://github.com/omniviewdev/omniview/issues/83); source integration does not publish a plugin release.

Resource watch streams acknowledge actual SDK listener registration before the host admits connections. Build the plugin and host with compatible declared SDK dependencies; the host rejects streams without that acknowledgement.

## Settings and shared dependency migration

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
