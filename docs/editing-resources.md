# Creating and editing resources

How forms, YAML and resource requests behave.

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

## Resource editor request transport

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

Custom and external metric queries validate the requested API version and exact
resource/metric against live API discovery. Transport accepts no arbitrary URL.
The server-info protocol reads only authenticated `/version` and returns the
actual version strings. Version evidence does not prove optional runtime gates.
Automatic submission preflight admits only pure read-only metrics, discovery,
server-info, and Tigera evidence protocols. Mixed preview/execute and
credential-bearing review protocols require an explicit request workflow.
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
