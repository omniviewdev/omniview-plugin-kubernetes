# LK1-k8s: the landing opens the plugin's Settings and a connection in a new window (with RV1, the re-vendor it needs)

Branch `landing/lk1-settings-new-window`, cut from `feature/ui-next` at d4fbb9b8 (K2b-2, the remote's head). Host vendored from origin/main 069757424 (LH2, #876; it holds LH1 #874 and the kit's `InspectorPanel` #875), by `hack/vendor-host.sh` from a clean host worktree. Not pushed. Slices RV1 and LK1 of `landing-held-plan.md` (§4.5).

## What it does

- **The header of both pages has the mock's `Kubernetes settings` command** (the secondary command, the sliders glyph, before Refresh; mock `k8s-connections.js:779`). It calls `context.settings?.open()`: the host shows its Settings on THIS plugin's own page. The page of all the connections has it too (the mock's header commands are one function for both).
- **The home page's empty state has `Open Kubernetes settings`** (mock `:833`), the same call. The page of all the connections has no such button in its empty state: the kit's data view takes a hint in that state and no action (host observation 1).
- **Every connection's menu (the `…` of a row, the context menu of a row, a card's menu) has `Open in new window`** (the external-link glyph) right after `Open in new tab`, in the group of what opens the connection, before the first separator (mock `:1044`). It calls `context.connections.open(key, { newWindow: true })` and is unavailable for what `Open` is unavailable for. What other plugins add stays where it was: last, behind a separator.
- **Every new host member is optional and tested for.** No `context.settings`: neither settings control is drawn. No `context.openPage`: no window item. `newWindow` has no member of its own to test for; the contract says that a host that takes it has `openPage` (host `v1.ts`, the LH1 paragraph at its head), and a host before it would open the connection in a tab and say nothing, so `openPage` is the test (`useConnectionActions`).
- **In a browser the host answers `A new window opens in the desktop app.` BEFORE it starts the connection**, and the page tells that line in its notice, as it tells every refusal (`Couldn't open <name>.` and the host's line). Nothing opens and nothing starts.
- **No overflow menu** (not part of this slice).
- **Nothing a contributor is given changed.** No file of `ui/src/extensions/` is touched; the facts of `kubernetes/connection-actions` are the five of K2b-2.

Code: `landing/hooks.ts` (`settingsCommands`, `settingsAction`, the item in `itemsOf`, and `useConnectionActions(context, rows)`, which now takes the part of the context it reads: `connections`, `extensions`, `openPage`), `home.tsx`, `list.tsx`. Docs: `ui/src/kinds/README.md` (the menu's groups, the way to Settings, "a new window" is no longer left out).

## Dated log (2026-11-30, macOS arm64)

1. Worktrees: the plugin's `kubernetes-lk1` on a new branch from the remote's `feature/ui-next` (d4fbb9b8, fetched into a private ref), the host's read-only `lk-host` at 069757424.
2. **RV1** (10:11 to 10:17): `hack/vendor-host.sh <lk-host>`: the kit, runtime and vite-plugin packs, `ui/src/contract/{v1,page}.ts` (LH1 and LH2 text), `HOST_COMMIT`, the lockfile's integrity. `shared-specifiers.json` and the points package are byte-equal. Gates, all exit 0: `pnpm install --frozen-lockfile`, lint, `build` (typecheck of the plugin, its extensions config and the four fixtures, `vite build`, `check-bundle`), vitest 5,045 tests, `test:scripts` 44, `go build`, `go vet`, `go test` (the first `go test` failed one load-sensitive test; see the note after the host observations). Host built with `OMNIVIEW_UI=next task build:server` (10:14). On the real host the landing opens as before (below). Committed 6a2437a5a7 (generated files only).
3. **LK1** (10:18 to 10:21): code, tests, 19 mutants, committed 3d9cd1685a. Plugin packaged with `hack/package.sh 0.21.3 darwin_arm64`; the real runs below (10:23 to 10:40).
4. Docs and this note. Gates once after the last code and test edit (10:29, below).

## Verification

- **Gates at the head (once, after the last edit):** `pnpm install --frozen-lockfile`, `pnpm run lint`, `pnpm run build` (typecheck of all six configs, `vite build`, `check-bundle`), `pnpm test` (136 files, 5,048 tests: three more than at RV1), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages): exit 0.
- **Tests (three, all in `landing/pages.test.tsx`; the `mount` helper takes the optional host members):** (1) the settings controls are the header command of both pages and the empty state's action, and each calls `settings.open` once; (2) none of the three is drawn where the host gives the page no `settings`, and the pages say all they said; (3) the menu has `Open in new window` after `Open in new tab` and before the first separator, with what other plugins add last behind a separator, pressing it asks `open('north', { newWindow: true })` and the host's line is told, a connection the host is busy with is refused as `Open` is, and a host that gives the page its other members but no `openPage` offers no window item.
- **Mutations**, in a scratch copy of `ui/` (never the worktree; one exact-string change at a time, `landing/pages.test.tsx` run, the file restored): 19 mutants, **19 killed**: the header command never drawn / drawn without the host member / does nothing / says another label; the empty-state action never drawn / drawn without the member / another label; the home header, the home empty state and the connections header leaving the control out; the window item always / never offered / tested by the `settings` member / tested by `extensions`; opening a tab / in place instead of a window; placed after the separator (the first run of the mutants left this one alive: the test read menu items only, and now reads the separators too); not refused like `Open`; another label.

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900, macOS arm64; server mode; native window not run)

Host: `bin/Omniview-server` built from the host worktree (origin/main 069757424, clean tree, `OMNIVIEW_UI=next task build:server`), started by `scripts/ui-next-pods/host.sh` on private HOMEs and ports (55802 full, 55803 no contexts), channel feature-ui-next, a fresh pair for each engine. Plugin: `hack/package.sh 0.21.3 darwin_arm64` at 3d9cd16, installed as its archive lays it out. Contributor: `node ui/fixtures/package.mjs landing-contributor`, installed with `InstallPluginFromPath`. Kubeconfig: one kind cluster (`kind-lk1`, v1.35.0, one node, deleted after) and three contexts that cannot connect (`dead-alpha`, `qa-team@example.test`, `gke_lk1-project-424242_us-central1_charlie`, three hosts); and one with `contexts: []`. Driver: the host's Playwright 1.64.1 and its landing helpers (`scripts/ui-next-pods/parity.mjs`); throwaway, not committed.

| What | Chromium | WebKit |
|---|---|---|
| LK1 checks (header button and its place, Settings on the Kubernetes page, menu order, the sentence, nothing started, contributed items, Connections page and card menu, empty state) | **26 of 26** | **26 of 26** |
| The same plugin on a host that predates LH1 (e15d03418, the K2b-2 build: no `openPage`, no `settings`) | **7 of 7** | **7 of 7** |
| RV1: the landing opens as before (four contexts, `Kubernetes` header with Refresh alone, the menu without the new item) | 5 of 5 | 5 of 5 |
| Audit: HTTP 4xx or 5xx / console error / page error | 0 / 0 / 0 | 0 / 0 / 0 |

Audit remainders: Chromium `/wails/custom.js net::ERR_ABORTED` at the load (as K2b-2, unchanged). WebKit one console warning, not an error (observation 2), which appears with the host's own Settings gear on the RV1 build too.

**The exit, as a person sees it (the same in both engines).**

- The home page's header shows `Kubernetes settings` (sliders glyph) beside the Refresh button, and nothing else. Pressing it opens the Settings sheet on `Kubernetes plugin` with `Kubernetes` selected under Plugins (the plugin's schema: log level, timeout, kubeconfigs, layout, Prometheus, shell). Escape closes it and the landing is as it was. The page of all the connections has the same button and it does the same.
- A kubeconfig with no contexts: `No connections found`, `Kubernetes reads them from your kubeconfig files.`, and the button `Open Kubernetes settings`; the header has its button too. Either opens the same page of Settings.
- The `…` menu of a connection: `Connect and open` (`Open` when connected), `Open in new tab`, **`Open in new window`**, | `Connect`, `Check connection`, `Disconnect…` | `Copy name` | `Remove connection…` | `Describe connection` and `Record connection…`, each with `K2b2 Landing Fixture` beside it. A card's menu is the same.
- `Open in new window` on `kind-lk1` (a live cluster, not connected): a notice `Couldn't open kind-lk1. A new window opens in the desktop app.` The row says `Disconnected` for the four seconds that followed (sampled every 60 ms: never `Connecting…`), the host's own account of the connection (`GetAllConnectionStates`, every 200 ms) says `DISCONNECTED` throughout, and no tab opened. **The control that proves the sampler can see a start:** `Open in new tab` on the same connection shows `Connecting…`. The same sentence on the connection once it is connected, and no tab.
- The contributor's `Describe connection` ran from the menu and was given `{"state":"disconnected"}` for `qa-team@example.test`: the context's name (an email) reaches it nowhere, and every fact key is one of the five.
- On the host before LH1 none of this is drawn: the header has Refresh alone, the menu is what it was, and the empty state has no button.

Screenshots, in `/tmp/lk1/chromium/` and `/tmp/lk1/webkit/` (the same names): `rv1-01-landing.png`, `rv1-02-row-menu.png` (before), `a-01-landing-header-settings-button.png`, `a-02-settings-opened-by-header-button.png`, `a-03-row-menu-open.png`, `a-04-open-in-new-window-sentence.png`, `a-05-contributed-describe.png`, `a-06-card-menu.png`, `b-01-empty-state.png`, `b-02-empty-state-settings-opened.png`, and `old-a-01-landing.png`, `old-a-02-row-menu.png`, `old-b-01-empty-state.png` (the host before LH1).

## Observations for the host (not fixed; the host worktree was not edited)

1. **The data view's empty state has no action.** `DataViewState` `{ kind: 'empty'; hint? }` (`packages/kit/src/components/DataView/DataView.tsx:25`, rendered at `:111,144,148`; `packages/kit/api/kit.api.md:303-305`) cannot carry the button that the mock draws in the empty state of the Connections page too (mock `k8s-connections.js:905`). `EmptyState` has `action`; the data view does not forward one.
2. **WebKit says `The resource …/assets/runtime-BObLoDFE.js was preloaded using link preload but not used within a few seconds from the window's load event`** once, a few seconds after Settings is opened in a browser. It appears with the host's own gear on the RV1 build (twice in two runs), so it is not the plugin's. [INFERENCE] the helper that preloads the lazy Settings chunk (`ui-next/plugins/host/PluginHost.tsx:388`, `import('../../shell/settings/surface')`) names a chunk the page has loaded already.
3. **`OMNIVIEW_UI=next task build:server` deletes the tracked `dist/.gitkeep`** (`git status` after it: ` D dist/.gitkeep`; the K2b-1 host worktree shows the same). A tree that is dirty only there passes the check of `hack/vendor-host.sh` (it looks under `packages/` and `ui-next/`); restored here with `git checkout`.

Plugin, not changed here: `TestNativeHealLeavesNoGoroutineBehind` (`pkg/plugin/resource/native_unavailable_groups_test.go:253`) failed once (`"9" is not less than or equal to "6"`, `a stopped connection keeps nothing`) while the host build and the UI tests ran at the same time, and passed three of three alone and in the full run: it is sensitive to load.

## Not verified

- The native window (WKWebView): the Settings window and the new window itself (`Open in new window` has its positive path only in the desktop app, host `windows.ts`), Windows and Linux. The plan's Q4: the owner or the lead runs the native checklist at PIN1.
- A host that has `openPage` and no `settings`, or the reverse: they came together in LH1, and the unit tests give each member alone.
- Narrow windows (the header's overflow of a second secondary command, kit `PageHeader`); a keyboard-only pass of the new items beyond the kit's own menu and button behaviour.

## Exit test

On a real host built from origin/main 069757424, in Chromium and in WebKit: the header's `Kubernetes settings` opens Settings on the Kubernetes page; the empty state has `Open Kubernetes settings` and it works; the row menu has `Open in new window`, which in a browser says the desktop-app sentence and starts nothing (and the control shows that a start is seen); the contributed items follow the page's own in the same menu; on a host before LH1 none of the controls is drawn. All met; the audit is clean.
