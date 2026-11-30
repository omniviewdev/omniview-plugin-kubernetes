# LK5-k8s: folders on the landing (create one, file connections from the menu, narrow the page to it, reset a document that cannot be read)

Branch `landing/lk5-folders`, cut from `feature/ui-next` at de9bf839 (LK4, #303; the remote's head, fetched; unmoved). Host: the read-only worktree `lk-host` at 069757424 (its `pluginData`); the vendored packages are not touched. Slice LK5 of `landing-held-plan.md` (§4.5, data §5). Commits: 2ecfcb0c32 (the slice) and the commit of this note.

## What it does

- **`organization.v1` gains `folders?: [{ id, name, members: [connection key] }]`**, inside version 1 and additive (the plan has `folders` required; here it is absent until the first folder, so a document without it is written back without it). Order is the array's. The id is opaque, made in the window (24 random hex digits from `getRandomValues`: the plan's `randomUUID` needs a secure context and the host serves a browser over plain http) and never changes. A name is cleaned as a tag is (NFC, one line, no control or bidirectional character, joiners kept), 1 to 80 characters, **unique without regard to case: a duplicate is refused** (the mock refuses it too). Members are keys in the order they were added.
- **Two pure, idempotent operations** in the style of `identities.ts`: `createFolder(id, name, key?)` (one change, so that "New folder…" from a row never leaves an empty folder) and `setMember(folderId, key, member)`. The round-trip guard of `schema.test.ts` now holds them too, over a folder with a member this build does not know (`color`, `rules`), a member that is no key and two items that are no folder.
- **Limits bind the writer** (the plan's numbers): 32 folders, 80 characters, 1,024 connections in a folder; a write that leaves each no larger than it was is allowed past them. The document's 256 KiB can now be reached by folders (about 4,000 memberships of 60-byte keys): the write is refused with the existing sentence, and taking members out is always allowed.
- **An item of `folders` that fails admission** (no object, no id, a name with no text, no list of members, a second folder of one id) is carried as it was and shown as one unavailable item (`N unavailable folders`, greyed, with the reason as its tip) in the Folders submenu. A `folders` that is no list makes the document unreadable (the rule that already holds for `pins`).
- **Header overflow of both pages:** "Create folder…" (a kit `Sheet` with one Name field; unavailable while the document cannot be read) and, **only while it cannot be read (a later version or not the shape of this version), "Reset organization…"**: the dialog offers "Copy saved data" first, and Reset swaps `{ version: 1, pins: [] }` over the revision the dialog was opened on, so a document another window fixed meanwhile is never lost (`reset` in `store.ts`, the one other place that swaps).
- **Row and card menu:** a "Folders" submenu after Pin: a checkbox per folder (checked where the connection is in it; the kit's menu closes on a choice, so it never shows a stale state) and "New folder…" (creates and adds this connection in one write). It shares Pin's lock (unavailable while the document cannot be read or that connection's change is being saved).
- **Navigator:** a "Folders" group between the states and the connections, only while a folder exists, an entry per folder with how many of the LISTED connections it holds. An entry opens the Connections page with `folder=<id>` (`place.ts`: a reload, Back and a restored tab keep it; the entries of the states leave the folder, the folder's keeps the facets). The page has the removable chip "Folder: <name>" (a folder that is not there keeps its chip as "Missing folder" and shows nothing).
- **Privacy:** folder names reach no contributor (the facts are the five keys; the test plants a folder name and looks at what the menu hands over and at every console call, objects included) and no log. A host without `pluginData` has no overflow trigger, no Folders item, no group (`useOrganization` answers nothing; the hooks stay gated to the landing).

## Decisions

- The chip is the last control of the toolbar lane. The kit's data view has no row for applied filters (`DataView.d.ts:41` has the one `toolbar` slot, 280 px wide with a search field: `styles.css:4975`), so the lane wraps; the chips row is the search slice's (LK13).
- With a folder open the strip shows "All" pressed: `QuickFilters` always presses one chip (`QuickFilters.d.ts:21`). The footer ("2 of 9 connections") and the chip say what narrows.
- The group is drawn only while a folder exists (the mock always draws it, with a create action; the host's sidebar has no header actions yet). An unreadable folder has no navigator entry: a sidebar leaf cannot be disabled (`contract/shell.ts:31`).
- Reset is a `Sheet` with `FormActions` (the kit's `ConfirmDialog` has no place for a Copy button). "Create folder…" and Reset are one component (`FolderDialogs.tsx`).
- `cleaned` moved from `identities.ts` to `schema.ts` (the other way round makes an import cycle); its lines count in the size below.

## Size

Product +285 −58 in 11 files: 225 lines of code, 34 of comment, 26 blank. Tests +304 −20. Cut to fit 300: the dialog's "Adds <connection>" line, a navigator entry for an unreadable folder, a second dialog file, every comment that restated the plan.

## Verification

- **Gates at the head (once, after the last edit):** `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (typecheck of all six configs, `vite build`, `check-bundle`: the five shared imports only), `pnpm test` (**5,170 tests**; LK4's head had 5,158), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and `ui/pnpm-lock.yaml` are untouched.
- **Mutants** (a scratch copy of `ui/`, never the worktree; one exact-string change at a time; the six test files that hold folders run): **95 applied, 94 killed.** 87 died in the first pass; seven of the eight survivors died after assertions were added (the literal limits 32 and 1,024, the folder's entry leaving the state, the Folders submenu unavailable while the document cannot be read, no Copy in the Create dialog, one swap for a double press of Reset, the whole first copy of a member taken out). The one left, Reset not drawn in the danger tone, is visual (the screenshots show it red). They cover admission (name cleaned, no text, no id, members that are no list, an item that is no object, a member that is no key, a second folder of one id, the items dropped or a `folders` always written, a `folders` that is no list), `createFolder`, `setMember`, `pin` and `unpin` keeping the folders, each limit and its allowed shrink, `reset` (the revision, a conflict as a success, a document that is not version 1), the rows, the narrowing, the route, the navigator (the count, the states leaving the folder, the facets, the group), the menu items, both pages' wiring and the dialog.
- **Tests (304 added):** `schema.test.ts` (folder admission; `createFolder`; `setMember`; the round-trip guard over both; the limits), `store.test.ts` (`reset`), `place.test.ts`, `model.test.ts`, `useSidebarNodes.test.tsx` (the group), `pages.test.tsx` (the dialog, the submenu, the narrowing and the chip, Reset, and the two privacy tests extended with a folder name).

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; native window not run)

Host: `bin/Omniview-server` of `lk-host` (069757424) via `scripts/ui-next-pods/host.sh` on private HOMEs and ports (48151 to 48154), channel feature-ui-next, a fresh host for each engine. Plugin: `hack/package.sh` of the tree (the baseline first, before any product code: no folder control in either engine). Contributor: the landing fixture. Kubeconfig: one kind cluster (`lk5`, deleted after) under three context names (`kind-lk5`, `dev-sandbox`, `staging-cluster`) and six contexts that cannot connect (EKS, GKE, AKS, Docker Desktop and QA names). **47 of 47 checks in Chromium and 47 of 47 in WebKit** (the baseline; create; members and New folder…; narrowing, chip, reload, Back; restart and the restored tab; a second page; the race; privacy; an unreadable folder; Reset; the showcase data).

The exit, as a person sees it: create "Production" from the header's overflow; tick two connections in their Folders submenu; the navigator says "Production 2"; its entry opens Connections narrowed to those two with the chip "Folder: Production"; the chip's × returns to All; a reload keeps the scope; Back returns to it; a host restart keeps the document and the restored tab; a second page shows a new folder with no reload; two pages adding different connections to one folder at the same moment both end kept; a malformed document shows "Reset organization…", whose dialog copies the stored JSON and swaps an empty one in, after which a folder can be made again; a document fixed while the question was open is not swapped away.

Audit: no HTTP 4xx or 5xx, no page error, no console error; only the Wails browser banner as a console warning on each later page and `/wails/custom.js net::ERR_ABORTED` at each page load in Chromium (as LK1 to LK4).

Showcase screenshots (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, two clusters connected and the folders "Production" and "Payments team"): `2026-11-30_LK5_<what>-<engine>.png` for `home-header-overflow-create-folder`, `create-folder-dialog-with-a-name`, `row-menu-folders-submenu-two-folders-checked`, `home-navigator-folders-group-with-counts`, `connections-narrowed-to-folder-with-removable-chip`, `connections-folder-as-cards` and `reset-organization-dialog-over-a-document-that-cannot-be-read`.

## Observations (not fixed)

- Kit: no row for applied filters in `DataView` (`DataView.d.ts:41`, `styles.css:4975`), and `QuickFilters` cannot show "no chip pressed" (`QuickFilters.d.ts:21`).
- Contract: a sidebar node cannot be disabled (`ui/src/contract/shell.ts:31`), so something unavailable has no entry.
- Harness: `parity.openWindow` forgets the saved session (`scripts/ui-next-pods/parity.mjs:112`); a check of a restored tab opens its page without it.

## Not verified

- The native window (WKWebView), a second native window, Windows and Linux; the plan's Q4.
- The plugin on a real host that predates `pluginData` (unit-tested only: no trigger, no item, no group, no chip).
- A document near 256 KiB or 32 folders on a real host; a narrow window; a keyboard-only pass beyond the kit's own; the Pods cluster check.
- The copied text was checked as what is handed to the clipboard API (the engines' clipboards are not readable headless).

## Exit test

On a real host built from origin/main 069757424, in Chromium and in WebKit: the folder is created from the header overflow, two connections are ticked from their menus, the navigator says Production 2, its entry opens Connections narrowed to them with the removable chip, and what is above (reload, Back, restart, second page, the race, Reset) holds in both.
