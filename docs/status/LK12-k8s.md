# LK12-k8s: the columns of the Connections table (`table.v1`, a Columns picker, Reset table layout)

Branch `landing/lk12-columns`, cut from `feature/ui-next` at e2af1293 (LK13) and rebased onto 86b9455d (LKP, one platform and region) before the gates. UI only; Go untouched. Host: the read-only worktree `lk-host3` at 8280a0d67 (`ui/vendor/HOST_COMMIT`).

## What it is

- **Columns** (the mock's `connectionColumns`, `k8s-connections.js:836-858`): Connection (always), Status, Kubernetes and Region start shown, then the buttons (always). The person may also show **Platform, Pinned, Tags, Folders and Last opened**, and hide Status, Kubernetes and Region. Each is drawn from what the row already knows: the platform is `statedOf` (the row's value, as the facets say it), Tags and Folders (by hand and by rule, as `rowsOf` derives them) say the first item and a muted `+N` with every item in the tip and for a screen reader, Last opened is the kit's compact age with the UTC instant as its tip, none is the kit's dash named for it (`No tags`, `Never opened`). Header names are the columns' names; no new sort (`place.ts` still sorts Connection and Status).
- **Chooser**: the kit's `ValuePicker` labelled `Columns`, last in the toolbar's end group after Table | Cards (the mock's place), the table only. The connection and the buttons are not offered. **Reset table layout** is in the header overflow while the layout is not the default; of a document that cannot be read, `Reset table layout…` (the shared dialog of `reset.ts`, name `table layout`) swaps an empty one.
- **The column the table is sorted by is always drawn** (its option says `The table is sorted by it.`; a hidden choice takes effect once the sort moves). Observed on the real host: hiding Status under a Status sort left the rows in status order until the next change of rows, because the kit's sort names a column the table no longer has.
- **Home** keeps the mock's five columns whatever is chosen (the mock's home list has no choice of columns). A **saved view does not capture columns** (the mock's lens does not either: `k8s-organization.js:262-265`); applying one keeps the person's columns.

## `table.v1`

`{ "version": 1, "columns": [{ "id": "tags", "hidden": false }, { "id": "region", "hidden": true }] }`. An entry is the person's choice for one column; a column with no entry has its default and its place in the table's own order (never the order of the entries), so a column a later build adds appears as that build says. An entry for an id this build does not have, an entry that is no choice, and every member this build does not know (a later `width`) are carried as they were; the first entry of an id counts. Reading is shape (a later `version`, or a `columns` that is no list, is unreadable and never written over), writing is the one engine `changeIn` (`organization/table.ts` is a `Kind`), `setHidden` and `forget` are field-level and idempotent. Limits: none of its own; the writer adds one entry for each column this build offers (8), **at most 275 bytes** (`table.test.ts` holds it under 300), against the host's 512 KiB refusal. Without `pluginData` the chooser works for the page's lifetime (a `useState`). While the first read is on its way the table is not drawn (no default layout first: checked on the real host). README: key row, paragraph, file rows.

## What the kit gave and what is built

Kit: the `columns` prop (the caller's list is the visibility and the order, `DataTable/types.ts:83`), the width plan (`TableFit`, sideways scroll with the connection pinned), `WorkspaceToolbar` `end`, `ValuePicker` (search, check marks, stays open, `disabledReason`), `MissingValue`, the tip host. Built: `table.v1` and its hook, `allColumns` (the catalog and each column's default), `layoutOf`, the `Many` cell, the reset item. No second table-state mechanism.

**Gaps** (host `packages/kit/src`): no table state for visibility, order or user widths (`components/DataTable/useRowModel.ts:6-7`: "the caller owns … what is shown, the planner owns widths"; `types.ts:42` `width` is declared, fixed columns only) so there is no order, width or pin to choose here; a sort by a column that is not in `columns` is not recomputed (`useRowModel.ts:46,49`, `table/adaptiveSortedRowModel.ts:46`); `WorkspaceToolbar.tsx:10` names "the Columns chooser" but the kit ships none (`WorkspaceToolbar.examples.tsx:11` is a plain button); `ValuePicker.tsx:70` says `N selected`, never its label, and has no footer for a Reset command.

## Differences from the mock

| | Mock | Here |
|---|---|---|
| chooser | a `Columns` button (glyph) opening tabs Fields / Labels / Annotations / Selected, search, group Select and Clear, pin, move up and down, remove, `Reset Columns`, `Reset Widths`, `Done` (`core.js:2044-2074`) | the kit's multi-select picker: trigger `N selected` (tip `Columns`), search, check marks; Reset in the header overflow |
| scope | for each tab (`k8s-connections.js:54,861,1145`) | one page preference in `table.v1` (plan §5.1) |
| order, widths, pin | yes | none (kit gap) |
| offered columns | about 20 (nodes, environment, account, ID, cluster, user, kubeconfig, API server, default namespace, project, subscription, cloud provider, auth method, labels) | the eight the row knows; the others need a fact the row does not have |
| Last opened | `2026-11-13 09:00 UTC · 3 days ago` | `3d` with the instant as its tip |
| several items | first item and a `+N` that opens a hover card | first item and `+N`, all in the tip (the kit's hover card is the host's) |
| sorted column | can be hidden (the mock sorts in its model) | always drawn |

## Size

Product (vs 86b9455d, `ui/src`, README apart): **180 lines of code, 30 of comment (210 in all)**, 30 blank: `table.ts` (new, 102), `collection.tsx` 27, `list.tsx` 40, `parts.tsx` 20, `landing.module.css` 15, `reset.ts` 3, `FolderDialogs.tsx` 1, `schema.ts` 2 (comment). Tests: **195 lines of code, 6 of comment (0.96×)**: 4 tests in `table.test.ts` (new) and 7 in a new describe of `pages.test.tsx` (which also gives the test world a `table.v1` store). The shared Reset sentence said `your X are lost`; with the singular `table layout` it now says `what it held is lost`.

## Verification

- **Gates** at the head: `pnpm run lint` (clean), `pnpm run build`, `pnpm test` (**5,295 tests**, 149 files), `pnpm run test:scripts` (44 of 44), `go build ./...`, `go vet ./...`, `go test ./... -count=1` with `GOWORK=off GOTOOLCHAIN=local`.
- **Mutants** (a scratch copy, one exact-string change at a time, `src/landing`; `/tmp/lk12/mutants.mjs`): **35 applied, 35 killed, 0 survived** (the entry writer and reader, forget, the defaults, the sorted column, the first-paint wait, the picker on cards, the told failure, the reset item and its sentence, the cells, the count, the tip, the dash, the registration in `reset.ts`, the home page's default set).
- **Real runs** (2026-12-01, Chromium and WebKit, headless, 1440×900 and 1280×800, server mode, macOS arm64; **native window not run**): `bin/Omniview-server` of lk-host3 via `scripts/ui-next-pods/host.sh`, private HOMEs and ports 48870 and 48880; this head's `assets/` on the LK13 plugin binary (no Go changed); a kind cluster (`lk12`, v1.34.0, deleted after) under three contexts and nine that cannot connect; tags on five (one with five), a folder by hand and one by a rule, a pin, saved view, `kind-lk12` opened for real. **71 of 71 checks in each engine**: the defaults and the picker's eight options; Tags and Folders shown, Region hidden (`table.v1` is exactly the three entries); a reload keeps it and never draws the default first; a second page follows in both directions with no reload; Reset table layout restores the defaults in both pages (`{version: 1, columns: []}`); all columns at 1280×800 scroll sideways (wheel too), the name stays in view and the buttons are reachable at the end; a saved view applied keeps the columns and a view saved with them holds none; the sorted column stays drawn and hides once the sort moves; the host's landing check holds on Home and on the page with its columns changed; a later-version layout: one sentence, the picker unavailable, `Reset table layout…` swaps an empty one; a file that is not JSON: default layout, a choice is told and not saved, and works once the file reads; a planted tag is in `identities.v1.json` and in no other file or console line.
- **Audit**: one 422 `servicewrapper.StartConnection` (`omniview:connection/failed`, `staging-use1`, expected) in each engine, **and two 422 `data.GetSnapshot` for `table.v1` ("invalid character 'n' …")**, which the run's own probe makes by planting a non-JSON file (not expected otherwise). No page error; console: the Wails banner and, in Chromium, `custom.js net::ERR_ABORTED`.

Showcase (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, 4 each): `2026-12-01_LK12_<what>-<engine>.png` for `connections-columns-picker-open-three-start-shown`, `connections-tags-and-folders-shown-region-hidden`, `connections-saved-view-applied-keeps-the-columns`, `connections-table-layout-of-a-newer-version-sentence-and-reset`.

## Not verified

The native window, Windows and Linux; a keyboard-only pass of the popup beyond the kit's own tests; an input method; a column wider than the screen with very long tag or folder names (clipped by the cell, not measured); touch. At 1280×800 with every column the buttons are past the edge until the table is scrolled (the kit at this vendor point has no edge cue; LH7's fix is a later kit).
