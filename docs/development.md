# Development

Building, testing and running the plugin locally. Architecture is in [architecture.md](architecture.md).

## Prerequisites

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
The backend pins the reviewed SDK release `v0.19.0` and replaces
grpc-go with `github.com/omniviewdev/grpc-go` at
`v1.85.1-0.20261107225428-6ba964c95af2` for source-session receive controls.
The shared partial-status row has a tracked transient layout limitation:
[`omniviewdev/ui#117`](https://github.com/omniviewdev/ui/issues/117).
No Kubernetes-specific CSS or copied panel composition hides that gap.
Debug preferences discard unsaved drafts when reopened or switched to another
connection, but preserve active drafts when saved defaults refresh.

## Building

```sh
# Build the backend and UI (Make forces GOWORK=off)
make build

# Build the UI
cd ui && pnpm install && pnpm build
```

`make package` always builds into `ui/dist` before archiving its assets, even
when the environment contains a workspace-owned Vite output directory. Direct
workspace UI builds continue to honor `OMNIVIEW_BUILD_OUTPUT_DIRECTORY`.

## Tests

```sh
GOWORK=off GOFLAGS= go test ./... -count=1
node --test hack/cluster-config.test.mjs

# Run every standalone UI PR check before pushing.
cd ui
pnpm install --frozen-lockfile
pnpm run lint
pnpm exec node node_modules/@typescript/native/bin/tsc --noEmit
pnpm test
TZ=America/New_York pnpm exec vitest run src/utils/ageClock.test.tsx
pnpm run build
```

PR validation also runs on stacked branches, so each resource-view PR receives
the same checks before merge.

UI persistence tests use the test document's real JSDOM storage, including on
Node versions that also expose process-global Web Storage.
Submission behavior tests import the real CSR form before rendering, so admission
assertions do not race cold lazy-chunk loading.

## Frontend lint contract

`pnpm lint` runs Oxlint with `oxlint-tsgolint` for type-aware checks, followed
by ESLint for import ordering, Storybook, metrics controls, and remaining
JavaScript, React and compiler rules without matching native checks. Tests
and test setup still receive syntax checks but not type-aware lint. `pnpm
lint:fix` applies fixes from both tools. `pnpm typecheck` remains a separate
native TypeScript 7 check.

React Compiler owns value and component memoization. The obsolete react-perf
allocation heuristic is not retained; it would recommend manual memoization and
legacy `sx` workarounds in compiler-optimized code. Correctness and compiler lints
remain enabled. The local nested-component adapter preserves `allowAsProps: true`
for table render callbacks; the JSX text check retains unescaped-entity diagnostics.
TypeScript handles duplicate/undefined JSX props, string refs, removed `isMounted`,
and invalid class render return types. Existing prop-types/display-name allowances
remain unchanged.

Run local rule regressions from the plugin root:

```sh
node --test ui/scripts/eslint/*.test.mjs
```

## Isolated workspace development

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
make storybook STORYBOOK_PORT=26061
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

## Project Structure

```
.
├── pkg/                    # Go backend
│   ├── resourcers/         # Resource CRUD implementations
│   ├── exec/               # Terminal exec handlers
│   ├── logs/               # Log streaming
│   ├── portforward/        # Port forwarding
│   ├── metrics/            # Metrics collection
│   └── helm/               # Helm integration
├── ui/                     # React frontend
│   └── src/
│       ├── components/
│       │   ├── kubernetes/ # Resource tables, sidebars, actions
│       │   ├── helm/       # Helm UI components
│       │   └── shared/     # Reusable components
│       ├── pages/          # Route pages (dashboard, clusters, resources)
│       ├── hooks/          # Custom React hooks
│       └── utils/          # Utilities
├── plugin.yaml             # Plugin manifest
└── plugin.json             # Plugin metadata & component registry
```

## Manual real-cluster metrics development

Use [hack/metrics-lab](../hack/metrics-lab/README.md) to install the pinned monitoring stack and two bounded CPU/HTTP/I/O workloads into an existing disposable local Kind cluster. Follow its setup, direct telemetry verification, and IDE connection steps. The fixture never writes ambient kubeconfig or creates/deletes a cluster; it rejects unowned release/object collisions. Do not reset another lab or replace existing port-forwards. This manual fixture adds no CI workflow and does not install metrics-server.

Resource-toolbar Create, search, filter and settings controls should consistently request `size="sm"` and rely on the shared density scale rather than fixed pixel heights. The host supplies shared `@omniviewdev/base-ui`, so shared styling fixes reach the plugin through the host's library release.

Resource tables set horizontal cell padding on the table root so header checkboxes, body checkboxes, and loading skeletons share the same inset. Keep the 30px row height and zero vertical cell padding scoped to the body; the header retains the shared library's height and interactions. The shared `@omniviewdev/base-ui` DataTable owns sticky selection and action column behavior.

## Frontend CI

Every pull request checks out its exact Kubernetes source commit beside host
`main` and the SDK commit resolved by the host's `e2e/scripts/sdk-source.mjs`.
The existing `UI checks` job runs the host's owned source runner with
`--full --kubernetes-checks`. Its managed dependency closure uses the host
lockfile and selected sources, not a standalone install of published runtime
packages into the untouched plugin checkout.

The runner performs UI lint, native TypeScript checking, behavior tests, and
the New York age-clock test once. It reuses the canonical production UI build
for full application acceptance and export/browser/chunk-retirement contracts.
Resolved source commits appear in workflow evidence; no published plugin or npm
release is a prerequisite. Host application E2E and profiling also select
Kubernetes `main` and the SDK declared by the selected host.

Merge the host runner's `--kubernetes-checks` API into host `main` before merging
the Kubernetes workflow change. Do not select an unmerged host SHA or branch to
bypass that dependency.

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
