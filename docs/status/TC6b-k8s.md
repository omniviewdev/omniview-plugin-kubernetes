# TC6b-k8s: the columns of the plugin's custom pages (the discovered kinds, the Connections table), on the host's store

Branch `discovered-columns`, cut from `feature/ui-next` at 0960e789 (#395). UI only; Go untouched. Host: omniview#1127 (`CustomPageContextV1.columns`, TC6b), vendored at its head d568c7d3a (`ui/vendor/HOST_COMMIT`); it needs a re-vendor at the merge commit of the host PR. The kit pack of that commit holds the glyphs of the resource pages (omniview#1124), so ClusterRole leaves the generic tile for `badge-check` (the guard of `kinds/index.test.ts` went red, then the kind's tile).

## Why these pages are custom, and why that decides the route

- **The discovered kinds** (`discovered/page.tsx`) have been a custom page since the first commit (#346): ONE page id, `custom-resource`, for every CRD, with the type in `route.params.type`, and the same Body draws the list and the page of one object (`params.name`). A list page cannot be that: the host tells a list's hook no route parameters (`ListData` passes `NO_PARAMS`), its definition and its `resourceType` are static, and the layout scope is one for each page id; the contribution's pages are fixed when the bundle loads, so a page for each CRD cannot be registered either.
- **The connections landing** (`landing/list.tsx`) is a custom page of scope `plugin`: a page read in no connection, with its own route parameters and menus.
- Both draw their own table, so neither reached the host's store of the columns a person chose (`ListData` binds it for a list page only). The host gives a custom page the same store through `context.columns` (narrowed to what a page reads and writes: no `activate`, `flush` or `dispose`).

## What it does

- **Discovered kinds.** All columns are declared (Name, Namespace on a namespaced kind, Status and the new Age, the cell of a kind list), Name is the identity column and cannot be hidden. The kit's Columns chooser is at the end of a toolbar lane, widths are dragged, the order is the chooser's, and the choices are kept under the key of the kind's type (`typeKeyOf`, as a kind list's are), so every CRD has its own columns, in every tab and connection. The first draw waits for the host's first read (150 ms at most); a host that cannot read the choices gets the declared columns and a chooser that says so; a host that keeps none gets no chooser.
- **Connections table.** Every column is declared (`defaultHidden` for Platform, Environment, Pinned, Tags, Folders and Last opened) and the page's own hide-only picker, its `table.v1` writes and its `Reset table layout` are gone: the kit's chooser and the host's store, under `page:connections`. The sort the route names is in force only while its column is drawn (the host's lists do the same); the route keeps it for when the column is shown again.
- **`table.v1` is moved once** (`organization/table.ts`, `useConnectionsColumns`): its hidden choices become a layout (`layoutFrom`: the columns the picker offered that were chosen, in the table's order, and the ones that were hidden), drawn from the first frame that has them, written to the host when the host holds no list for the page, and then marked in the document (`migrated: true`); the document is written no more. The mark is what keeps a Reset of the chooser from bringing the old choices back. A list the host holds already is never written over; a document that holds no choice, is moved already or cannot be read is left alone, and so is a window whose host keeps no choices.

## Checks

In `ui/`: `pnpm run typecheck`, `pnpm test` (the numbers are in the pull request), `pnpm run lint` (0 errors; the warnings are the ones of `discovered/page.tsx` and the import order at the head of `landing/pages.test.tsx`, which were there before). Red tests first for each page and for the glyph. Negative controls run by hand and restored: a table that is not given the layout, one scope for every kind, the sort not falling back, a held list written over, no mark (the Reset test fails), and the layout not drawn before the host holds it (fails the first-frame assertion).

## Not verified

- The real host (browser server mode or the native window): the tests run against a stand-in of the host's store with the host's own rules (one snapshot for each scope, a choice applied in the writer's call, the first-read wait). Resize by drag and header reorder are the kit's and are not exercised through these pages.
- A person who resets the chooser in the 300 ms before the host has written the moved list, or a hard kill in that window, loses the old choices: the mark is written as soon as the host is given the list, because the handle has no acknowledgement of the write (it is the host's debounce, `SAVE_DELAY_MS`).
