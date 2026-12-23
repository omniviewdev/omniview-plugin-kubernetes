# Cluster explorer

Searching, grouping and organizing clusters.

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

## Actual IDE evidence

![Actual cluster explorer at the approved mock's 1440×900 CSS viewport](images/cluster-explorer-parity/after-overview-matched-mock-dark-1440.png)

![Actual manual and automatic folder membership with a custom icon](images/cluster-explorer-parity/after-folder-manual-and-auto-dark-1568.png)

These are unmodified captures from the running development IDE, not mockups or packaged-desktop screenshots. The mock-matched capture uses 1440×900 CSS pixels at 1.25 device scale, producing the original mock's 1800×1125 image dimensions. The owned fixture exposes a real Kubernetes v1.36.2 API and etcd with four namespaces, zero Nodes, and no scheduler. All 26 context aliases point to that one fixture; cloud-like names and configured provider hints do not prove a cloud fleet, production ownership, workload health, or cloud connectivity.

The [parity evidence index](images/cluster-explorer-parity/index.json) links the approved mocks, historical before capture, current Cards/Table/Debug views, all nine native palettes, responsive/text-scaling extremes, search completion, explicit Preview, folder editing and custom icons, saved lenses, and actual API access. The measured matrix covers nine themes, five text scales, both densities, and 360/768/1063/1568-pixel widths. Keyboard navigation, direct opening, folder rules/manual membership, icon reuse/removal, lens management, and restart persistence were exercised. Native OS window and file/color-dialog rendering were not proved.

The published Kubernetes plugin 0.19.1 requires Omniview 0.32.1 or newer, runtime/Vite 0.32.1, Base UI 0.17.0, and Editors 6.2.2. This cohort includes shared in-flow Card actions, outline status indicators, compact in-picker upload metadata, and correctly layered rule dropdowns. Upgrade the desktop before installing the plugin; runtime packages with a Base UI `~0.16.0` peer are incompatible with this cohort even if local source links resolve imports.

Kubernetes 0.20.0 requires Omniview 0.35.0 or newer, runtime/Vite 0.35.0, Base UI 0.17.2, and Editors 6.2.4. Upgrade the desktop before installing this plugin. This cohort includes `useTableMetricObservation`, per-cell loading, and the shared renderer improvements; npm publication alone does not update an installed desktop. The experimental per-cell subscription was removed because it forced an extra synchronous React commit. The published 0.19.1 compatibility notice above does not apply to 0.20.0. See the [0.20.0 release notes](releases/0.20.0.md) for measured gains, tradeoffs, and remaining frame stalls. Publish and verify the compatible desktop and npm cohort before distributing this plugin.

Container log requests with an explicit `SinceTime` use that timestamp instead
of `SinceSeconds`. Kubernetes accepts only one time filter per log request.

Standalone release 0.15.1 used SDK 0.14.6 for completed-source handling with stock grpc-go. Historical live explorer evidence used SDK `6ce85c8b42cab1547396217510196b29e63ffe55`; it does not establish evidence for this candidate or the integrated activity release.

Standalone release 0.16.0 packaging uses published SDK `v0.15.0` and the SDK-compatible grpc-go fork for activity streams and completed-source handling.

This source candidate pins SDK `v0.15.0` (`427ef1da1f1d`),
including completed-source handling and the C04 source-session wire contract.
It replaces grpc-go with the scoped Omniview fork required by source sessions.
