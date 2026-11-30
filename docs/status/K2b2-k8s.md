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
- No Go file changed in this stage.

## Not verified

See the end of this file for the real run and the gates at the head.
