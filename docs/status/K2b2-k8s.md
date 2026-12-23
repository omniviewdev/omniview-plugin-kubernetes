# K2b2-k8s: the landing's connection menu, the cluster's Overview card and the sidebar's facts are extension points

Branch `ext/k2b2-landing-cluster`, cut from `feature/ui-next` at 354a28d (K2b-1). Host vendored from origin/main e15d03418 (not re-vendored). Not pushed. The points package stays 1.1.0, edited in place (it is not published). **This note is the one after the privacy review of the first round:** the first design published the connection's name behind a screen and a cluster name; both are gone, and every fact that remains is a member of a closed vocabulary.

## What it does

- **`kubernetes/connection-actions`** (a context menu, `connection-menu@1`): the ⋯ button and the secondary click of a connection's row or card, on the home page and on the page of all the connections. The page asks `context.extensions.menu(outlet, scopeKey, own, about)` INSIDE the opening of its one `useMenu`, never before a menu opens (a test holds it): the scope key is the connection's key, `about` is the card's name cut at 256 characters, which the HOST says in the question and the notice of a command and which no contributor is given.
- **`kubernetes/cluster-overview`** (an overview section, `cluster-section@1`): a card after the Overview's own sections. The page names the connection as its extension scope key and places the card only while the page is ready.
- **`kubernetes/sidebar-tools`** (`sidebar-view@1`, K1's point) has one optional fact, `clusterCapabilities`, given by the plugin's `useOutletContext`. K1 published none, so no name had to be aligned.
- **Eleven points in all** (nine, and two new ones; the third of the three is K1's sidebar point, which gained its fact). The lead's note said twelve.

## What is published, and nothing else

| Point | Always | When known (each one is absent otherwise) |
|---|---|---|
| `kubernetes/connection-actions` | `state` | `provider`, `region`, `kubernetesVersion`, `clusterCapabilities` |
| `kubernetes/cluster-overview` | none | `provider`, `region`, `kubernetesVersion`, `nodeCount`, `clusterCapabilities` |
| `kubernetes/sidebar-tools` | none | `clusterCapabilities` |

There is **no `name` and no `clusterName`** in any of them. For every connection but an EKS ARN the card's name IS the kubeconfig context's name (`connectionDisplay`, `pkg/plugin/resource/connections.go`), which can be an email or hold a project (`gke_<project>_<zone>_<cluster>`), and a screen that lets some names through (the first design's) is a list of what looks like an identifier, not a proof that none is one. The host still says the card's name to the person, in the question and the notice of a command, because the person chose that connection; a contributor is never told which connection it is on.

| Fact | The vocabulary (a value outside it is no fact and is never cleaned up into one) | Source |
|---|---|---|
| `state` | `connected`, `connecting`, `disconnected`, `failed`: all five failure classes and any state the host adds later are `failed` (a condition tests one value; the class and reason are the page's words, and a reason can name the server). The host's verbs (checking, disconnecting, removing) are not states | the host's connection |
| `provider` | `aws`, `gcp`, `azure` | the label `cloud.provider` and the cluster's own `cloud.provider` |
| `region` | **only while `provider` is known**, and in that provider's naming: AWS `<area>[-gov\|-iso\|-isob]-<direction>-<1..99>` (areas `af ap ca cn eu il me mx sa us`), GCP `<area>-<direction><1..99>` (areas `africa asia australia europe me northamerica southamerica us`), the directions being `central east north northeast northwest south southeast southwest west`; Azure a closed list of 64 names. A zone (`us-central1-a`), an account (`123456789012`), a key (`AKIA…`), a person's words (`john-smith-1`) and a non-ASCII digit run are none | the label `cloud.region` and the cluster's own |
| `kubernetesVersion` | `v<major>.<minor>.<patch>`, each at most three digits and no leading zero; what follows a `-` or a `+` is dropped (`v1.31.4-eks-aeac579` is `v1.31.4`); anything else is none | `kubernetes.server.version` |
| `clusterCapabilities` | the intersection with the fifteen names of the contract (`clusterCapabilityNames`), sorted; `[]` only for a watched cluster that serves none of them | `kubernetes.capabilities` |
| `nodeCount` | a whole number from 0 to 100,000, only when the Overview's own read of the Nodes is `served`, `complete` and has no problem: no extra call, and a first page, an estimate, a refusal and a count that could not be refreshed are not the count | the Overview's observation |

The backend's own region grammars (`awsRegion`, `gcpRegion`, `pkg/plugin/resource/connection_environment.go:17-18`) accept any words of the shape (`john-smith-1`), so they are not the vocabulary; the plugin's are the closed ones above. The builder reads the connection's `state` and TWO labels (`cloud.provider`, `cloud.region`, which a kubeconfig's exec arguments can fill with anything: `--region 123456789012`) and the runtime's read of the cluster, and nothing else of the connection: not its name, its description or its other labels, so none of it can be passed on. Never published by any point: the server's address, the user and anything of its authentication, the kubeconfig's path, the names of its entries, the cloud account, project or subscription, the reason a start failed, the namespace.

**What a fact is, and is not.** (1) **Minimisation, not isolation** (host ruling R10, `docs/ui-next/decisions.md`): a contributor is trusted code that runs in the host's own realm, so what the plugin does not hand over it cannot be given by the contract, and it is not a boundary that stops a contributor reading the page by other means. (2) **The capabilities are read when the connection starts:** a CRD added or deleted later shows after the connection is started again (run, below), not while it stays up; the first round saw the sidebar entry stay after a Refresh. (3) **`cluster-overview` is a passive channel:** the card of every installed contributor runs on every view of the Overview, with the facts it asks for and with no click, so what it is given is given whether or not the person looks at it. (4) **Last known on the landing, current elsewhere:** a connection that is not connected says what it last said (the card draws it muted), so the menu's cluster facts are the last known ones and `state` says whether they are current; a never-connected connection has no `kubernetesVersion` and no `clusterCapabilities` and keeps what its labels state. The Overview and the sidebar publish only current observations. No fact of a connected cluster is always known, so every fact of the card is optional.

**The sidebar's three states.** `useSidebarFacts` answers an object once the connection's capabilities are current and watched, and `undefined` (not known yet) while they are on their way, stale or unreadable, and on the landing. It uses the route's connection and no other (a first-round bug, below). The host keeps what it last knew per connection, lists no entry with a condition before the first answer and never takes unknown for true (`host/sidebarMount.ts`, `observeSidebar`).

**What a contributor can do from the landing.** Tell information and run a command (the host asks first and names the connection). The command is given the facts, `openPage` and `copyText`, reaches its own backend only and cannot read the cluster. It cannot open a view: the landing is a page of scope `plugin` with no sidebar mounted, so `openView` is never offered (host `status/EX7b.md`, difference 4). The fixture has an `openView` item to say so on a real host.

## Decisions

1. **Closed vocabularies, not screens.** Each value is a member of a set or a bounded number whatever its source, so no test needs to guess what a name might embed.
2. **The menu is composed in the landing's one `useMenu`**, the one the ⋯ button, the table's `rowMenu` and a card's `menu` open. Its facts are those of the host's connection at the instant it opens (`connections.getSnapshot()`).
3. **A menu is made outside React, so the row says what it read** (`extensions/reads.ts`): `RowActions` reads the connection's facts through `useConnectionMetadata` and says them for as long as it is mounted. `readOf` answers the NEWEST holder of a connection (a row re-registers when its read changes), never the first.
4. **The Overview's placement is not memoized by hand:** the React Compiler refused `useMemo` over a value derived from the page's observations.
5. **Contract text.** Every comment of the new points is the shipped contract and the drift test holds the vendored tarball equal to it; the package was repacked by `hack/vendor-host.sh`'s steps run by hand (the project's TypeScript 7.0.2 builds the same files the host's does) and `pnpm install --no-frozen-lockfile` updated the lockfile's integrity.

**Bugs of the first round that the review found, fixed and held by a test:** `readOf` took the first holder, so a row that had changed its read was not heard; `useSidebarFacts` took the first connection when the route had none (it now uses the route's, and says nothing on a landing page); the test double of `extensions.menu` did not check the plugin's id (it now does), and nothing held that the menu is not asked before a menu opens (a test counts the calls).

## Verification (macOS arm64)

- Baseline at 354a28d: lint, `typecheck` (the plugin, its extensions config and the fixtures), vitest (133 files, 5,023 tests), `test:scripts` (44), `build` (with `check-bundle`); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages with tests): all exit 0.
- At the head before this note (ae88217, once, after the last code and test edit; `ui/`): `pnpm install --frozen-lockfile`, `pnpm run lint`, `typecheck` (the plugin, its extensions config and the four fixtures), `pnpm test` (136 files, 5,045 tests), `test:scripts` (44 of 44, among them the catalogue test that builds the owner and the four contributors with the host's packager, decodes them with the host's decoder and holds the vendored package equal to its source), `pnpm run build` (with `check-bundle`): exit 0; `go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. No Go file changed in this stage.
- **Mutations**, in a scratch copy of `ui/` (never the worktree; one exact-string change at a time, the guard's test files run, the file restored): 20 mutants (the provider accepts any string; the AWS number unbounded; the AWS and the GCP area any word; a region with no provider; Azure any word; a version that keeps its build; a version without the `v`; capabilities not limited to the names; an unbounded node count; the labels not read; the last known published for a connected cluster; the host's own state passed on; `readOf` the first holder; the sidebar facts of the plugin's first connection; the sidebar facts not limited to the names; a row that reads for another plugin; the menu asked at render; `about` the key; `about` not cut). The first run left one alive, the GCP area (every refused case also failed on its direction); `acme-east1` and `xx-east-1` kill it, and **all 20 fail a test**. The script is not committed.

## The real run (2026-11-30, Chromium and WebKit, headless, macOS arm64)

The host is `bin/Omniview-server` REBUILT for this round from the host worktree (origin/main e15d03418, `OMNIVIEW_UI=next task build:server`, clean tree), on a private HOME and port 55712 (`scripts/ui-next-pods/host.sh`, channel feature-ui-next). The plugin is `hack/package.sh 0.21.2 darwin_arm64` at d096eb8 (the commits since changed only a fixture, a test file and this note); the four contributors are `node ui/fixtures/package.mjs`: the landing one (K2b-2) and the three older ones (Pod, Pod gates, Workload), installed with `InstallPluginFromPath`. Two kind clusters (v1.35.0, one node each, deleted after): `kind-k2b2-a` with the K2a/K2b-1 fixtures and a CRD of the group `argoproj.io`, and a second one without it. The kubeconfig has eight contexts with planted values: `kind-k2b2-a`; `qa-team@example.test` (cluster B); `never-connects` (an address that never answers); `gke_my-project-123456_us-central1-a_prod` (zonal) and `gke_my-project-123456_us-central1_prod2` (regional); an EKS ARN context with the account `123456789012` and the cluster `planted-eks-cluster`; `region-plant` (an exec user whose arguments say `--region 123456789012`); and `suffix-version` (through a small proxy in front of cluster A that answers `/version` with `v1.35.0-eks-PLANTEDb7c1+k3s1`). Users, tokens and servers are `planted-user-*`, `planted-token-*` and `*.planted.test`. The harnesses are throwaway (not committed): the K2b-2 one, and K2b-1's (which holds K2a's checks) for the older checks.

| What | Chromium | WebKit |
|---|---|---|
| K2b-2 checks | **72 of 72** | **72 of 72** |
| K2a + K2b-1 checks against this build (Pod tab, menu and card, Deployment and Service row menu → tab, sidebar Workloads; three older fixtures) | **164 of 165** | **164 of 165** |
| Audit of the K2b-2 run | no HTTP 4xx or 5xx, no console error or warning, no page error | the same |

The facts the contributor logged (`describe ran {…}`, equal for `record ran {…}`), the same in both engines:

| Connection | Facts it received |
|---|---|
| `never-connects` | `{"state":"disconnected"}` |
| `gke_…_us-central1-a_prod` (zone) | `{"state":"disconnected","provider":"gcp"}`: no region, no project, no zone |
| `gke_…_us-central1_prod2` | `{"state":"disconnected","provider":"gcp","region":"us-central1"}` |
| the EKS ARN | `{"state":"disconnected","provider":"aws","region":"us-east-1"}`: no account |
| `region-plant` | `{"state":"disconnected","provider":"aws"}`: no region (the exec argument `123456789012` is not one) |
| `kind-k2b2-a`, connected | `{"state":"connected","kubernetesVersion":"v1.35.0","clusterCapabilities":["argo"]}` |
| `qa-team@example.test`, connected | `{"state":"connected","kubernetesVersion":"v1.35.0","clusterCapabilities":[]}` |

Also, in both engines: the landing menus carry `Describe connection` and `Record connection…` of the contributor and **no `Open Argo tools`** (the `openView` item is never offered on the landing), on a connected, a never-connected and an email-like connection; the host's question names the card's name for the person (`Record this connection · From K2b2 Landing Fixture · gke_my-project-123456_us-central1-a_prod`), Cancel runs nothing and Record runs once; `menu` was not asked for a connection until its menu opened (unit-tested; the real run opens one menu at a time); the Overview card says `{"kubernetesVersion":"v1.35.0","nodeCount":1,"clusterCapabilities":["argo"]}` for cluster A (no `state`, no other key) and `…"clusterCapabilities":[]` for B; through the proxy the version is `v1.35.0`, the `-eks-PLANTEDb7c1+k3s1` build gone; the sidebar lists the Extensions group and `Argo tools` (its view says "This cluster serves argo") for A and no group for B; the Extensions page shows the three points with the contributor's five offers, all Active (Failed, Refused, Waiting, Over the limit: 0).

**Reconnect after the CRD is deleted (and added again).** The CRD was deleted, the connection disconnected and connected again: the Overview card says `clusterCapabilities: []` and **the sidebar's Extensions group is gone** (group count 0); the CRD applied again and the connection started again: the card says `["argo"]` and the group is back (group count 1). Both engines.

**Leak check, both engines.** 19 checks, each passing: none of the planted users and tokens, the planted servers' hosts and the proxy's and cluster A's `host:port`, `my-project-123456`, `us-central1-a`, `123456789012`, `AKIA`, `planted-eks-cluster`, `PLANTED`, `k3s1`, `example.test`, `gke_`, `arn:aws`, `prod2` in the 10 console lines the contributor wrote, nor in the 26 texts it produced (its notices, its sidebar view, the card) — and the check looked at something (logs=10, texts=26). `us-central1` is not on the list: it is a legitimate region fact. The planted names ARE in the host's own question and notice title (by design: they name the connection for the person); the check counts only what the contributor produces.

**The older checks.** The one failing check in each engine is `services:header-info-notice`, the same as K2b-1's (open observation 2 there). The first Chromium pass of them failed five `extensions-page:has:…` checks that the harness reads from the page's text at 1440×900: the page does not list the rows below its first screen (observation 3); the harness now reads it at 1440×3600 and they pass. Chromium's audit: no HTTP 4xx or 5xx, no page error, the four `GL Driver Message … GPU stall` warnings of xterm's renderer and `/wails/custom.js net::ERR_ABORTED` at the load (as K2b-1); WebKit's: no HTTP 4xx or 5xx, no console error, one page error `ResizeObserver loop completed with undelivered notifications` (K2a's and K2b-1's observation, unchanged).

## Open observations for the host (not fixed; the host worktree was not edited)

1. **An offer that no surface can ever show is listed Active.** The contributor's `Open Argo tools` is an `openView` item bound to `connection-actions`, whose only surface is the landing, which has no sidebar; the Extensions page says "Active" (five of five, both engines) and nothing of it (`status/EX13.md`, item 2).
2. **The repeated information notice** (`services:header-info-notice`) and the **WebKit `ResizeObserver` page error**: K2b-1's observations 2 and 4, unchanged.
3. **The Extensions page does not list its later rows at 1440×900:** with eleven points and four contributors (22 offers) its text lacked `kubernetes/service-actions` and the rows below (a windowed list, [INFERENCE]; not located in the host's source).

## Not verified

- The native window (WKWebView), Windows and Linux; a contributor installed from the registry; a contributor built against K1's text of `sidebar-view@1` (the host's guide says its binding is parked).
- A real EKS, GKE or AKS cluster and a connected Azure one: the GKE and EKS contexts did not answer, so their `provider` and `region` are the labels the backend derives from the context (what the cluster itself says of `cloud.*` is unit-tested only); `region-plant`'s label was not read back, only that no region fact reaches the contributor; a connection with a failed start (`failed`).
- A CRD added or removed while the connection stays up (the capabilities are read at its start: a limit, documented, not a feature).
- Whether the Overview's cards disappear while the page refreshes (the host places a page's cards only while `source.refreshing` is false, `ui-next/plugins/host/detailScope.ts`, `useOwnerScope`): not observed either way.
