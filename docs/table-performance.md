# Table and event performance

Design and measurements.

Informer updates with the same nonempty resource version and the same UID, name,
namespace, API version, and kind now stop before JSON encoding and watch delivery.
Changed or empty versions and identity replacements still emit updates. Initial
ADD replay remains intact.

Resource tables discover label and annotation columns from their existing
unfiltered resource result, without another resource subscription. Existing
per-resource storage keys remain shared across connections. New keys start
unselected; updates with no new keys preserve selection state and write nothing
to localStorage. Combined table columns retain their reference until inputs change.

Column discovery reads each retained row body once. A source view keeps the immutable
body of every unchanged record, so a sparse update reads only the bodies it brings
while every row, offscreen rows included, still contributes its keys; keys are only
ever added. Toolbar value filters (the Pod table's node and controller, for example)
take their options from the same complete, unfiltered collection, one pass per update,
and keep the same option arrays while their members are unchanged, so a status-only
update leaves the toolbar nothing to render. An option leaves with the last row that
has it. Cells whose renderers read only their row's data (select, name, namespace,
age and actions, the audited Pod columns, label and annotation columns, and metric
columns) declare `dataTableCellDependencies: 'data'`, so the base-ui virtual body keeps
them through selection, sort, filter and search changes; the select and namespace
cells follow their own state through table subscriptions. The row action trigger
reads no collection snapshot: only the open menu resolves its row's record. One scope
per table reads the host's drawer and activity contexts once and hands rows stable
forwarding actions, so rows and link chips do not render again when the drawer opens
or an activity arrives; a chip outside a table opens a scope of its own. Namespace
cells keep a native copy button reachable by keyboard, but defer its glyph and the
filter subscription until pointer entry or keyboard focus. Reserved width prevents
text movement. Copy failures show feedback and remain retryable. Metric cells share
one table observation (see `docs/native-metrics.md`).

Resource tables opt into shared immutable-row sorting with `meta.dataTableImmutableRows`.
Row bodies stay read-only, and accessors for cached built-in text sorts must be pure.
Nonsort updates retain the existing order while returning rows from the current model.
The changing admitted-record map wraps only the active row menu, not the virtualized row
tree. An open menu still loses its actions when its record leaves the collection.

The fixed-height viewport keeps at least 32 rows of overscan on each side. Compared with the
previous 24, this adds 240 pixels of buffer in each direction at the 30-pixel row
height without mounting the collection. Overscan is a finite buffer, not a
substitute for bounding main-thread work.

The renderer sprint ([#459](https://github.com/omniviewdev/omniview/issues/459),
[#465](https://github.com/omniviewdev/omniview/issues/465)) measures the combined
runtime, shared-table and plugin changes with a local, complete 5,000-Pod fixture.
Individual gains are not isolated, CPU slowdown is not M1 certification, and
contended-host frame timings are not acceptance evidence.

Dashboard events now render a measured, overscanned viewport rather than mounting
every event. Filtering, search, warning counts, ordering, and object links still
cover the full event collection. The overview owns its Pod subscription and passes
its namespace-filtered result to the Pod summary card, avoiding duplicate live
event delivery and cache application. Initial List calls were already query-deduplicated.
Namespace scope changes reset the event viewport to its newest entries; live
updates preserve the current viewport. CI also runs age-clock tests explicitly
under `America/New_York` to enforce DST boundary coverage.

Age cells share one visibility-aware scheduler per renderer package. They preserve
second/minute/day formatting, stop while the document is hidden, refresh on resume,
and remove the final timer and visibility listener on unmount. Pod metrics acquire
only when CPU or memory columns are visible in a visible document. Persisted column
visibility applies before the observer mounts; pausing the observer does not
remount table rows or discard selection, filtering, focus, or scroll. Dashboard
metric consumers also pause while the document is hidden.
Pod and Node tables discover current-value metric columns from the admitted source
catalog. Custom columns start hidden and appear in the column picker without a
Kubernetes plugin rebuild. Visible metric columns contribute to one shared host
observation over mounted rows; cells never fetch. Catalog and observation use the
same durable source choice, including explicit native or external selection.
The single visible clock also checks wall-clock and time-zone changes once per
second, refreshing old labels after clock corrections without formatting them
on ordinary young-cell ticks.

Synthetic provider measurements for 300 representative pods: unchanged replay
0.054 ms, zero encoded bytes and allocations; changed updates 7.442 ms,
1,453,200 encoded bytes and approximately 6.63 MB allocations. These are different
workloads on the new handler, not a native before/after CPU comparison. Warm
informer List still serializes complete objects: 300 pods took 8.132 ms and
1,452,900 bytes; 3,000 took 75.024 ms and 14,529,000 bytes with fake clients.

These changes reduce provable event and storage work. They do not establish a
reduction in the reported 53.5% Graphics and Media / 35.6% WebContent CPU on a
300-pod connection. Native acceptance requires matched cluster, viewport, event
rate, warmup, and repeated dashboard/table/hidden-view captures.

Remaining work includes generalized single-owner ingestion, bounded transport,
projected resource representations, and source paging with complete query
membership and sorting. Event virtualization bounds mounted DOM, not event
acquisition, deduplication, or sorting. Do not truncate results or remove initial
ADD replay without proving List/watch handoff correctness. The
[performance tracker](https://github.com/omniviewdev/omniview/issues/212) links
agent-ready work, measured receipts, and SDK-v2 carry-forward requirements.
[FreeLens watch ownership](https://github.com/freelensapp/freelens/blob/0c8f34ac6c5fe6546e25c7591abe335c8ca2b689/packages/core/src/renderer/kube-watch-api/kube-watch-api.ts#L107-L196)
and its [virtual list](https://github.com/freelensapp/freelens/blob/0c8f34ac6c5fe6546e25c7591abe335c8ca2b689/packages/core/src/renderer/components/virtual-list/virtual-list.tsx#L46-L123)
provide source references, not measured performance parity.

Regression checks:

```bash
cd ui
pnpm exec vitest run src/components/tables/ColumnFilter/useDynamicResourceColumns.test.tsx
pnpm exec vitest run src/utils/ageClock.test.tsx src/components/kubernetes/table/shared/TableMetrics.test.tsx src/components/shared/table/ResourceTable/index.test.tsx
pnpm exec vitest run src/components/shared/table src/components/shared/ResourceLinkChip.test.tsx src/components/kubernetes/table/shared/cells src/components/kubernetes/table/shared/columns
AGE_CLOCK_BENCH=1 pnpm exec vitest run src/components/kubernetes/table/shared/cells/AgeCell.benchmark.test.tsx --silent=false --reporter=verbose
cd ..
GOWORK=off GOFLAGS= go test ./pkg/plugin/resource/resourcers -count=1
GOWORK=off GOFLAGS= go test ./pkg/plugin/resource/resourcers -run '^$' -bench 'Benchmark(MakeEventHandler|Base_ListRepresentativePods)' -benchmem
```

The hook regression includes a zero-storage-write smoke check for unchanged keys
and empty results. Release 0.8.1 consumes the published runtime 0.9.1 reducer fix
through the `~0.9.1` dependency range and its matching pnpm lock entry.

The opt-in age benchmark mounts 300 and 3,000 real cells with controlled time;
its counters are not native CPU measurements. `AGE_CLOCK_BASELINE=1` requires
preserved pre-change cell source and asserts its old timer behavior, so it cannot
silently label the current implementation as the baseline. Storybook
`Dashboard/EventsTable` fixtures `Viewport300`, `Viewport3000`, and `Viewport30000`
exercise bounded mounting, final-item search, keyboard scrolling, varying row
heights, resizing, reordering, loading, and empty transitions.
