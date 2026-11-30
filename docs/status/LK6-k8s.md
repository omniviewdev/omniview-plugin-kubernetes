# LK6-k8s: the folder sheet (edit and delete a folder, its color and icon)

Branch `landing/lk6-folder-sheet`, cut from `feature/ui-next` at 7567be6 (LK5, #304). Host: the read-only worktree `lk-host` at 069757424. Slice LK6 of `landing-held-plan.md` (§4.5). Commits: 3fdfab2 (the fields and the two operations), 2d3cd13 (the sheet and its entries), 789ecae (mutants), f7b9032 (the page leaves the folder as Delete is pressed) and the commit of the last tests, the README and this note.

## What it does

- **`folders.v1` folders gain `color?` and `icon?`**, added inside version 1 by the rule of `schema.ts` (optional members; a value this build does not know reads as none and stays in the document as it was). `color` is the avatars' palette (blue, green, amber, red, purple, cyan, gray: the kit's data colors); `icon` is the mock's eight presets (folder, boxes, server, flask-conical, shield, globe, wrench, archive), all in the kit's registry (`satisfies readonly IconName[]`). A test holds the eight as the file's format.
- **`editFolder(id, patch)`** writes only the fields the patch names (`null`: the default) and the members as `add` and `remove` sets on the document as it is when the write is made, so two windows that change different members both keep theirs. A folder another window removed is refused and never brought back; nothing to change is the document itself (no write). **`deleteFolder(id)`** is idempotent. Both are in `operations`, so the round-trip guard covers them.
- **`organization/FolderSheet.tsx`** (kit parts only): name, color (with "Use default color"), preset icon, a searchable picker over every listed connection, and, apart, the members no connection is listed for (**Unavailable connections**, each with its own remove: the one place such a key is pruned). It saves ONE `editFolder` of what changed, asks before a changed draft is thrown away, and turns read-only (draft kept, Close only) if the document becomes unreadable while it is open.
- **Connections header overflow**, while the folder the route names is read: `Edit folder…` (disabled until the connections are listed: "unavailable" means "not listed now") and `Delete folder…` (destructive, last). **Delete** asks in the kit's `ConfirmDialog` ("The connections in it are kept."); the connections stay and the page returns to All. The navigator entry wears the folder's icon and color. Rules, Home cards, reorder and saved views are not here.

## Decisions

- **The page leaves the folder (route without it) when Delete is pressed, not when the swap answers**: the store tells the page the folder is gone before the swap resolves, and the chip said "Folder: Missing folder" in between. A failed delete stays in the question; the page is then at All and the folder is still there.
- The picker lists every listed connection, not only those the page shows narrowed to the folder (a mutant that did is killed). The default icon (`folder`) is stored as no icon.
- Unavailable members are drawn apart because a `ValuePicker` can only hold the values of its own options (`ValuePicker.d.ts:19-20`): its trigger counts the listed ones.

## Size

Product +234 −20 against 7567be6 in 7 files (the hard limit is 300): **197 lines of code, 17 of comment, 20 blank**. Tests +353 −8 (1.51×; the review's three gaps added six lines).

## Verification

- **Gates** (once, at the head after the last edit): `pnpm run lint` (clean), `pnpm run build` (typecheck of all six configs, `vite build`, `check-bundle`: the five shared imports only), `pnpm test` (**5,191 tests**, 144 files; LK5's head had 5,178), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and the lockfile are untouched. The review's round of tests re-ran the four JS gates (Go untouched).
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites run): **61 applied, 61 killed.** 20 in the operations (an unknown color or icon read, a preset dropped, a name conflict by case or with itself, a missing folder not refused or brought back, members taken out kept or unknown ones lost, a duplicate or `null` written, a no-op written, delete taking every item or refusing an absent folder, an operation left out of `operations`), 24 in the sheet (what is sent: the whole set, the name always, the default color or icon stored; Enter saving a blocked draft, an empty name, a draft always dirty, a second save, read-only not applied, a discard unasked, the Unavailable section closed or always drawn, another folder edited, the name logged), 8 in the question (never leaving, leaving after the swap, left open, "kept" missing, not danger, no error, no id, the name logged), 7 in the page (items with no folder, Edit before the connections are listed, Delete not destructive, no items, the picker over the narrowed rows, the page staying at the folder, Delete opening the sheet) and 2 in the navigator entry. Two survived the first pass (a request to close answered while a save runs; the Unavailable section drawn when empty) and each died to one assertion added to the sheet test.
- **Mutants from the review** (the same scratch copy; each survived the tests of 89540b2 and dies to the tests added after it): an edit that writes the read color or icon over the stored one (a later build's `teal` or `rocket` was lost), the sheet sending the whole member set as `add` (a member another window took out came back), the 1,024 cap counting a connection once however many folders hold it (`editFolder` over the cap with a key another folder holds), and an edit that writes only the first member put in. **66 applied, 66 killed.**

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; native window not run)

Host: `bin/Omniview-server` of `lk-host` via `scripts/ui-next-pods/host.sh`, private HOMEs, ports 48261 and 48262, channel feature-ui-next, a fresh host for each engine. Plugin: this head (`go build` of `./pkg`, `assets/` of `pnpm run build`). Kubeconfig: one kind cluster (`lk6`, v1.34.0, deleted after) under `prod-use1` and `prod-euw1` (EKS by their cluster ARNs) and `kind-lk6`, and six contexts that cannot connect (an EKS, two GKE, an AKS, Docker Desktop and a QA name); two clusters connected from the landing. `folders.v1` was planted before the first page: Production (three listed members, one key no connection has, and a `rules` member this build does not know), Payments team (purple, shield) and Sandboxes (amber, flask-conical).

**59 of 59 checks in Chromium and 59 of 59 in WebKit:** the navigator wears each entry's icon and color; a folder open has Edit and Delete in the overflow and All has neither; **Edit folder…: renamed, recolored (blue), icon (globe), a member taken out, another put in, and the unlisted key removed from Unavailable connections in one save**: the stored folder is exactly that and keeps its `rules`, the other folders and keys are untouched, the navigator entry, its count, the chip and the rows follow, **and a second page of the host follows with no reload**; a reload shows the stored values in the sheet; **two pages that change different members of one folder at once both keep theirs**; a name another folder has (in any case) is refused in the sheet with the draft kept; the default color and icon leave nothing in the folder; **an edit of a folder another page deleted is refused with "That folder is not available." and nothing comes back**; **Delete: Cancel changes nothing; Delete returns the page to All with all nine connections, the folder gone from both pages, the document without it, and "Missing folder" never said** (a watcher on the document's text, with a control that does see it on the page whose route names a folder another page deleted).

Audit: no HTTP 4xx or 5xx, no page error; the only console lines are the Wails browser banner and, in Chromium, `/wails/custom.js net::ERR_ABORTED` at page loads (as LK1 to LK5); in WebKit the POSTs to `/wails/runtime` that its reloads cancel.

Showcase screenshots (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, two clusters connected): `2026-11-30_LK6_<what>-<engine>.png` for `home-navigator-folders-with-colors-and-icons`, `connections-folder-open-overflow-edit-and-delete`, `edit-folder-sheet-with-an-unavailable-member`, `edit-folder-sheet-members-picker`, `edit-folder-sheet-renamed-recolored-new-icon`, `edit-folder-sheet-duplicate-name-refused`, `connections-folder-after-edit-chip-and-navigator-follow`, `second-page-follows-the-edit`, `delete-folder-question-connections-are-kept` and `connections-all-after-the-folder-is-deleted`.

## Observations (not fixed)

- Kit: `ValuePicker` cannot show a chosen value that has no option (`ValuePicker.d.ts:19-20`), hence the apart section. No field group or sheet can lock its fields with one reason (`Field.d.ts:31` is per field; `Sheet.d.ts:7-19` has none), so the sheet passes its read-only reason to five parts (`FolderSheet.tsx:88-121`). The interim layout of LK5 shows in every folder screenshot: `All` pressed inside a folder and the chip under the search field (`DataView.d.ts:41`, `QuickFilters.d.ts:21`; slice LH6).
- Contract: a sidebar node cannot be disabled (`ui/src/contract/shell.ts:31`), so an unreadable folder has no entry.
- Harness: a second page of the host restores the first one's tabs; `parity.openWindow` forgets the saved session (`scripts/ui-next-pods/parity.mjs:112`).

## Not verified

- The native window (WKWebView), Windows and Linux; the plan's Q4.
- The plugin on a host that predates `pluginData` (unit-tested: no item, no sheet) and the sheet turning read-only while open on a real host (unit-tested).
- A folder with a color or icon of a later build on a real host (unit-tested), 32 folders or a document near its cap, a narrow window, a keyboard-only pass beyond the kit's own (Enter in Name saves, Escape closes the picker and not the sheet: checked), the Pods cluster check.

## Exit test

On a real host built from origin/main 069757424, in Chromium and in WebKit: from `Edit folder…` of the open folder, recolor it, remove a member and delete the unavailable key; the navigator and the chip follow and a second page follows. Delete the folder: the connections stay and the page returns to All.
