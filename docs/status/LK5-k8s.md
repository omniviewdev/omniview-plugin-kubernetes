# LK5-k8s: folders on the landing (their own key `folders.v1`, one Reset for each key that cannot be read, no "Missing folder" flash)

Branch `landing/lk5-folders`, cut from `feature/ui-next` at de9bf839 (LK4, #303; the remote's head, fetched; unmoved). Host: the read-only worktree `lk-host` at 069757424 (its `pluginData`); the vendored packages are not touched. Slice LK5 of `landing-held-plan.md` (§4.5, data §5). Commits: 2ecfcb0c32 and 5187a2fed7 (the first design, with the folders inside `organization.v1`), f49c9f5ccb (the follow-up: the folders moved to their own key, Reset for each key, the loading state) and the commit of this note.

## What it does

- **`folders.v1` = `{ version: 1, folders: [{ id, name, members: [connection key] }] }`**, a key of its own; `organization.v1` is pins only again. The same store pattern as every other key: shape-only reads (a later version or a wrong shape is read-only and never written over), members this build does not know carried at every depth, items that fail admission carried and shown unavailable, one serialised `changeIn` for the key, and a round-trip guard (`folders.test.ts` takes every one of `operations` over a document full of what the build does not know). The id is opaque (24 random hex digits from `getRandomValues`: `randomUUID` needs a secure context and the host serves a browser over plain http). A name is cleaned as a tag is, 1 to 80 characters, unique without regard to case.
- **Operations:** `createFolder(id, name, key?)` (one change, so that "New folder…" never leaves an empty folder; **an id that is already used is refused**, also the id of an item that failed admission) and `setMember(folderId, key, member)` (a folder that another window removed is refused and never brought back).
- **Limits bind the writer; a write that makes none of them more than it was is always allowed.** One key limit for pins and folder members alike, **96 bytes** of JSON text (was 128). One cap of **1,024 memberships in all the folders together** (was per folder), with a sentence that says what is full and what to do.

| Key | Holds | The writer's limits | Worst case this build writes | `Reset…` says |
|---|---|---|---|---|
| `organization.v1` | the pins | 1,024 pins; key ≤ 96 bytes; 256 KiB | 99 KiB (`schema.test.ts`, ≤ 85% of the cap) | pins |
| `folders.v1` | the folders | 32 folders; name 1 to 80; 1,024 memberships in all; key ≤ 96 bytes | ≤ 109 KiB (`folders.test.ts`, ≤ 85% of 256 KiB) | folders |
| `identities.v1` | tags, note, color | 1,024 connections; 16 tags of 64; a note of 512; key ≤ 96 bytes; the host refuses over 512 KiB | **above its cap by design** (see Decisions) | tags and notes |
| `recent.v1` | connections opened lately | 100 entries; key ≤ 96 bytes; 64 KiB | under a third of its cap (`recent.test.tsx`) | recent connections |

- **`Reset…` for any key that cannot be read** (a later version or not the shape): the header overflow of both pages has one item for each such key, by its plain name ("Reset folders…"), and none while all can be read. One dialog, parameterised by key (`FolderDialogs.tsx`; the four keys are in `reset.ts`): it offers "Copy saved data" first and swaps that key's empty document over the revision it showed, so no other key is touched and a document another window fixed meanwhile is never lost. **On a conflict the dialog closes and the page says the saved data changed** (it used to stay open and conflict again on the stale revision).
- **No "Missing folder" flash:** until `folders.v1` has been read (every reload and every restored tab starts so) a folder in the route shows the page's loading state and the chip says only "Folder"; "Folder: <name>" or "Folder: Missing folder" is said once the read has answered.
- **Drawn as before:** "Create folder…" in the header overflow of both pages; a "Folders" submenu after Pin in the row and card menu (a checkbox per folder, "New folder…", one item for what cannot be read); a "Folders" group in the navigator with counts, whose entries open the Connections page with `folder=<id>`; a removable chip "Folder: <name>"; the whole navigator and the menus hide every folder control on a host without `pluginData`, and the hooks stay gated to the landing (a test holds the four stores).
- **Privacy:** folder names reach no contributor (the five-fact test) and no log or console (the test plants a stored name and types one into the Create dialog, and looks at every console call, objects included). A `console.warn(name)` in the Create dialog is a mutant the suite now kills.

## Decisions

- The interim layout (the toolbar stacks the chip under the search field; the strip shows "All" pressed inside a folder) is a limit of the kit, not of this plugin: the data view has no row for applied filters (`DataView.d.ts:41`) and `QuickFilters` always presses one chip (`QuickFilters.d.ts:21`). Slice LH6 fixes both on the host; the plugin adopts the fix at the next re-vendor.
- **`identities.v1` cannot meet an 85% worst case with its current limits** (1,024 entries of 16 tags of 64 characters and a note of 512 reach well over the host's 512 KiB); only the host's refusal and its sentence bound it. A derived test would need smaller limits (for example fewer entries or shorter tags): the owner's call, not changed here.
- `cleaned` stays in `identities.ts` (the one place the cleaning of text lives); `writable` (the key limit) is in `schema.ts`, shared by pins and folders.
- Reset is a `Sheet` with `FormActions` (the kit's `ConfirmDialog` has no place for a Copy button). "Create folder…" and Reset are one component.
- An unreadable folder has no navigator entry (a sidebar leaf cannot be disabled: `contract/shell.ts:31`).

## Size

Product +340 −37 against de9bf839 in 12 files (the hard limit of this round): **275 lines of code, 19 of comment, 46 blank**. Tests +474 −31 (1.4×). The first design was 285; the own key adds `folders.ts` (148), `reset.ts` (25) and the dialog's parameterisation. Cut to fit: comments that restated the code, the plan or another file, a separate type for `folderOf`, the doc comments of the page's `Folders` members, and a rewrite of the pin toggle that is now the original with three lines changed.

## Verification

- **Gates** (once, at the head after the last product edit; one later edit changed a test only, the sidebar gating test gained the folders store: that suite, 211 tests, and eslint were re-run): `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (typecheck of all six configs, `vite build`, `check-bundle`: the five shared imports only), `pnpm test` (**5,178 tests**, 143 files; LK4's head had 5,158), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and `ui/pnpm-lock.yaml` are untouched.
- **Mutants of the follow-up** (a scratch copy of `ui/`, one exact-string change at a time; the landing's and the sidebar's suites run): **14 applied, 14 killed.** 13 died at once: the typed name written to the console, no id guard, no duplicate-name check, `setMember` answering nothing for a folder that is not there, a second folder of one id read, the membership cap per folder instead of for all, the key limit back at 128, Reset offered for a document that can be read, Reset over a revision that was not shown, a conflict kept in the dialog, a conflict answered with the generic sentence, no loading state, "Missing folder" while loading. The 14th (the sidebar reading `folders.v1` on every page, not only the landing) survived until the gating test took the fourth store. The first design's 95 mutants (94 killed) were of code that has since moved.
- **Tests added** (`folders.test.ts`, 183 lines, and the other files): admission, `createFolder` with the id guard, `setMember`, the round trip over every operation, the 32-folder and 1,024-membership limits (past a limit nothing may grow), the derived worst case, two windows (both members kept; the same name from two windows makes one folder and one refusal; `setMember` on a folder another window removed is refused and nothing comes back), the store's `reset`, the page's loading state, per-key Reset (the overflow items, the Copy, a conflict that closes the dialog, the other keys untouched), and the typed-name privacy test.

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; native window not run)

Host: `bin/Omniview-server` of `lk-host` (069757424) via `scripts/ui-next-pods/host.sh` on private HOMEs and ports (48153 and 48154), channel feature-ui-next, a fresh host for each engine. Plugin: the previous run's package with this head's `ui/dist/assets` (the Go backend is unchanged). Contributor: the landing fixture. Kubeconfig: one kind cluster (`lk5`, deleted after) under three context names and six contexts that cannot connect (EKS, GKE, AKS, Docker Desktop and QA names). **50 of 50 checks in Chromium and 50 of 50 in WebKit**: the baseline (nothing under `folders.v1` or `organization.v1`); create (stored under `folders.v1` alone, an opaque id, nothing under `organization.v1`); members and New folder…; narrowing, chip, Back; **a reload and a restored tab at a folder scope never show "Missing folder" or "No connections match" while loading** (a MutationObserver installed before the first script records each word in the document; D3b, E4); host restart; a second page; the race; privacy; an unreadable folder carried; **a malformed `folders.v1` offers "Reset folders…" alone, its dialog copies the stored JSON and swaps an empty document in, and a pin in `organization.v1` and tags in `identities.v1` are byte for byte what they were (J5b)**; a later version offers it on the other page with no reload; a document fixed while the question was open is not swapped away, the dialog closes and the page says the saved data changed (J10).

Audit: no HTTP 4xx or 5xx, no page error; the only console warnings are the Wails browser banner (four in each engine), and `/wails/custom.js net::ERR_ABORTED` at page loads in Chromium (as LK1 to LK4).

Showcase screenshots (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, two clusters connected and the folders "Production" and "Payments team"): `2026-11-30_LK5_<what>-<engine>.png` for `home-header-overflow-create-folder`, `create-folder-dialog-with-a-name`, `row-menu-folders-submenu-two-folders-checked`, `home-navigator-folders-group-with-counts`, `connections-narrowed-to-folder-with-removable-chip`, `connections-folder-as-cards` and `reset-folders-dialog-over-a-document-that-cannot-be-read`.

## Observations (not fixed)

- Kit: no row for applied filters in `DataView`, and `QuickFilters` cannot show "no chip pressed" (LH6).
- Contract: a sidebar node cannot be disabled (`ui/src/contract/shell.ts:31`), so something unavailable has no entry.
- Harness: `parity.openWindow` forgets the saved session (`scripts/ui-next-pods/parity.mjs:112`); a check of a restored tab opens its page without it (`resume`).

## Not verified

- The native window (WKWebView), a second native window, Windows and Linux; the plan's Q4.
- The plugin on a real host that predates `pluginData` (unit-tested only: no trigger, no item, no group, no chip).
- A document near its cap or 32 folders on a real host; a narrow window; a keyboard-only pass beyond the kit's own; the Pods cluster check.
- The copied text was checked as what is handed to the clipboard API (the engines' clipboards are not readable headless).

## Exit test

On a real host built from origin/main 069757424, in Chromium and in WebKit: the folder is created from the header overflow, two connections are ticked from their menus, the navigator says Production 2, its entry opens Connections narrowed to them with the removable chip, a reload and a restored tab never say "Missing folder", and a malformed `folders.v1` is reset alone (Reset folders…) with the pins and the tags untouched.
