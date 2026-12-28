# LK6b-k8s: re-vendor LH6, and the Connections page on it (toolbar on one line, a row of applied filters, a strip with no chip pressed, an empty line with an action)

Branch `landing/lk6b-revendor-layout`, cut from `feature/ui-next` at 1b02db7f (LK6, #305; the remote's head, fetched). Host: a read-only worktree of origin/main 1e9b152f4 (LH6, #880; `lk-host2`). Not pushed. Slices RV and LK6b of `landing-held-plan.md` (§4.5; LH6 is the host slice that answers LK5's and LK1's observations). Commits: aaaf2ecc71 (the re-vendor, generated files only), cc17ae33da (the page and the README), 69b41ca1cb (the tests) and the commit of this note.

## What it does

- **Re-vendor** (`hack/vendor-host.sh` from the clean worktree): the kit and runtime packs, `HOST_COMMIT`, the two integrity lines of the lockfile and the contract types (`v1.ts` and `shell.ts` gain LH4b's and LH4c's quick view; nothing in `ui/src` uses it). The landing opened as before on a host built from lk-host2, and the host's landing rules (`listed`, `state`, `version` of `landing.mjs`) passed in both engines.
- **The toolbar is the kit's lane with its end group** (the Table/Cards switch, which the page already passed as `end`): search, Platform, Region and the switch are ONE line at 1440 and 1280 in both engines. LK6 stacked them in four rows because the folder chip sat in the lane; the chip is not there any more. At 1440 the strip and the toolbar share a line; at 1280 with five chips in the strip (Pinned and Recent present) the toolbar takes its own line under it, still one line.
- **Applied filters (`applied`)**: a row under the toolbar, a removable chip for each filter in force, in this order: `Folder: <name>`, `Search: <text>` (not for a search of spaces), then `Platform: <value>` and `Region: <value>` for each value of the facets, and `Clear filters`. A chip takes off only itself the way the control that set it does: the folder is a step of the tab's history (the page returns to All), a value of a facet replaces the page's entry, the search is the page's own state. `Clear filters` takes all of them off in one pushed step and leaves the state the strip chose. The kit keeps the focus in the row (the chip that took its place, else the one before it, else the toolbar's search).
- **`narrowed` on the strip**: no chip is pressed while a folder is open; All is pressed again outside one, and a state the person chose stays pressed.
- **The empty page offers `Open Kubernetes settings`** under its hint (the data view's `empty.action`, the same `settingsAction` as the home page), and none where the host gives the page no `settings`.

## Decisions

- One chip for each value of a facet (the mock's), not one for the facet: the picker of a facet says only "2 selected" once it is closed.
- `Clear filters` always asks for the route without the folder and the facets in one `push`, even when only a search is in force: the host pushes nothing for a route the tab already shows (`ui-next/shell/core/tabs/open.ts:83`), as it does when the strip's pressed chip is pressed again.
- No unit test of the one-line layout: jsdom lays nothing out. It is checked on the real host (below); the kit's own probe holds the stylesheet.

## Size

Product +22 −5 in `list.tsx` against 1b02db7f (**20 lines of code, 2 of comment**, one of them a changed line), README +2 −2. Tests +101 in `pages.test.tsx` (three tests and two blocks in the settings tests). Vendored: 7 files, +70 −6, and the two packs.

## Verification

- **Gates** (once, at the head after the last code edit; the re-vendor commit was gated alone before the page changed): `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (typecheck of all six configs, `vite build`, `check-bundle`: the five shared imports only), `pnpm test` (**5,194 tests**, 144 files; the re-vendor alone had 5,191), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0.
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites run): **35 applied, 35 killed**: the strip told nothing, always, outside a folder, by a facet or by a search; the empty action left out, drawn without the host's settings, another label; the row not given, no chip for the folder (or without its history step, its name, "Missing folder" while the folders are read, or taking the facets with it), for the search (untrimmed, not clearing, another label), for each facet's values (missing, swapped, out of order, taking off all of them or only one, the other facet, a history step, one id for the values); Clear filters leaving the search, the folder, the platform or the region, taking the strip's state, no history step, or absent.

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900 and 1280×800, macOS arm64; server mode; native window not run)

Host: `bin/Omniview-server` of lk-host2 (`OMNIVIEW_UI=next task build:server`) via `scripts/ui-next-pods/host.sh`, private HOMEs and ports (48341 to 48382), channel feature-ui-next, a fresh host for each engine and size. Plugin: this head (`go build` of `./pkg`, `assets/` of `pnpm run build`). Kubeconfig: one kind cluster (`lk6b`, v1.34.0, deleted after) as `prod-use1` and `prod-euw1` (EKS ARNs of us-east-1 and eu-west-1) and `kind-lk6b`, and six contexts that cannot connect (an EKS, two GKE, an AKS, Docker Desktop, a QA name); three connected from the landing. `folders.v1` (Production with three members, Payments team purple with a shield) and `identities.v1` (tags on five connections) were planted before the first page.

**62 of 62 checks at 1440×900 and 61 of 61 at 1280×800, in Chromium and in WebKit** (the one check of the strip sharing the line applies at 1440): the earlier slices (Pin written and drawn, the strip with Pinned 1 and Recent 3, `recent.v1`, Edit tags… and a search by the tag that says `Tag: payments` in the second line of the row found only by it, Edit folder… renaming the folder with the chip and the navigator following); the toolbar's four controls on one line at All, in a folder, over cards; a folder open with `Folder: Production` in the row and no chip of the strip pressed, and the strip's Connected leaving the folder; search, platform and folder together as three chips and `Clear filters` leaving nothing in force; a chip taken off by the keyboard (Enter) keeps the focus in the row on the chip that took its place, then on the one before it, then on the toolbar's search, and `Clear filters` by the keyboard leaves it on the search; each value of the platform and of the region its own chip and a pointer press taking off only it; a search that finds nothing inside the folder with the row as the way out; the landing rules on the page of all the connections; and, on a host with a kubeconfig of no contexts, `No Connections`, the hint, `Open Kubernetes settings` once (the header has its own command too) and Settings opening on the Kubernetes plugin's page.

Audit: no HTTP 4xx or 5xx, no page error; the only console lines are the Wails browser banner and, in Chromium, `/wails/custom.js net::ERR_ABORTED` at page loads (as LK1 to LK6), and in WebKit the POSTs to `/wails/runtime` that its reloads cancel.

Showcase screenshots (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, three clusters connected, the folders "Production" and "Payments team"): `2026-11-30_LK6b_<what>-<engine>.png` for `connections-all-toolbar-on-one-line-and-the-strip`, `connections-folder-open-chip-in-the-applied-row-no-strip-chip-pressed`, `connections-folder-search-and-platform-applied-with-clear-filters`, `connections-keyboard-removal-the-focus-stays-in-the-row`, `connections-each-platform-and-region-value-as-its-own-chip`, `connections-cards-with-the-applied-row-and-the-switch-on-the-same-line`, `connections-no-match-with-the-applied-row-as-the-way-out`, `connections-tag-search-with-its-why-line-and-the-search-chip`, `connections-empty-state-with-the-open-kubernetes-settings-button`, `settings-opened-by-the-empty-state-button`, and at 1280×800 `connections-folder-open-chip-in-the-applied-row-1280x800`. LK6's `connections-folder-*` shots show the layout this replaces.

## Observations (not fixed)

- Kit (host `packages/kit/src/components/`): the closed `ValuePicker` says `N selected`, never the value (`ValuePicker/ValuePicker.tsx:70`), so the row is the only place that names a chosen platform. `EmptyBody` draws `search-x` for an empty collection as for a search that found nothing and takes no icon (`DataView/states.tsx:64`; the home page's `EmptyState` draws a server).
- Plugin: the facet filters by the labels' platform (`model.ts` `rowsOf`) and the card shows the cluster's own once connected (`facts.ts` `platformOf`): in the lab the two clusters named as EKS say `kind` on their cards and still match `EKS`. [INFERENCE] A real EKS cluster says EKS in both.
- Host: `task build:server` deletes the tracked `dist/.gitkeep` (restored by hand in lk-host2).

## Not verified

- The native window (WKWebView), Windows and Linux; the plan's Q4.
- The plugin on a host whose context has no `settings` (unit-tested: no button), widths under 1280 (the kit's probe checks 1024, 800 and 520), the whole Pods cluster check (`pods-cluster.check.mjs`; its landing rules ran).

## Exit test

On a real host built from origin/main 1e9b152f4, in Chromium and in WebKit at 1440×900 and 1280×800: the Connections page has search, Platform, Region and Table/Cards on one line; a folder open shows `Folder: <name>` in a row under the toolbar with no chip of the strip pressed; a search and a platform on top of it are two more chips and `Clear filters` takes all three off; a chip taken off by the keyboard leaves the focus in the row; a kubeconfig with no contexts shows `Open Kubernetes settings` on the empty page and it opens Settings on the Kubernetes page.
