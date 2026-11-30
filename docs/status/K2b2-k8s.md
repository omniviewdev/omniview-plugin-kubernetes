# K2b2-k8s: the landing's connection menu, the cluster's Overview card and the sidebar's facts are extension points

Branch `ext/k2b2-landing-cluster`, cut from `feature/ui-next` at 354a28d (K2b-1). Host vendored from origin/main e15d03418 (not re-vendored). Not pushed. The points package stays 1.1.0, edited in place (it is not published).

## What it does

- **`kubernetes/connection-actions`** (a context menu, `connection-menu@1`): the ⋯ button and the secondary click of a connection's row or card, on the home page and on the page of all the connections. The page asks `context.extensions.menu(outlet, scopeKey, own, about)` INSIDE the opening of its one `useMenu`: the scope key is the connection's key, `about` is the card's name (the host says it in the question and the notice of a command, never a key), the facts are those of the host's connection and of what its row last read of the cluster.
- **`kubernetes/cluster-overview`** (an overview section, `cluster-section@1`): a card after the Overview's own sections. The page names the connection as its extension scope key and places the card only while the page is ready.
- **`kubernetes/sidebar-tools`** (`sidebar-view@1`, K1's point): now has one optional fact, `clusterCapabilities`, given by the plugin's `useOutletContext`. K1 published none, so no name had to be aligned.
- **Eleven points in all** (nine, and two new ones; the third of the three is K1's sidebar point, which gained its fact). The lead's note said twelve.

## The facts, field by field

| Fact | Menu | Card | Sidebar | Decision |
|---|:-:|:-:|:-:|---|
| `state` | ● | | | `connected`, `connecting`, `disconnected` or `failed`: the landing's four words. All five failure classes (sign-in, access, certificate, no answer, other) and any state the host adds later are `failed`: conditions are AND-only, so five values could not say "any failure", and the class and reason are the page's words (a reason can name the server). The host's verbs (checking, disconnecting, removing) are not states. |
| `name` | ○ | | | What the card shows, WITHOUT the disambiguating word the card adds (`prod · config`: a path tail or a description with an account). **Only when it is a plain label**: at most 100 letters, digits, spaces and `. _ -`, beginning and ending with a letter or digit, no run of twelve digits, not holding the account or project the connection's own labels state. **Why:** for every context but an EKS ARN the card's name IS the kubeconfig context's name (`connectionDisplay`, `pkg/plugin/resource/connections.go`), so publishing the display name publishes a context name that can be an email (`ops@example.com`) or hold a project (`gke_<project>_<zone>_<cluster>`); the lead's "never the context name if it can embed an account id or email" and "the display name" can only both hold through a screen on shape. It is a screen and no promise that a name embeds nothing. The command's question still names the connection by its card's name (the host's own words, for the person). |
| `clusterName` | ○ | ○ | | `k8s.cluster.name`: the cloud's name for the cluster, parsed by the backend from an EKS ARN or a GKE context name, never with the account or project. A plain token of at most 100 characters; absent for kind, minikube, k3s. |
| `provider`, `region` | ○ | ○ | | `cloud.provider` (`aws`, `gcp`, `azure`) and `cloud.region`: what the cluster says, else the kubeconfig's labels, held to a plain token. The `region` label can be an exec argument (`connections.go:181,200`, unvalidated), so a label that is not a token is no fact and does not hide the value behind it. |
| `kubernetesVersion` | ○ | ○ | | `kubernetes.server.version` whole (`v1.31.4-eks-aeac579`), only when it is a version. Whole and not cut to three numbers: a cut value is another value. |
| `clusterCapabilities` | ○ | ○ | ○ | The same fact and fifteen names as the object points. |
| `nodeCount` | | ○ | | Only when the Overview's own read of the Nodes is `served`, `complete` and has no problem: no extra call; a first page, an estimate, a refusal and a count that could not be refreshed are not the count. `0` is a count. |

**Last known on the landing, current elsewhere.** A connection that is not connected still says what it last said (the card draws it muted), so the menu's cluster facts are the LAST KNOWN ones and `state` says whether they are current; a never-connected connection has no `kubernetesVersion` and no `clusterCapabilities`, and keeps what its labels state (`clusterName`, `provider`, `region`). The Overview and the sidebar publish only CURRENT observations (K2a's rule), `[]` only for a watched cluster that serves none of the notable groups. **No fact of a connected cluster is always known**, so every fact of the card is optional: the card is placed with none for a cluster that has said nothing yet.

**Never published, by any point:** the server's address, the user and anything of its authentication, the kubeconfig's path, the names of its entries, the cloud account/project/subscription, the reason a start failed, the namespace. The builder reads the connection's state and name and FOUR labels (`k8s.cluster.name`, `cloud.provider`, `cloud.region`, `cloud.account.id`, the last only to screen the name) and nothing else; a test feeds it a connection that has every one of those and holds that none is in any fact.

**The sidebar's three states.** `useSidebarFacts` answers an object once the connection's capabilities are current and watched, and `undefined` (not known yet) while they are on their way, stale or unreadable, and on the landing. The host keeps what it last knew for a connection, lists no entry with a condition before the first answer, never takes unknown for true and starts a new observation for another connection (`host/sidebarMount.ts`, `observeSidebar`).

**What a contributor can and cannot do from the landing.** It can tell information and run a command (the host asks first and names the connection). The command is given the facts, `openPage` and `copyText`, reaches its own backend only (no connection is active there, and a contributor never reaches this plugin's) and cannot read the cluster. It cannot open a view: the landing is a page of scope `plugin` with no sidebar mounted, so `openView` is never offered (host `status/EX7b.md`, difference 4). The fixture has an `openView` item to say so on a real host.

## Decisions

1. **The menu is composed in the landing's one `useMenu`**, the same one the ⋯ button, the table's `rowMenu` and a card's `menu` open, so the home page, the page of all the connections, the table and the cards all have it. The facts are those of the host's connection at the instant the menu opens (`connections.getSnapshot()`), not of a derived row, so the row type did not change.
2. **A menu is made outside React, so the row says what it read** (`extensions/reads.ts`, as K2a's `capabilities.ts`): `RowActions` reads the connection's facts through `useConnectionMetadata` and says them to the menu for as long as it is mounted; a connection no row says anything of has none (its facts are not known).
3. **The Overview's placement is not memoized by hand**: the React Compiler refused `useMemo` over a value derived from the page's observations ("may be modified later"), and the page builds its view on every render anyway.
4. **Contract text.** Every comment of the new points is the shipped contract and the drift test holds the vendored tarball equal to it; `hack/vendor-host.sh`'s steps for that package were run by hand three times (the project's TypeScript 7.0.2 builds the same files the host's does), and `pnpm install --no-frozen-lockfile` updated the lockfile's integrity.

## Verification (macOS arm64)

- Baseline at 354a28d (before any change): `pnpm install --frozen-lockfile`, lint, `typecheck` (the plugin, its extensions config and the three fixtures), vitest (133 files, 5,023 tests), `test:scripts` (44), `build` and `check-bundle`; `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages with tests): all exit 0.
- Per step: lint, `typecheck`, vitest and `test:scripts` after each of the four code commits (135, 135 and 136 files; 5,037, 5,043 and 5,045 tests; 44 of 44 script tests, among them the catalogue test that builds the owner and the four contributors with the host's packager, decodes them with the host's decoder and holds the vendored package equal to its source).
- At the head (97493e8, once, after the last code edit; `GOWORK=off GOTOOLCHAIN=local`, `ui/`): `pnpm install --frozen-lockfile`, `pnpm run lint`, `typecheck` (the plugin, its extensions config and the four fixtures), `pnpm test` (136 files, 5,045 tests), `test:scripts` (44 of 44), `pnpm run build` and `check-bundle`: exit 0; `go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages with tests): exit 0. No Go file changed in this stage.
- Mutations were NOT run (see below).

## The real run (2026-11-30, Chromium and WebKit, headless, macOS arm64)

The host is `bin/Omniview-server` of K2b-1's build of origin/main e15d03418 (built from the host worktree at 03:04, after the commit and with a clean tree; it was not rebuilt), on a private HOME and port 55712 (`scripts/ui-next-pods/host.sh`, channel feature-ui-next). The plugin is `hack/package.sh 0.21.2 darwin_arm64` at 97493e8; the contributor is `node ui/fixtures/package.mjs landing-contributor`, installed with `InstallPluginFromPath`. Two kind clusters (v1.35.0, one node each, deleted after): `kind-k2b2-a` with a CRD of the group `argoproj.io`, and a second one without it. The kubeconfig has three contexts, with planted values: `kind-k2b2-a` (user `planted-user-a-5c1d`, server `https://127.0.0.1:59800`), `qa-team@example.test` (an email-like context name, the second cluster, user `planted-user-b-77aa`) and `never-connects` (server `https://never-connects.planted.test:6443`, user `planted-user-n-e4f2`, a token `planted-token-n-0b9c`), which never connects. The pictures are `/tmp/k2b2/<chromium|webkit>/NN-*.png` (18 each) and the harness `/tmp/k2b2/run.mjs`; none of it is committed.

**Result: 45 of 46 checks in each engine**; the one that fails in both is the harness being too strict (below).

| What | Result |
|---|---|
| Landing menus (`01`, `02`, `10`, `15`) | the page's own items, then `Describe connection` and `Record connection…` of the contributor, on a connected connection (`kind-k2b2-a`), on one that was never connected (`never-connects`) and on the email-like one. **`Open Argo tools` (the contributor's `openView` item) is offered on none of them**: the landing has no sidebar to open it in |
| The command's question (`04`, `11`, `16`) | "Record this connection · From K2b2 Landing Fixture · never-connects" (and `kind-k2b2-a`, and `qa-team@example.test`): the card's name, never a key. Cancel runs nothing (no console line); Record runs once |
| The facts it logged | never connected: `{"state":"disconnected","name":"never-connects"}`; connected: `{"state":"connected","name":"kind-k2b2-a","kubernetesVersion":"v1.35.0","clusterCapabilities":["argo"]}` (equal to `kubectl get --raw /version` and to the CRD); the email-like one, connected: `{"state":"connected","kubernetesVersion":"v1.35.0","clusterCapabilities":[]}`: no `name` (the screen), and `[]` for a watched cluster without Argo |
| The Overview card (`06`, `13`) | `{"kubernetesVersion":"v1.35.0","nodeCount":1,"clusterCapabilities":["argo"]}` on the cluster with the CRD (no `name`, no `state`, no other key), `clusterCapabilities: []` on the other |
| The sidebar (`07`, `08`, `14`) | the Extensions group and its `Argo tools` entry are listed for the cluster with the CRD (its view says "This cluster serves argo") and there is NO Extensions group for the one without it (the host lists nothing until the capability set is known, and nothing when it lacks `argo`) |
| Extensions page (`18`) | the two new points and the third (`connection-actions`, `cluster-overview`, `sidebar-tools`) with the five offers of the contributor, all Active (Failed, Refused, Waiting, Over the limit: 0), the command "runs a command, asks first" |
| Leak check | none of the planted user names, the token, the server's URL, host and port in any fact, any console line, the card or the sidebar view's text, or any notice, in either engine. The email-like context name is in the host's own question and notice TITLE (by design: it names the connection for the person) and in no fact, log or message of the contributor (`Recorded a connection`). The one failing check counted the host's own title as contributor text |
| Audit | no HTTP 4xx or 5xx, no console error or warning, no page error, in either engine |

**The capability set changing under an open page.** With the CRD deleted and the Overview's Refresh pressed, the Extensions group stayed in both engines: the backend reads `kubernetes.capabilities` when the connection starts, so the group goes when the connection is started again. That was not run: "the entry disappears when a cluster without Argo is known" is shown for a cluster that never had it (the second one), not for a live change.

## Open observations for the host (not fixed; the host worktree was not edited)

1. **An offer that no surface can ever show is listed Active.** The contributor's `Open Argo tools` is an `openView` item bound to `connection-actions`, whose only surface is the landing, which has no sidebar: the Extensions page says "Active" and no word that it is never shown there (`status/EX13.md`, item 2: "an item that opens a view is not counted"; the line in `extensionLimit.ts` was not located).

## Not verified

- **Mutations of the guards** of this stage were not run (the budget ended first): the facts builder, the name screen, the landing's wiring, the Overview's placement, the sidebar's hook and the catalogue pins each have a test, and none was shown to fail under a mutant.
- **The K2a and K2b-1 real-run checks** were not repeated against this build (the Pod, Deployment and Service fixtures were not installed): only the unit and script tests of those points ran.
- The native window (WKWebView), Windows and Linux; a contributor installed from the registry; a contributor built against K1's text of `sidebar-view@1` (the host's guide says its binding is parked; not tried).
- A connection with a failed start (`failed`), a GKE or EKS context (`clusterName`, `provider`, `region` came from unit tests only: the kind clusters state none), a cluster that serves none of the notable groups while its facts are stale, and the sidebar's three states on a real host beyond "not known, then known" (unit-tested).
- Whether the Overview's cards disappear while the page refreshes (the host places a page's cards only while `source.refreshing` is false, `ui-next/plugins/host/detailScope.ts`, `useOwnerScope`): not observed either way.
