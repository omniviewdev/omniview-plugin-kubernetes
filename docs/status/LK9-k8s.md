# LK9-k8s: Home cards (a card for each folder, the saved views, each drawn only from keys the host has answered)

Branch `landing/lk9-home-sections`, cut from `feature/ui-next` at 5bf7d66 (LK8, #309; the remote's head, fetched again: unmoved). Host: the read-only worktree `lk-host2` at 1e9b152f4 (not re-vendored). Slice LK9 of `landing-held-plan.md` (§4.5, §5). Commits: ce1d63112c (the slice) and the commit of this note.

## The mock's Home (read first: `renderHome` and `homeCards`, k8s-connections.js:808-835) and what is built

| Mock | Built |
|---|---|
| Header: tile, facts, Kubernetes settings, Refresh, overflow | unchanged (earlier slices) |
| No connection: only the empty state, no card | same |
| **Connections** card: every connection once, pinned (in pin order), then recent (newest first), then by name; the first 8; count of all; "View all N" above 8 | same (`homeOrder`, LK3), count of all; "View all N" see below |
| **One card per folder** in the section order (the default is the order they were made): heading = name, count = its members, **by hand or by its rules**; the first 5 by name; "View all N" above 5, narrowed to the folder; no member: one line, `No connections in <name>` and `Add members or an automatic rule.` | same (the effective membership `rowsOf` already makes, as the navigator counts it) |
| **Saved views** card, only when there are views: the first 5, a bookmark glyph, each opens the page at the view; count of all | same (the navigator entry's parameters: `viewParams`) |
| Pinned, Recent, Needs attention: **no card**: the order of the list, the scopes of the sidebar and the page, and the header's "N need sign-in" | same: none is added |

- **Rules of the slice** (`home.tsx`, `sections.tsx`): the cards read `organization.v1`, `recent.v1`, `identities.v1`, `folders.v1` and `views.v1` and write nothing; **no new key, no new stored member**. The cards draw the connections, so none is drawn until the host has answered the first read of the pins, the recent opens and the tags (`useAnswered`, `organization/store.ts`: a value, or the news that it could not read; the runtime ends a read that does not answer in 10 s); before it the Home would show a list in the wrong order or a tile of the wrong color. The views also wait for the folders, which are above them, so that no card is drawn above one that is not yet. A key that cannot be read leaves out its own cards: the folders (also when the tags their rules read cannot be read: their counts would be wrong), the views; the connections stay, in the host's order, and the page says why in the sentence it already had (one more for the views). A host without `pluginData`: the Connections card alone, exactly as before (its "View all N" included).
- **Headings and landmarks**: each card is the kit's `SectionCard`, a real `h2` under the page's `h1`; each table is a region named by its card; the views are a list named `Saved views`; each card has the kit's `Collapse <name>` toggle.
- **Left to its slice**: reorder and hide (LK10), columns (LK12), the folder's and the view's `…` menus and the saved collapse (see the differences).

## Differences from the mock (every one I see, mock beside Chromium and WebKit at 1440×900)

1. **No `…` menu** on a folder card (the mock's: Open folder, Edit, Delete, …) or on a saved view's row (Apply, Rename, Replace, Delete). Edit and Delete folder, and Rename, Replace and Delete view, are in the Connections page's header overflow while the folder is open or the view applied (LK6, LK8). **A folder that lists all it holds (5 or fewer) has no way into its page from its card** (the mock's menu has it); the navigator's Folders group opens it.
2. **Collapse is not remembered**: the mock saves it; this slice adds no stored member. The toggle (the kit's) keeps its state in the page; a reload brings every card back open. The mock's Saved views card has no toggle; neither has this.
3. **"View all N"** is the kit's `Link` (accent, arrow glyph) where the mock draws a ghost button; and the **Connections card has it whatever the count**, as it did before this slice (the mock: only above 8). Kept so that a host without saved data is exactly what it was.
4. The empty folder's line is a `Stack` of two `Text`s (the mock's `H.compactEmpty`, shell-page-kit.js:312: one left-aligned line): the kit has no such part (below). It looks the same: 13 px title, 12 px muted hint.
5. **The order of the cards is fixed**: Connections, the folders in the order they are saved, Saved views. The mock lets the person move them (LK10).
6. **Earlier slices' differences are in the rows**, not here: the second line of a tile is the plugin's text or why a start failed (the mock: `platform · environment`), no `· N nodes` after the version, no Columns chooser.
7. **Timing**: the mock draws at once; here a card appears when the keys it is drawn by have answered, in the first frame the window paints (62 to 125 ms after navigation in the runs below).

## Size

Product (vs 5bf7d66, `ui/src`, README apart): **87 lines of code, 19 of comment (106 in all, under the 300)**, 11 blank, in `sections.tsx` (new), `home.tsx`, `organization/store.ts`, `place.ts`, `entry.ts`, `navigator.ts`. Tests: **100 lines of code, 2 of comment (102 in all: 0.96×)**, 10 blank, all in `pages.test.tsx` (five tests in a new block, one test moved from Home to the Connections page, the test link's address now carries its parameters).

## Verification

- **Gates** (once, at the head after the last code edit; `/tmp/lk9/gates.sh`): `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (six typechecks, `vite build`, `check-bundle`), `pnpm test` (**5,244 tests**, 146 files), `pnpm run test:scripts` (44 of 44); `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1` (15 packages): exit 0. `ui/vendor/**`, `ui/src/contract/**` and the lockfile are untouched.
- **Tests (5 new)**: the cards, their order, counts and rows (a folder by hand, by rule and both; a connection that is not listed is not counted; exactly five is no link); each link's target (the Connections card always, a folder above five, each view with its id); no card but the connections where the host keeps no saved data, and none while there is no connection; none before the first read and a key that never answers (the pins, the recent opens, the tags: no card; the folders: the connections alone; the views: the connections and the folders); a key that cannot be read (folders, tags, views, and the pins with the recent opens) leaves out only its cards and says why. One older test moved to the Connections page (it drew a menu on a Home that now waits for the tags it was never given).
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites; `/tmp/lk9/mutants.mjs`): **45 applied, 44 killed, 1 survived**: `useAnswered` that does not subscribe to the stores (T6): equivalent here, since the page reads the same stores through other hooks, which re-render it; the hook subscribes on its own to be right alone. They cover the gate (off, never over, one key enough, only the first key, each of the three keys dropped, an error not an answer, no store as a wait), the folders' and the views' waits, the effective membership, the limits (five, eight, six, four), each link's target, the counts, the empty words, the headings, the table names, the toggle, and the navigator's use of the view's parameters.

## The real run (2026-11-30, Chromium and WebKit, headless, 1440×900 and 1280×800, macOS arm64; server mode; native window not run)

Host `bin/Omniview-server` of lk-host2 via `scripts/ui-next-pods/host.sh`, private HOMEs and ports 48630 and 48640, a fresh host for each engine. Plugin: this head's `assets/` with LK8's Go binary (Go untouched). One kind cluster (`lk9`, v1.34.0, deleted after) under three names and eight contexts that cannot connect: **eleven connections, three connected, two failing** (prod-apse2 and staging-use1), **three pinned**, three opened lately, a tag and a color on one, **three folders** (Platform team: six by hand; EKS clusters: five by the rule `platform equals EKS`; Scratch: empty) and **two saved views** (EKS attention, Production cards). `/tmp/lk9/run.mjs`. **Chromium 58 of 58. WebKit 58 of 58.**

- **Every card as the mock**: Connections 11 (kind-lk9, prod-euw1, payments-prod, prod-use1, aks-westeurope, analytics-eu, docker-desktop, prod-apse2; View all 11), Platform team 6 (five rows; View all 6), EKS clusters 5 (five rows, no link), Scratch 0 (its line), Saved views 2. The page's `h1` and one `h2` for each card, a named region for each table, the list `Saved views`. The host's own landing check (`landing.mjs`: listed, state, version) passes on the Connections table.
- **Each way in lands right**: View all 11: every connection, no filter, All pressed; View all 6: the folder's chip and its six; EKS attention: its chip, the platform, Needs attention pressed, the two EKS connections that failed; Production cards: its chip, the search, the cards; a Meta-click on a view opens a new tab.
- **Pin and Unpin from a Home row** move docker-desktop to the fourth place and back with no reload, a second page follows each; **Folders ▸ Scratch** from a row turns the empty card into a table of one, the second page follows, and taking it out says why it is empty again.
- **No flash on reload** (three reloads in each engine, judged from a sampler at each animation frame and one at each batch of DOM changes): the five cards end as they should, **no state drew a card other than as it ends, none went away**. Control: the observer sees the flash it should on the baseline (5bf7d66): a plain reload draws the Connections card at 57 ms by name and at 77 ms in the home order, and with a key answered 700 ms late, in the order before the key. This build, with no delay and with each of the five keys answered 700 ms late (`/tmp/lk9/flash.mjs`): the pins, the recent opens or the tags late: nothing, then all five cards in one frame; the folders late: the Connections card, then the folders and the views together; the views late: the saved views appended; **no wrong frame, none gone, none above one that is not yet drawn**. In WebKit's first reload the saved views came 10 ms after the other four (appended).
- **A key that cannot be read** (a later version planted under each): `folders.v1`: Connections and Saved views, the folders' sentence; `views.v1` (malformed): Connections and the three folders, the views' sentence; `identities.v1`: Connections and Saved views (the folders' counts need the tags), the tags' sentence; the connections stay, 8 rows each time; all put back: all five cards.
- **1280×800 and 1440×900**: no table scrolls sideways, the document does not, all five cards.
- **Audit** (HTTP 4xx/5xx, console, page errors, failed requests): the only responses of 400 or more are **two 422s of `POST /wails/runtime`, method `servicewrapper.StartConnection`, body type `omniview:connection/failed`** in each engine (the Connect pressed on prod-apse2 and staging-use1); no other, no page error, no console error but the Wails banner, `/wails/custom.js net::ERR_ABORTED` and the calls a reload cancelled.
- **Load**: the load average was 14, 36 and 51 (1, 5 and 15 minutes) when the session began, and 5 to 7 during the runs; nothing was flaky.

Showcase (`~/Notes/omniview/landing-shots/`, 1440×900, both engines, 6 each): `2026-11-30_LK9_<what>-<engine>.png` for `home-connections-card-pinned-then-recent-then-by-name-and-view-all-11`, `home-folder-cards-view-all-6-an-empty-folder-and-the-saved-views-card`, `connections-opened-by-view-all-6-of-the-folder`, `connections-opened-from-the-saved-view-eks-attention-on-home`, `home-after-pin-docker-desktop-moves-up-with-no-reload`, `home-folders-key-unreadable-hides-only-the-folder-cards`.

## Kit gaps

- **No one-line compact empty**: `EmptyState` (`packages/kit/src/components/EmptyState/EmptyState.tsx:14,20-43`, `ui/node_modules/@omniviewdev/kit/dist/components/EmptyState/EmptyState.d.ts:6-7`) draws `compact` as a centred column (a glyph, the title, the hint); the mock's `H.compactEmpty` (shell-page-kit.js:312-316) is a left-aligned line of the title and the hint. `sections.tsx` composes `Stack` and `Text`.
- `SectionCard` is a plain `div` (`SectionCard.tsx:45`: the outline is its heading): a card with no table (an empty folder, the views) is a heading and no region.

## Observations (not fixed)

- The host's navigator draws its own `h2` named Connections (its group of connections) beside the card's: two `h2` of that name on the screen, one in `navigation`.
- A key the host never answers hides the cards that need it for at most 10 s (the runtime's `ANSWER_MS`, `pluginData.ts:26`) and then they draw: the phase is `error`.
- Harness: a second page of the host restores the first one's tabs (LK6), and a Meta-click on a link leaves an extra tab in the session.

## Not verified

The native window, Windows and Linux; a window narrower than 1280; 32 folders or 32 views, or a document near its cap; a keyboard-only pass and a screen reader (headings and names were read by role); the plugin on a host that predates `pluginData` on a real host (unit-tested: the Connections card alone, with its "View all N").

## Exit test

On a real host built from origin/main 1e9b152f4, in Chromium and in WebKit, with eleven contexts, three pinned, some recent, two failing, three folders (one by a rule, one empty) and two saved views: Home draws Connections, a card for each folder and Saved views in the mock's order with its counts, rows and "View all" where the mock has them; each link lands on the right narrowed page and a view opens at its parameters; Pin and Unpin move a tile with no reload and a second page follows; a reload draws no card in a wrong state; a key that cannot be read leaves out only its cards.
