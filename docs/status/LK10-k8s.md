# LK10-k8s: organize (Move up and Move down for the folders and the saved views, in the `…` menus of Home's cards; the collapse of a card remembered)

Branch `landing/lk10-organize`, cut from `feature/ui-next` at 3847b22 (LK9, #310; the remote's head, fetched at the start: unmoved). Host: the read-only worktree `lk-host2` at 1e9b152f4 (not re-vendored; Go untouched, LK8's plugin binary). Slice LK10 of `landing-held-plan.md` (§4.5, §5), with the owner's decision: reordering is by Move up and Move down, **no drag and drop**, so the plan's one sheet (a collection select, rows with Move up and Move down, Save order) is not built.

## The mock's organize surface (read first: k8s-organization-ui.js `menuItems` and `reorderForm`, k8s-connections.js `organizationItems` and `homeCards`, core.js `reorder`) and what is built

| Mock | Built |
|---|---|
| The header overflow: `Organize folders…`, `Organize saved views…`, `Organize Home sections…` (each disabled below two items, one for sections), one sheet with a collection select, a list that lifts with Space and moves with the arrows or `Move Up` / `Move Down` in the item's menu, `Save order`, `Discard changes` | **Move up / Move down in the `…` menu of the item itself** (owner's decision): each move is saved at once, no draft. No sheet, no header items |
| Folder card `…`: `Edit folder…`, `Reorder folders…`, `Delete folder…` | `Open`, `Edit folder…` (the existing sheet), `Move up`, `Move down`, `Delete folder…` (the existing question), the moves behind their own separator and Delete behind another; no Move up for the first, no Move down for the last, none for the only one |
| Saved view row `…`: `Apply view`, `Rename view…`, `Replace with current view…`, `Reorder views…`, `Delete view…` | `Open`, `Rename…`, `Move up`, `Move down`, `Delete…` (the existing dialogs). No Replace: it needs the Connections page's place and stays in that page's overflow |
| The order of the cards is `sections`, a list of its own that holds the Connections card among the folders; the person orders it in the third collection | **Not built.** The folder cards follow the FOLDER order (one order, not two); the Connections card stays first and Saved views last |
| Collapse of a card is saved (`section.collapse`, in the organization document); the Saved views card has no toggle | Remembered: a folder's card by `collapsed: true` on the folder's own object (`folders.v1`); the Connections card by `connectionsCollapsed: true` in `organization.v1` (the pins' document). **Saved views: no toggle, as the mock's**. Both are additive optional members inside version 1 (`schema.ts` rule) |
| Sections can be hidden | No: the mock hides none either (`recent`, `pinned` and `browse` are kept in the model and not drawn); nothing to hide here |
| The reorder control says `<label>, position k of n` while lifted and `<label> moved` on a drop | A polite live region says `Platform team moved to position 2 of 3` once the move is saved and drawn; said for the person's own moves only |

## What it does

- **`movedPast` (`schema.ts`)**, used by `moveFolder(id, way, next)` and `moveView(id, way, next)`: field-level operations on the fresh document. They put the item on the `way` side (`up`: before, `down`: after) of `next`, the item the person saw beside it, **and move no other item**: every item of the stored array stays, the ones this build cannot read and every member it does not know in the order they were in. **Under concurrency** (the operation runs on the document as the host holds it, again on what won after a conflict): a move another window made already is made ONCE (the item is on that side already: nothing to change), a move of an item or past one that is gone does nothing (never brought back, nothing corrupted), a move past a folder that is not next to it any more puts the item past that folder wherever both are. It is registered in `operations`, so the round-trip tests of `folders.v1` and `views.v1` hold it to returning what it does not know.
- **The order of each list IS the stored array order** (confirmed: `make` in `folders.ts` and `views.ts` reads `stored` in order): the navigator, Home's cards and the Folders submenu (the one picker) follow it; a test holds the navigator to the stored order, not by name.
- **After a move** (`organize.ts`): the item's `…` has the focus back (a moved card is re-inserted by the engine, and a node that is moved loses its focus), so Enter opens its menu again and the keyboard user presses again; the live region says the place, read from the document the operation made (the one that was saved), so a move that came to nothing says nothing. A move the host refused is told in the page's notice (`Couldn't move <name>.` and the sentence).
- **Navigator**: its nodes have no menu (`ui/src/contract/shell.ts:32-55`: id, label, icon, count, status, tone, expanded, children) and no host capability was added: the Move items are on Home only. **Closes LK9's difference 1 in part**: a folder that lists all it holds now has a way into its page (`Open` in its menu, through `context.openPage`; a host without it has no Open).
- Hidden without `pluginData`: no `…`, no live region, and the Connections card keeps its collapse in the page as before. Privacy unchanged: nothing is logged and no contributor is asked (a test holds the console and the extension menu through a move, a collapse and a delete).

## Differences from the mock (every one I see)

1. No organize sheet, no header items, no draft, no `Save order` / `Discard changes`; no drag and no Space-lift (owner's decision).
2. The Connections card cannot be moved among the folder cards (see the table); Saved views is last.
3. A move of a view past the fifth row takes it out of the card (the card lists five of N, as the mock's): its `…` is gone, so the focus cannot go back to it; the navigator lists all of them.
4. The mock's `Open` of a folder card is not there (its card menu has none); this one has it, as the owner's list says.
5. The Connections page has no Move items in its header overflow (not asked).

## Size

Product (vs 3847b22, `ui/src`, README apart): **173 lines of code, 27 of comment (200 in all, under the 300)**, in `organize.ts` (new, 88 + 8), `schema.ts`, `folders.ts`, `views.ts`, `store.ts`, `home.tsx`, `sections.tsx`, `parts.tsx`, `hooks.ts`, `landing.module.css`. Tests: **271 lines of code, 9 of comment (280 in all: 1.40×)**.

## Verification

- **Gates** (once, after the last edit): `pnpm install --frozen-lockfile`, `pnpm run lint` (clean), `pnpm run build` (six typechecks, `vite build`, `check-bundle`), `pnpm test` (**5,257 tests**, 146 files), `pnpm run test:scripts` (44 of 44), `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0. `ui/vendor/**`, `ui/src/contract/**` and the lockfile are untouched.
- **Tests (new)**: the operations (edges, unreadable items and members kept in place, past what is gone or itself, the same move in two windows made once, a window that took the neighbour out), the round trip over every operation (`moveFolder`, `moveView`, `collapseConnections`, `editFolder` with `collapsed`), the menus (shapes with and without `openPage`, Open's parameters), the move through the card (order, cards, the Folders submenu, a second window, focus, the sentence, nothing said for another window's move), the stale menu (another window made the move already / took the neighbour out), a failed save told, the editors opened from the menus, the collapse remembered (own objects, reload, another window, no saved data), a kept-alive second page, the console, and the navigator in the stored order.
- **Mutants** (a scratch copy of `ui/`, one exact-string change at a time, the landing's and the sidebar's suites; `/tmp/lk10/mutants.mjs`): **62 applied, 60 killed, 2 survived**: the focus restore (`useLayoutEffect` deps `[]`; the control not told which item it is). Both are the same gap: **jsdom keeps the focus of a moved node even with a stand-in that blurs it on `insertBefore`**, so no unit test shows the restore is needed. The real runs assert that the focus is on the moved item's `…` after each move in both engines; a build without the restore was NOT run there (the scratch build failed), so [INFERENCE] the restore is needed in the engines, not shown.
- **The real run** (2026-11-30, Chromium and WebKit, headless, 1440x900, macOS arm64; server mode; native window not run): host `bin/Omniview-server` of lk-host2 via `scripts/ui-next-pods/host.sh`, private HOME and ports 48730 and 48740, a fresh host for each engine, one kind cluster (`lk10`, v1.34.0, deleted after) under three names and eight contexts that cannot connect: eleven connections, three connected, two failing, three pinned, **three folders and three saved views**. `/tmp/lk10/run.mjs`. **Chromium 68 of 68. WebKit 68 of 68.**
  - Menus' shapes (the first without Move up, the last without Move down, Open, the editors), one polite live region (role status, a 1 px box).
  - **Platform team moved down twice by the keyboard** (the button focused, Enter, the arrows, Enter): the focus is on its `…` after each, the region says `Platform team moved to position 2 of 3` and `... 3 of 3`, Home's cards, the navigator and the stored array follow, every folder object is as seeded. A view moved up by the keyboard (`Production cards moved to position 1 of 3`); Scratch moved up by the mouse. **A second page follows with no reload and says nothing**; a reload keeps the order on both pages.
  - **A folder deleted in a second page while the first page's menu is open, then Move pressed**: the menu stays open, the press changes nothing (the neighbour is gone), no notice, nothing said, no console error, the stored order is what the other page left.
  - Edit folder… (the sheet, with the folder's name), Delete folder… (its question, Cancel changes nothing), Rename… (the view's name; a rename keeps its place and its other members), Delete… (its question); Open on a folder and on a view opens the Connections page narrowed to the folder and at the view.
  - Collapse: the folder's own object gets `collapsed: true` and no other folder does, the pins' document gets `connectionsCollapsed: true` and its pins, a second page shows both with no reload, a reload shows them as left, expanding writes back what was there before.
  - **Audit** (HTTP 4xx/5xx, console, page errors, failed requests): the only responses of 400 or more are **two 422s of `POST /wails/runtime`, `servicewrapper.StartConnection`, body type `omniview:connection/failed`** in each engine (the Connect pressed on prod-apse2 and staging-use1); no other, no page error, no console error but the Wails banner, `/wails/custom.js net::ERR_ABORTED` and the calls a reload cancelled.
  - Harness: the host saves the tab's route a moment after the page is at it, so a reload right after leaving a page restores the earlier one (the first WebKit run failed one phase on it; the script now waits before a reload).

Showcase (`~/Notes/omniview/landing-shots/`, 1440x900, both engines, 5 each): `2026-11-30_LK10_<what>-<engine>.png` for `home-folder-card-menu-open-with-open-edit-move-up-move-down-delete`, `home-platform-team-moved-down-twice-its-focus-stays-and-the-navigator-follows`, `home-saved-views-reordered-production-cards-moved-up-and-its-menu-button-focused`, `home-edit-folder-sheet-opened-from-the-card-menu`, `home-collapsed-cards-remembered-after-a-reload`.

## Kit gaps

- **No announcer**: the kit exports no live-region or visually-hidden part (`ui/node_modules/@omniviewdev/kit/dist/index.d.ts`: none found), so `landing.module.css` draws a 1 px live region. The DOM holds a second polite region outside the page's panel ([INFERENCE] the shell's), which a plugin cannot reach.
- **`IconButton` takes no `ref`** (`dist/components/IconButton/IconButton.d.ts:25-28`: closed props, `data-*` passes through), so the focus is given back by a `data-organize` lookup scoped to the page's own element (a second page of the window may be kept alive and draw the same folders).
- **No list that reorders** (the owner knows: Q5); `ShellTreeNode` has no menu (`ui/src/contract/shell.ts:32-55`).

## Observations (not fixed)

- With the React Compiler's lint (`react-hooks/refs`, `immutability`) a hook cannot hand a ref out in its result or write to a ref it was given; the live region's text is state, and the ref is the page's own.
- In jsdom (not run on the real host) the kit's menu is dismissed when its trigger leaves the page: a card deleted in another window takes its open menu with it, so the "mover deleted while its menu is open" case cannot be pressed there; on the real host the menu of a card whose NEIGHBOUR was deleted stayed open (the case the run presses).

## Not verified

The native window, Windows and Linux; a window narrower than 1280; 32 folders or 32 views; a screen reader (the live region's role and text were read from the DOM); a build without the focus restore on the real host (above); the plugin on a host that predates `pluginData` on a real host (unit-tested).

## Exit test

On a real host built from origin/main 1e9b152f4, in Chromium and in WebKit, with three folders and three views: move a folder down twice by keyboard (focus stays, the live region says the place), Home and the navigator follow, a second page follows with no reload, a reload keeps the order; move a view up; delete a folder in a second page while the first page's menu is open and press Move: nothing breaks; the card menus' Edit, Rename and Delete open the right dialogs; a collapsed card is still collapsed after a reload.
