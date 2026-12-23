# LK16-k8s design: import from the previous UI (phase 1, facts and design; no product code)

Branch `landing/lk16-import`, cut from `origin/feature/ui-next` at 886325c5 (LK12). Plan: `~/Notes/omniview/landing-held-plan.md` §4.1, §4.2, §4.5, §5. This note changes four lines of the plan; they are listed in §8.

What was read:

- **New UI**: `ui/src/landing/organization/*` (`schema.ts`, `store.ts`, `folders.ts`, `rules.ts`, `identities.ts`, `views.ts`, `recent.ts`, `table.ts`, `reset.ts`), the key table of `ui/src/kinds/README.md` (lines 83 to 116), `ui/src/landing/place.ts`, `model.ts`, `pkg/connid/connid.go`, `ui/src/connection.ts`, `docs/status/LK14-k8s.md`.
- **Previous UI**: `~/Repos/omniviewdev/worktrees/kubernetes-old-ui` (detached, `origin/main` 6bbdb750: v0.21.2 plus three commits). The owner's local `main` (d06f24eb) is 43 commits behind `origin/main` and was not used. Five of the keys below date from the first commit of the repository (2026-02-24); `cluster_saved_lenses` and `cluster_icon_assets` from #207 (2026-11-04), `debug_templates` from #45; the types are stable (`git log -S`, and `git show 3806e0cd:ui/src/types/clusters.ts`).
- **Host**: `lk-host3` at 8280a0d67, the host the plugin vendors (`ui/vendor/HOST_COMMIT`): `backend/pkg/plugin/data/controller.go`, `packages/omniviewdev-runtime/src/ui/pluginData.ts` and `hooks/data/usePluginData.ts`, `internal/appstate/appstate.go`, `docs/ui-next/status/LH2.md`, `H6.md`, `docs/ui-next/channels.md`.
- **Mock**: the lab's Kubernetes files (`k8s-organization.js`, `k8s-organization-ui.js`, `k8s-connections.js`). **The mock has no import flow** (the only "Import from ~/.aws" is the AWS lab's connection list). The flow in §4.8 is therefore designed here, from the kit's own parts (`Notice` with actions, `Sheet`, `Disclosure`, `ListRows`), as the landing already uses them.

## 1. Where the previous UI keeps the data

Everything the landing of the previous UI saves is in **the plugin's data store**, except the Connections page's view preferences, which are in the webview's `localStorage`.

The data store is written by `usePluginData(pluginID, key, default)` of `@omniviewdev/runtime` (`usePluginData.ts`): `Get` or `GetSnapshot` to read, `Set` for a plain update, `CompareAndSwap` for a functional one (the host's data service, `backend/pkg/plugin/data`). Each key is one file, `<state root>/plugins/<plugin id>/data/<key>.json` (`appstate.go`, `PluginData`). The plugin id is `kubernetes` for both UIs (`ui/src/pluginId.ts` of the old UI reads it from `plugin.yaml`). The state root is `~/.omniview` (stable) or `~/.omniview-feature-ui-next` (feature channel).

| # | Datum | Where | Shape | Written by | Read by the new UI? |
|---|---|---|---|---|---|
| 1 | Pins (favourites) | data store, `cluster_favorites` | `string[]`: connection ids, in the order they were pinned | `toggleFavorite` (`useClusterPreferences.ts:80,152`) | yes |
| 2 | Folders and their rules | data store, `cluster_groups` | `ConnectionGroup[]` | `addGroup`, `updateGroup`, `assignToGroup`, … (`:86`) | yes (may be large: inline `customImage`) |
| 3 | Display name, description, avatar image, avatar colour, tags | data store, `cluster_overrides` | `Record<id, ConnectionOverride>` | the edit page's `handleSave` (`pages/ClusterEditPage/index.tsx:77-85`) | yes |
| 4 | Recents | data store, `cluster_recent` | `Record<id, { lastAccessed: ms, accessCount }>`, at most 100 | `recordAccess` when a cluster page opens (`pages/ClusterResourcesRoute.tsx:23`) | yes |
| 5 | Home sections: collapse and order | data store, `hub_sections` | `{ type, collapsed }[]`, `type` one of `connected`, `recent`, `favorites`, `browse`, `group:<id>` | `setHubSections`, `updateHubSectionCollapsed` | yes |
| 6 | Saved filters ("lenses") | data store, `cluster_saved_lenses` | `ClusterLens[]` | `saveLens` (`components/connections/ExplorerSidebar.tsx`) | yes |
| 7 | Uploaded folder images | data store, `cluster_icon_assets` | `{ id, name, dataUrl, createdAt }[]`, each `dataUrl` at most 140,000 characters, no cap on the array | `addIconAsset` | yes (3.4 MB in 13 ms on the probe); not imported |
| 8 | Debug templates | data store, `debug_templates` | not organization | `useDebugPreferences.ts:19` | yes; not imported |
| 9 | Connections page view | `localStorage`: `kubernetes-clusters-view` (grid, list or debug), `-groupby`, `-sortby`, `-sortdir`, `-columns` (`string[]` of LABEL keys shown as extra columns) | JSON per key | `useStoredState` (`pages/ClustersPage.tsx:66-79`) | not through `pluginData` (see §2) |
| 10 | Resource tables, namespaces, sidebar order | `localStorage`: `${plugin}-${resourceKey}-column-visibility`, `…-column-filters`, `…-column-sizing`, `kubernetes-<connection id>-namespaces`, sidebar order | JSON per key | `useStoredState` | not through `pluginData`; they belong to the resource pages, not to the landing |

What the previous UI does **not** save: the search, the filters, the scope and the selected folder (React state; only a lens keeps them), and the built-in table columns (`ConnectionTable.tsx` keeps `coreVisibility` in component state: only extra label columns are in row 9).

The types (old UI, `ui/src/types/clusters.ts`, `clusterExplorer.ts`), quoted:

```ts
interface ConnectionGroup { id: string; name: string; color?: string; icon?: string; customImage?: string /* data URI */;
  iconAssetId?: string; connectionIds: string[]; ruleSet?: FolderRuleSet }
interface FolderRuleSet { logic: 'and' | 'or'; rules: FolderRule[] }
interface FolderRule { id: string; field: RuleField; operator: RuleOperator; value: string }
type RuleField = 'name' | 'id' | 'provider' | 'tag' | 'isConnected' | `label:${string}` | `metadata:${string}` | `data:${string}`;
type RuleOperator = 'equals' | 'not_equals' | 'contains' | 'not_contains' | 'matches_regex' | 'exists' | 'not_exists';
interface ConnectionOverride { displayName?: string; description?: string; avatar?: string; avatarColor?: string; tags?: string[];
  metricConfig?: MetricConfig; nodeShellConfig?: NodeShellConfig; debugDefaultTemplateId?: string | null }
interface RecentEntry { lastAccessed: number; accessCount: number }
interface ClusterLens { id: string; name: string; query: string; filters: FilterState; groupBy: GroupByMode; sortBy: SortByField;
  sortDirection: 'asc' | 'desc'; viewMode: 'list' | 'grid' | 'debug'; scope?: 'all' | 'recent' | 'favorites' | 'connected' | `group:${string}` }
interface FilterState { providers?: string[]; environments?: string[]; status?: ('connected' | 'disconnected')[]; tags?: string[]; labels?: Record<string, string[]> }
```

One realistic set (the probe's fixture; context names are the kubeconfig's, the rest is invented):

```json
cluster_favorites.json  ["prod-use1","prod-apse2","kind-dev","arn:aws:eks:eu-west-1:111122223333:cluster/prod-euw1","gone-cluster"]
cluster_groups.json     [{"id":"7c1e9a40-3b52-4d7e-9c21-5a0f8e61b2d4","name":"Production","color":"#F44336","icon":"LuShield",
                          "connectionIds":["prod-use1","prod-apse2","gone-cluster"],
                          "ruleSet":{"logic":"and","rules":[{"id":"r1","field":"tag","operator":"equals","value":"prod"},
                                                            {"id":"r2","field":"isConnected","operator":"equals","value":"true"}]}},
                         {"id":"a2d3","name":"EKS","color":"#FF9800","icon":"LuCloud","connectionIds":[],
                          "ruleSet":{"logic":"or","rules":[{"id":"r3","field":"provider","operator":"equals","value":"eks"},
                                                           {"id":"r4","field":"label:region","operator":"contains","value":"eu-"}]}}]
cluster_overrides.json  {"prod-use1":{"displayName":"Prod US","description":"Primary US cluster\nowner: platform","avatarColor":"#2196F3",
                          "tags":["prod","team-a"],"metricConfig":{"prometheusService":"prometheus","prometheusPort":9090}},
                         "kind-dev":{"tags":["dev"],"avatar":"data:image/png;base64,…"}}
cluster_recent.json     {"prod-use1":{"lastAccessed":1764500000000,"accessCount":12},"kind-dev":{"lastAccessed":1764400000000,"accessCount":3}}
hub_sections.json       [{"type":"favorites","collapsed":true},{"type":"group:7c1e9a40-…","collapsed":true},{"type":"browse","collapsed":false}]
cluster_saved_lenses.json [{"id":"l1","name":"EKS attention","query":"","filters":{"providers":["eks"],"status":["disconnected"]},
                          "groupBy":"environment","sortBy":"name","sortDirection":"asc","viewMode":"grid","scope":"all"}]
```

**Held by the host, not by the previous UI's plugin code, and not LK16's:** the connection profiles (`connection-profiles-v1` in `<root>/plugins/kubernetes/store/`: a name, description, avatar, labels, data and auto-connect choice a person saved through the host's own page `connections/:plugin/:id/edit`, `ui/features/connections/ConnectionDetails.tsx`, and the connections they removed), the agent's per-connection policy and the saved window session. They are keyed by the old id and are the host's one-time migration (`docs/ui-next/status/H6.md`, FLIP BLOCKER). LK16 does not read or write them. Both must land before the flip.

### 1.1 How a connection is named there, and in the new UI

- **Previous UI**: the id is the kubeconfig context name (`pkg/plugin/resource/connections.go:44`, `ID: contextName`, `Name: contextName`). On `origin/main` two kubeconfigs that define one context name give one connection: the first in the configured order wins and the other is dropped (`mergeKubeconfigConnections`, `connection_provider.go`, #271; v0.21.2 does not have it, and there the SDK rejected the whole inventory for the duplicate id). So an old entry never says which file it meant when two define the name.
- **New UI**: the key is `<slug>-<10 hex>` (`pkg/connid`): the slug is the context name made readable, the hash is the first 5 bytes of `sha256("file" NUL cleaned absolute path of the kubeconfig NUL exact context name)`. Verified against the Go test vector (`/home/alice/.kube/config`, `prod` gives `prod-ea252c86a6`): `prod-apse2` in `/home/alice/.kube/config` is `prod-apse2-6e51781d4d`, and in `/home/alice/work/other` it is `prod-apse2-dfa6fa0791`. The exact context name is `data.context` of the connection (`connid.DataKeyContext`).
- So **the old id equals the new connection's `data.context` and never equals its key**. A moved kubeconfig changes the key and not `data.context`. The key cannot be derived in the UI (it needs the source path and the format belongs to the plugin's Go module; `FromLegacyID` exists there, and the host cannot call it, `H6.md`): the importer **looks the key up**, by `data.context`, in the plugin's own list (`listConnections` or `useConnections` of `@omniviewdev/runtime/ui/v1`, whose `Connection` has `data`; the host's `ConnectionV1` has none). `ConnectionV1.key` and `Connection.id` are the same string.

## 2. Can the new UI read them?

**The data-store keys (rows 1 to 8): yes, with today's host, and nothing is missing.**

- `pluginData({ pluginID, key })` names any plugin and any key and the host checks nobody (R10, `pluginData.ts` head). The previous UI and the new one use the same service, plugin id and directory, so `pluginData({ pluginID: 'kubernetes', key: 'cluster_favorites' })` reads the previous UI's file. The `data` and `store` directories are moved, not copied, when a plugin is updated (`backend/pkg/plugin/archive_transaction.go`, `moveArchiveState`), so they survive the update to the new UI.
- **The 512 KiB bound is on `swap` only** (`LIMIT` in `pluginData.ts`; the accessor refuses a write before it asks the host). A read has no size bound: `ask` is `GetSnapshot(pluginID, key)`. The host's own bound, 8 MiB, is on `CompareAndSwap` (`maxValueBytes`, `controller.go`); a read has none. The one limit on a read is the accessor's 10 s answer bound (`ANSWER_MS`).
- **Probed on a real host** (server mode, `bin/Omniview-server` built 23:20 after `lk-host3` 8280a0d67 at 23:17 [INFERENCE: built from it], private HOME and port, the fixture above seeded under `.omniview-feature-ui-next/plugins/kubernetes/data/`, `GetSnapshot` through `/wails/runtime` as the accessor's binding calls it):

  | key | bytes returned | time |
  |---|---|---|
  | `cluster_favorites` | 195 | 17 ms |
  | `cluster_groups` (one folder with a 400,000-character `customImage`) | 400,800 | 4 ms |
  | `cluster_overrides`, `cluster_recent`, `hub_sections`, `cluster_saved_lenses` | 207 to 2,503 | 1 ms each |
  | `cluster_icon_assets` (24 assets of 139,900 characters) | 3,359,877 | 13 ms |
  | `organization.v1`, `migration.v1` (absent) | 28 (`revision ""`) | 1 ms |

  So embedded images do not stop a read. The importer will not read `cluster_icon_assets` or `debug_templates` at all (nothing in them is imported), which saves 3 MB; `cluster_groups` has to be read whole and its `customImage` members are dropped at once. The accessor keeps the last value of a store in memory for the life of the page.
- **Who can read**: the plugin's own bundle. The contributor's copy of the entry has no `pluginData` and the packager refuses the import by name (LH2). A remote view-only browser could not read them: the remote gateway's policy (`internal/auditgate/policy.json`, not built yet: an LH2 open item) denies `GetSnapshot`, so the stores would be in the `error` phase there and the offer must not be made.
- **Which state root**: the same one the new plugin runs under. At the flip (stable root `~/.omniview`) the keys are in place. On the feature channel the root is `~/.omniview-feature-ui-next` and holds the previous keys **only if the person chose "Copy my current data to this channel"**, which copies each plugin's `data` and `store` (`docs/ui-next/channels.md` §3, `seedPluginEntries`). Without the copy there is nothing to import, and the offer never shows.

**The `localStorage` keys (rows 9 and 10): not reachable through `pluginData`, and nothing importable depends on them.**

- They are not in the state root. They are the webview's, per origin. A plugin bundle runs in the host window (the host has no iframe for it: `grep iframe ui-next/plugins/{loader,host}` is empty), so `window.localStorage` there is the origin's: in a native window that is the same origin for both UIs of one app [INFERENCE: not run natively]; in server mode it includes the port (default 34115, `main.go:83`, or `WAILS_SERVER_PORT`); per channel it is not known (`channels.md` §3: "WebKit storage isolation per channel … not examined"). The new UI uses no `localStorage` outside its tests (a search of `ui-next` and of the plugin's `ui/src` finds nothing else).
- **No host capability is missing for what LK16 imports**, because none of it is in `localStorage`. Row 9 has no new equivalent: `table.v1` holds hide or show for the fixed columns (the previous UI stored only extra label columns), and the new UI keeps the presentation and the sort in the route of each tab (`place.ts`), with no saved default. Row 10 is per resource page.

## 3. Principles

1. **The previous data is read, never written.** The old keys are opened through a read-only view of the store (`Pick<PluginData, 'subscribe' | 'getSnapshot' | 'refresh'>`: no `swap`), and a test fails if `swap` is called on a key that is not one of ours. Nothing is deleted. The old UI keeps working on it; the import is a copy, not a sync.
2. **Nothing the person has in the new UI is overwritten.** Every merge only adds (§4.5).
3. **Ambiguity is refused, never guessed.** An id that matches no connection or two, a rule or a view that the new UI would read differently, a limit that is passed: that item is not imported and is listed with its reason (§4.2 to §4.4). A refused item stays in the old key, so it can be imported later.
4. **An item comes whole or not at all** (a folder, a view, a connection's tags). Never a part that changes its meaning.
5. **A dropped rule never widens a match** (§4.3).
6. **Nothing the person wrote is logged or given away** (§4.10).

## 4. Design

### 4.1 Mapping, old to new

| Old | New | Class | What is lost, shown in the preview |
|---|---|---|---|
| `cluster_favorites` id | `organization.v1` `pins` | exact | the order is kept; ids that match none or two connections are listed |
| override `tags` | `identities.v1` `tags` | exact when `cleaned` leaves the text as it was | else with loss: white space and invisible characters normalised; two tags that differ only in case are one (the first spelling stays, the old UI kept both); more than 16, or a tag over 64 characters: the surplus is left out and listed, never cut |
| override `description` | `identities.v1` `note` | with loss | as `cleaned` makes it (line breaks become spaces). It is a note now: it no longer replaces the second line of the connection's card. Over 512 characters: left out and listed, never cut |
| override `avatarColor` | `identities.v1` `color` | exact for blue, green, red, purple; nearest for orange to amber, teal to cyan, slate to gray, yellow to amber; none for pink, brown and any custom hex | the preview says "Orange becomes Amber" and "Pink has no match" |
| override `avatar` (an image) | none | cannot map | images are out of version 1 |
| override `displayName` | the host's `rename` (LK16e) | exact when applied | only where the host has `rename` and the connection still has its default name (§4.7); else listed |
| override `metricConfig`, `nodeShellConfig`, `debugDefaultTemplateId`; `debug_templates` | none | cannot map | they stay where they are, untouched (LH5 gives them a home later) |
| `cluster_recent` `lastAccessed` | `recent.v1` `at` | exact | `accessCount` is not imported (nothing reads it); entries older than the newest 100 are not added (a bounded log) |
| group `name`, `connectionIds` | `folders.v1` `name`, `members` | exact | the name as `cleaned` makes it; 1 to 80 characters; the same name as another folder, without regard to case: the later one is left out |
| group `color` | `color` | the colour table above | |
| group `icon` | `icon` | exact for `LuFolder`, `LuServer`, `LuShield`, `LuGlobe`, `LuWrench`; near for `LuTestTube` to `flask-conical` and `LuBox` to `boxes`; every other icon becomes the default folder icon | listed as a count |
| group `customImage`, `iconAssetId`; `cluster_icon_assets` | none | cannot map | listed as a count |
| group `ruleSet` | `rules` | exact for the closed set, else no rules at all (§4.3) | the rules left out are listed |
| `hub_sections` `group:<id>` with `collapsed` | the folder's `collapsed` | exact | the four fixed sections (`connected`, `recent`, `favorites`, `browse`) and the order of the sections are not imported: the new Home has other cards, and its folders follow the order of the folders |
| `cluster_saved_lenses` | `views.v1` | exact subset (§4.4), else refused | |
| `localStorage` rows 9 and 10 | none | cannot map | §2 |

### 4.2 Identity matching

Built once from the plugin's connection list: `byContext: Map<data.context, Connection[]>`, with the exact string (no folding, no trimming).

- **One connection** has that `data.context`: the old id maps to its `id` (the new key).
- **None**: `unknown`. The entry is not imported and is listed: "No connection with this context name is listed now. A kubeconfig that is not loaded, or a context that was renamed or removed." Nothing is created for it: a key cannot be made up. The old entry stays in the old key, so **Import again** picks it up when the context is back. (This replaces the plan's "kept and shown as unavailable", which is for keys of the new documents; an old id has no new key.)
- **Two or more** (two kubeconfigs define it): `ambiguous`. Applied to neither, listed with "Found in two kubeconfigs". The previous UI attached the data to the first file in the configured order, but the new UI does not have that order (it is the `kubeconfigs` setting; a path can be reached by links and case) and guessing it would put the data on the wrong cluster.
- A connection with no `data.context` never matches. An old id that is empty or not text is skipped and counted.
- The import waits until the connection list has answered. An empty or partial list gives `unknown`, never a write that is wrong.

### 4.3 Folder rules

The new rules are `rules: { mode: 'all', items: [{ field, op, value }] }`, fields `name`, `platform`, `region`, `status`, `tag`, operators `equals`, `not-equals`, `contains`, `not-contains`, at most 8 items of 1 to 64 characters, and an item has **no other member** (an `id` makes it unreadable: `rules.ts`, `ruleOf`). A fact that is not known never proves a negative.

| Old rule | New item | Class and why |
|---|---|---|
| `tag` with `equals` or `contains` | `tag`, the same operator | **exact**: both say "some tag holds", and both ignore case (`toLowerCase` against NFC plus lower case: the same for text without combining marks) |
| `isConnected` with `equals` or `not_equals` and the value `true` or `false` (any case) | `status`, `equals` or `not-equals`, `connected` or `not connected` | **exact**: both are "the host says connected" |
| `name` with `equals`, `not_equals`, `contains`, `not_contains` | `name`, the same operator | **exact only when the names agree** (below) |
| `tag` with `not_equals` or `not_contains` | none | **refused**: the old rule is true when SOME tag differs and false with no tag; the new one is true when NO tag equals and true with no tag: different sets, both ways |
| `exists`, `not_exists` (any field); `matches_regex` | none | **refused**: no such operator |
| `provider` | none | **refused**: the old `detectProvider` (`utils/providers.ts:29`) guesses from substrings of the cluster, user and name (`eks` anywhere in them); the new platform is what the kubeconfig states (`connection_labels.go`). The two sets differ in both directions and cannot be proved equal |
| `id` | none | **refused**: no field (`name` is not the context) |
| `label:*` | none | **refused**: the old labels (`cluster`, `user`, `kubeconfig`, `server`, `auth_method`, `region`) are not the new ones (`kubeconfig.cluster`, …), and the new rules read no free label key |
| `metadata:*`, `data:*` | none | **refused**: no field |
| `logic: 'or'` with two or more rules | none | **refused**: only `all` exists. An `or` set of one rule is the same as `and` |
| an empty value, a value over 64 characters, more than 8 rules | none | **refused**: an old empty `contains` matched everything; the limits are `FOLDER_LIMITS` |

**Names agree** when, for every connection in the list, what the old UI matched (`override.displayName`, else the context name) equals what the new pages call it (`row.name`: `connectionName`, which names an EKS ARN context by its cluster and adds `· where` to two connections of one name). If one differs, every `name` rule of the import is refused. It is a structural check on the person's own list, ten lines, and it errs to refusing: a display name that has not been applied yet counts as a difference.

**The policy: a folder gets all of its rules, or none of them.** One refused rule removes every rule of its folder. Dropping one rule of an `and` set widens the folder, and dropping all of them can only narrow it to the connections the person added by hand, which nothing else can make wrong. The folder itself, its name, its manual members, its colour and its icon are still imported, and the preview says why in one line: "Rules not imported: Provider equals eks (the platform is read differently now). This folder will hold only what you added by hand." This is the plan's earlier rule (§5.3, "an unsupported rule removes all rules of its folder"), re-evaluated now that the new rules have `platform`, `region`, `name`, `status` and `tag`, and it **still holds**: none of the new fields is provably the old one except `tag`, `status` and (when the names agree) `name`. `region` has no old field: an old `label:region` was set from the exec arguments of an EKS or GKE credential command, and the new `region` is read from the cluster ARN, the server host, a GKE context name or those arguments, so they are not the same fact.

*Rejected*: replaying the old rule on the person's connections and importing it when both UIs agree today. It needs the old `detectProvider`, the old label keys and the old `enrichConnection` copied into the plugin, and a mistake in the copy would widen a folder without a sign.

### 4.4 Saved views

A view is imported only when **nothing that changes which connections it shows is dropped out of sight**. Such a dimension is translated exactly, or (the search) carried as the text the person typed, which the new page shows in its search box and the person can read and edit; a filter that would have to be dropped refuses the view. A presentation-only dimension is mapped or dropped and counted as a loss. A view named "EKS attention" that silently lost its filter would lie, so it is refused instead (the plan's §5.3 said "dropped and reported"; see §8).

| Old member | New member of `views.v1` | Class |
|---|---|---|
| `name` | `name` | exact (`cleaned`, 1 to 80, unique without case) |
| `scope`: `all` | none | exact |
| `scope`: `recent`, `favorites`, `connected` | `state`: `recent`, `pinned`, `connected` | exact |
| `scope`: `group:<id>` | `folder`: the new folder's id | exact when that folder was imported (this run or an earlier one: the record maps it); else the view is refused |
| `query` with no `:` and no `"` | `search`, as typed | **with loss**: the two read different text, so the matches can differ both ways. The new search reads the name, the description line, why the last start failed, the tags and the note; the old one read the names, the id, the description, the provider, the tags, every label and every data value |
| `query` with a keyed term (`provider:eks`) or a quote | none | refused: the key words and the matching differ |
| `filters.status` = `['connected']` | `state: connected` | exact when the scope is `all` or `connected`; with another scope the two cannot be one `state`: refused. `['disconnected']` has no equivalent ("Needs attention" is not "not connected"): refused. Both: no filter |
| `filters.providers`, `environments`, `tags`, `labels` | none | refused: provider and platform differ (§4.3), there is no environment, a `tag:` token is "contains" and the old filter was equality, there is no label field |
| `viewMode` `grid`; `list`, `debug` | `presentation: cards`; the table | with loss: the debug table is gone |
| `sortBy` `name`, `status` with `sortDirection` | `sort: <column>:ascending \| descending` | exact; any other key is dropped (presentation only) |
| `groupBy` | none | dropped (presentation only) |

The member values are produced by the route's own `paramsOf` (`place.ts`), so a view opens exactly as one saved in the new UI does. A member over 128 characters refuses the view (`VIEW_LIMITS.value`).

### 4.5 Merge rules: what is already there wins

| Document | Rule |
|---|---|
| pins | union. Existing pins keep their place; the imported ones follow in the old order; one already pinned is skipped |
| folders | by name, without regard to case: **the existing folder wins**; the old one is not imported and its members are not added to the existing one (listed: "You already have a folder with this name"). A new folder is appended after the existing ones, in the old order |
| tags, note, colour | per connection and per field, **fill if absent**: tags only when the connection has none, note only when it has none, colour only when it has none. A field that exists is kept and the old value is listed |
| recent | union by key; an entry already there stays; the log keeps the newest 100 (its own rule) |
| views | by name, without regard to case: the existing view wins |
| display name | not sent when the connection is not at its default name (§4.7) |
| the Connections card's collapse | not imported (§4.1) |

### 4.6 Limits: what is left out

Old data has no limits, so each new limit is a real case. **Rule: in the old order, whole items; the first item that does not fit, and every later one of its kind, is left out and listed.** Nothing is cut.

| Limit (new) | What is left out |
|---|---|
| 1,024 pins (`LIMITS.pins`), counting the existing ones | the pins past it |
| 32 folders (`FOLDER_LIMITS.folders`), counting the existing ones | the folders past it, with their members |
| 1,024 memberships in all folders (`FOLDER_LIMITS.members`) | the first folder that would pass it, and the later ones |
| 8 rules of 1 to 64 characters in a folder | all the rules of that folder (§4.3) |
| 16 tags of 1 to 64 characters; 1,024 connections with an entry (`IDENTITY_LIMITS`) | the tags past 16 (listed); a tag over 64; the entries past 1,024 |
| a note of 512 characters | that note |
| 32 views, a name of 80, a member of 128 (`VIEW_LIMITS`) | the views past 32; a view with a longer member |
| 100 recent entries (`RECENT_LIMITS`) | the oldest, as the log does |
| a key of at most 96 bytes (`LIMITS.key`) | cannot happen for a new key (at most 59 characters, `connid`) |
| the record's old id of at most 256 bytes (§4.7) | an item whose old id is longer (an EKS ARN is at most about 150) |
| the host's 512 KiB per value | the whole key is refused with the document's own sentence and nothing is written; the other keys go on |

### 4.7 The record, `migration.v1`

The key the plan reserved. It follows the rule of `schema.ts` ("one key for good"; `version` counts breaking changes only; additive inside version 1; reading is shape and writing is limits; unknown members are carried; every edit is a field-level, idempotent operation through `changeIn`, the only place that swaps).

```json
{ "version": 1,
  "declined": true,
  "at": 1764600000000,
  "imported": {
    "connections": { "prod-use1": ["pin", "tags", "note", "color", "recent", "name"], "kind-dev": ["pin"] },
    "folders": { "7c1e9a40-3b52-4d7e-9c21-5a0f8e61b2d4": "3fa91c0d2b7e4a65c18d90ab" },
    "views": ["l2"] } }
```

- `declined`: the person pressed "Do not ask again". `at`: when the last import finished. `imported`: **what has been added, by the OLD id; an item in it is never added again**, so a connection, folder or view the person removes after the import does not come back with **Import again**. `folders` maps an old folder id to the new one, which a view that names the folder needs in a later run. Nothing in it is text the person wrote: only ids.
- Reading: `readRecordDocument(value, 'imported', 1)`; a later version or a wrong shape is `unreadable`: the offer is not made, nothing is written, and the key joins `reset.ts` (three lines) with the other documents.
- Writer limits: 256 KiB; an old id over 256 bytes of JSON text is left out and listed. Typical size: 100 connections, under 15 KB; 1,024 connections with all six marks and ids of 60 bytes, about 115 KB (the test derives it, as `schema.test.ts` does for the pins). Keys are used with `Object.hasOwn` and never assigned on a plain object (an old id can be `__proto__`).
- README key table, one row: `migration.v1` | what the import brought across, by old id, and whether the person declined | the writer's cap 256 KiB; ids of at most 256 bytes | derived in `migration.test.ts` | import record.

### 4.8 The flow

Never automatic. The importer **reads** the previous keys on its own (a read changes nothing) and **writes** only after the person has seen the preview and pressed Import.

1. **When the offer is made.** The host has `pluginData`; the plugin's connection list has answered; `organization.v1`, `folders.v1`, `identities.v1`, `recent.v1`, `views.v1` and `migration.v1` have all answered (an `error` phase makes no offer); `migration.v1` is readable, has no `declined` and no `at`; and the plan has at least one thing to add. The plan's trigger "`organization.v1` is absent" is dropped: the README notes it is false after the first pin. Cost while undecided: six small reads per window (the keys of §2 except the two images and templates); after a decision: none, until the sheet is opened.
2. **The offer** is a `Notice` (tone `info`) at the top of Home and of the Connections page: title "Import from the previous version"; text "12 pins, 3 folders and the tags of 9 connections from the previous version can be brought here. Nothing in the previous version is changed." (numbers only; nothing the person wrote). Actions: **Review…**, **Not now**, **Do not ask again**.
3. **Not now** hides the notice for this window until it is loaded again; nothing is written. **Do not ask again** writes `declined`.
4. **The preview** is a `Sheet`, "Import from the previous version". A line at the top: "Nothing in the previous version is changed or deleted. What you already have here is kept as it is." Then:
   - **Will be added**: one line per kind with its count, and under a `Disclosure` the list (connection names as the page says them; folder and view names). Capped at 100 rows with "and N more"; the count is always exact.
   - **Cannot be imported**: every item, grouped by reason (no such connection; found in two kubeconfigs; rules not imported, with each rule; view not imported, with why; over a limit; already exists, kept yours; image left out as a count). Capped the same way; the counts are exact.
   - **Not imported, by design**: Prometheus and node-shell settings, debug templates, folder and avatar images, table columns and sort.
   - Footer: **Import** (the primary action) and **Cancel**.
5. **Import** runs §4.9 and the sheet shows the result in place of the sections: what was added and what was not, with the same reasons. **Import again** is offered while something can be imported now (a context that is back, a limit that has room). Opening the sheet later is the **Import from the previous version…** item in the Connections header menu, which stays after a decision (a person who declined can still import) and is absent when no old key has anything in it.
6. No notice after the import. The result in the sheet and the menu item are the one place to look (open question 8).

### 4.9 Doing it: per-key, idempotent, restartable

- **Order**: identities, pins, recent, folders, views, names. Identities go first so that a folder's `tag` rule can match; views follow folders (they name a folder's new id); renames go last because they are the only step that is not a swap.
- **One operation per document**, each a pure function of the document as the host holds it **now**, written by compare-and-swap through `changeIn` (a lost race is applied again to what won, at most four more times): `pinAll(keys)` (`schema.ts`), `addIdentities(entries)`, `addRecent(entries)`, `addFolders(folders)`, `addViews(views)`. Each skips what is there (§4.5), stops at its limit (§4.6) and returns the document itself when nothing is to be added, so **a second run writes nothing**. They join each module's `operations`, so the round-trip test over a document full of unknown members covers them. Twelve hundred pins are one write, not twelve hundred.
- **After each document is written**, one `changeIn` on `migration.v1` records the items just added (`imported`), so the record says, kind by kind, what is done and a retry completes only the rest. A document that was refused or unreadable records nothing and the run says why. The last write sets `at`.
- **Failure in the middle**: each key is whole (a swap is atomic: a temporary file renamed), so a run that stops after two documents leaves those two complete and the others as they were. A retry (**Import again**, or the same Import in another window) plans again: the recorded items are skipped, the rest is added. If the process stops between a document and its record, the retry meets items that are already there and says "kept yours" for them, because a folder's name and a connection's fields are what it merges by: nothing is added twice. The only thing that can happen is that a person who removed such an item in that window sees it again.
- **Two windows** pressing Import together end with each item once.
- **Renames** (LK16e) call the host's `rename(key, name)` one at a time, only when the host has it, only when `Connection.name === data.context` (the connection has its default name: the host sends `name` alone, with no source name and no `renamed` flag, LK14's gap, so a different name cannot be told from a name the person gave), and not for an EKS ARN context (its name is the cluster's, so the test cannot pass: listed with "Name it in Edit name and tags"). A refusal is listed with the host's sentence. Each success is recorded.

### 4.10 Privacy

- The previous keys are read in the plugin's own page, held in the store's memory and put on screen in the preview, in the person's own window. Nothing is logged, given to an extension point or put in a fact that a contributor reads: the privacy test of LK14 (it plants a name and looks in the contributor's facts, every console call and the saved documents) is extended with a planted folder name, tag, note, view name and context name, and also reads the record.
- **`migration.v1` holds old ids only**: no name, note, tag, folder name or view name.
- The sentences of every failure are fixed text with counts, never an item.
- No `console` call in the importer at all.

### 4.11 Tests (lean: one per behaviour, at most 1.5 times the product)

Identity: one match, none, two (applied to neither); an id `__proto__`. Rules: each row of the table above in one table-driven test, the all-or-nothing policy (one refused rule removes the rest), the names-agree check. Views: exact, refused. Merge: existing wins, per kind. Limits: first that does not fit and the later ones are left out, whole items. Idempotence: the second run writes nothing (no `swap`). Restart: one key refused, the others complete, the retry completes it. Read-only: `swap` on a previous key fails the test. Privacy: planted strings. The negative controls are the ones that matter: an ambiguous id applied, a rule dropped singly (widening), an old key written, an existing field overwritten. Each is a mutant that must fail a test.

## 5. Size and slices

Product lines, a non-blank non-comment line in this repository's dense style; estimates, plus or minus a third. **The plan's "about 260 lines" is for the mapper alone; with the preview, the record, the merges and the rules it is about 1,100.**

| Part | File | Lines |
|---|---|---|
| the record `migration.v1` (shape, admission, operations, hook) | `organization/migration.ts` | 110 |
| the previous keys, read only, and identity matching | `organization/legacy.ts` | 120 |
| planner: pins, tags, notes, colours, recent | `organization/import.ts` | 100 |
| planner: folders, rules, colour and icon tables | | 150 |
| planner: views | | 90 |
| planner: names | | 40 |
| the five operations in their documents | `schema.ts`, `identities.ts`, `recent.ts`, `folders.ts`, `views.ts` | 135 |
| the run: order, record, retry | `organization/import.ts` | 70 |
| UI: the offer, the sheet, the hook, the menu item | `organization/ImportSheet.tsx`, `hooks.ts`, `home.tsx`, `list.tsx` | 230 |
| README row, `reset.ts` | | 10 |
| **Total** | | **about 1,055** (1,100 with glue) |

Slices of at most 300 lines, each releasable on its own, each a vertical slice through the same flow (a later kind adds its reader, mapper, operation and sheet lines):

| Slice | Delivers | Product lines |
|---|---|---|
| **LK16a** | The whole flow with **pins**: `migration.v1`, the read-only reader of `cluster_favorites`, identity matching (none, one, two), the offer, the preview with its two lists, Import, Not now, Do not ask again, the menu item, Import again, a second run that writes nothing | about 290 |
| LK16b | Tags, notes, avatar colours, recent connections | about 240 |
| LK16c | Folders: name, members, colour, icon, collapse, the closed set of rules, the "rules not imported" lines | about 290 |
| LK16d | Saved views | about 200 |
| LK16e | Display names through `rename` | about 90 |

**What LK16a delivers alone**: on a real host with `cluster_favorites` in the data directory, the person is offered the import, sees which pins will come across and which cannot and why (a context that is gone, a context in two kubeconfigs), imports them, and a second Import adds nothing; the old file is byte-identical afterwards. It proves the three things that carry the other slices: the host lets the new UI read the previous keys, the id matching refuses what it must, and the record makes a second run safe. If it runs over, the preview's detail lists (the `Disclosure` rows) move to LK16b.

**Exit test of each slice** (real host, server mode, Chromium and WebKit, a private HOME and port, the previous keys seeded under `.omniview-feature-ui-next/plugins/kubernetes/data/` as `/tmp/lk12/lib.mjs` `seed()` seeds the new ones, native window not run). For LK16a: twelve contexts of the LK12 kubeconfig plus a second kubeconfig that defines `prod-use1` again (the `kubeconfigs` setting), `cluster_favorites` of four ids (one matches, one is in two files, one is gone, one more matches). Expect: the notice; the sheet lists two pins to add and two that cannot, with their reasons; Import: the two lead Home, a second window shows them with no reload; the old file's SHA-256 is the same before and after; a second Import writes nothing (the file of `organization.v1` is untouched); after a reload the notice is gone and the menu item is there. Audit: only the expected 422 `StartConnection`; a WebKit page error on the runtime endpoint only inside a reload the script made. Showcase screenshots, 1440 by 900, at most four views per engine, to `~/Notes/omniview/landing-shots/`.

**Overlap with LK17** (environment): LK16b adds one operation to `identities.ts` and one row to the README key table; whichever lands second rebases.

## 6. Open questions for the owner, with a recommendation

| # | Question | Recommendation |
|---|---|---|
| 1 | The plan says the import "runs with no prompt (A28)". This assignment says an offer with a preview. | **An offer**, as designed: it merges into data the person may already have, and a preview is the only place a refusal can be explained. One click opens it. |
| 2 | Rules: refuse every rule that is not provably the same, and drop all rules of the folder (§4.3), or approximate `provider` as `platform` and show the new match count? | **Refuse.** The two derivations differ in both directions and the importer cannot prove otherwise. The preview names each rule left out and the folder keeps its manual members. |
| 3 | Views: refuse a view with a filter that does not translate (§4.4), or import it without the filter and report it (the plan)? | **Refuse.** A view named for its filter that silently lacks it is worse than one the person makes again. |
| 4 | Merge: the existing folder or view with the same name wins and the old one is left out (§4.5), or the old members are added to it? | **The existing one wins.** It adds nothing to what the person made. |
| 5 | Display names: import only when `Connection.name === data.context`, or wait for a `sourceName` on `ConnectionV1`? | **Ship the conditional rule as the last slice**, and ask the host for `sourceName?` (LK14 already did). Without it, EKS ARN contexts are always listed. It can be dropped without touching the rest. |
| 6 | Colours and icons: nearest match for four colours and two icons (§4.1), or only exact names? | **Nearest, shown in the preview.** It is cosmetic and the person sees it before it happens. |
| 7 | "Not now" lasts until the window is loaded again; "Do not ask again" is saved; the menu item stays after both. | **Confirm.** |
| 8 | A notice after the import when items were left out? | **No.** The sheet's result and the menu item are enough; a notice that stays is a nag. |
| 9 | The previous keys are never deleted and there is no "clean up" in the new UI. | **Confirm.** The old UI keeps working on its data; a clean-up needs its own question once the old UI is gone. |
| 10 | Five slices, about 1,100 lines, against the plan's one of 260. | **Accept.** The line count is the cost of the preview, the record and the refusals; the first slice is a complete, shippable import of pins. |

## 7. Evidence, and what was not verified

- **Run**: a real host (`bin/Omniview-server` of `lk-host3`, server mode, `WAILS_SERVER_PORT=19431`, a private HOME under `/tmp/lk16scout/work`, stopped afterwards), the fixture of §1 seeded in the data directory, and `GetSnapshot` and `Keys` of the data service called through `/wails/runtime` (table in §2). `Keys` listed the eight previous keys. The probe script is `/tmp/lk16scout/probe.mjs` (not committed).
- **Run**: the new key of §1.1 recomputed in Python and matched to the Go test vector.
- **Read, not run**: every statement about the previous UI's code, the host's accessor and the new documents; line numbers are those of the trees named at the top.
- **Not verified**: the accessor itself in a page (the probe calls the service method that the accessor's `ask` calls); a native window, Windows and Linux; the feature channel's "Copy my data" path; the origin of `localStorage` between the two UIs of one native app; that the old UI's data of a person on v0.21.2 is the shape of the fixture (the types are stable since the first commit, but no real profile was read: none was touched).

## 8. What this note changes in the plan

1. §5.3 "runs with no prompt (A28)" becomes an offer with a preview (question 1).
2. §5.3 "a view's filters with no new equivalent are dropped and reported" becomes "the view is refused" (question 3). The rule "an unsupported rule removes all rules of its folder" is kept (§4.3).
3. §5.3's targets `home.sections` and `identities` inside `organization.v1` are superseded by what was built: `identities.v1`, a folder's own `collapsed`, and the order of the folders (§4.1).
4. §4.5 "LK16 · About 260 lines" becomes five slices and about 1,100 lines (§5); `migration.v1` has the shape of §4.7.
