# RV4-k8s: re-vendor host 8e4416abc and adopt what it brings (the pinned commands column, `inspector.hasRoom`, `CustomPageV1.subject`, `ConnectionV1.sourceName`)

Branch `landing/rv4-revendor`, cut from `feature/ui-next` at 49a1ed1b (LK17, #319). Host: a read-only worktree of origin/main 8e4416abc (`lk-host4`). Not pushed.

## Commits

- **Re-vendor** (`hack/vendor-host.sh ../lk-host4`; generated files only): the kit and runtime packs, `ui/vendor/HOST_COMMIT`, the lockfile integrity lines, `ui/src/contract/{v1,page}.ts`. The vite-plugin and points packs came out byte-equal.
- **Adoption** (22 product lines: 14 code, 8 comment; tests 32, 1.45 times):
  - `connectionPage` declares `subject: CONNECTION_PARAM` (`'id'`, the route parameter its menu item opens it with): the host names the connection in the tab, so two settings tabs read differently and follow a rename. LK11's gap for it is removed.
  - The Name and tags sheet: the Display name field's placeholder is the connection's `sourceName` when present (else `Original name`), and Reset to original name is offered only while `sourceName` is present, on a host that sends it.
  - Quick view: the item is unavailable with `The window is too narrow to show the quick view.` when `inspector.hasRoom?.()` is `false`; an absent member, or `true`, is today's behaviour.
  - The Connections table's actions column was already the kind the kit pins (`fit: 'fixed'`, `hideHeader`, no `sortKey`): no change.

## How an older host is told apart

The vendored contract has no version or capability the page can read. The host gives `sourceName` for every renamed connection, so the sheet takes the host as one that sends it when ANY connection in the handle's snapshot has `sourceName` (`sends`, `hooks.ts`, read when the editor opens). Where none has, a host that predates it and a host with nothing renamed look the same: the sheet keeps today's behaviour and offers Reset whenever the field has text. So the first rename on a fresh host is made with Reset offered for a connection that was never renamed (the real run saw it); from then on only the renamed connection has it. `inspector.hasRoom` was not used as the signal: LH7 shipped before LH8, so a host with one may lack the other.

## Tests (`pages.test.tsx`, `entry.test.ts`)

One for the placeholder and Reset in the three cases (renamed on a host that sends it, not renamed on one that does, nothing renamed anywhere: older); one for the Quick view item for `hasRoom` absent, true and false (state, reason, no record shown); `subject: 'id'` in the entry test. Mutants, one at a time, all killed: the placeholder not used; Reset's guard removed or inverted; `sends` always true or always false; `source` not passed; `hasRoom` ignored or read as `!== true` (7 failures); the item's `disabled` dropped; `subject` removed.

## Gates

`pnpm run lint`, `pnpm run build` (six typechecks, `vite build`, `check-bundle`), `pnpm test` (149 files, **5,305 tests**), `pnpm run test:scripts`; `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0 (Go unchanged).

## Real host (Chromium and WebKit, headless, server mode)

Host built from lk-host4 (`OMNIVIEW_UI=next task build:server`; `dist/.gitkeep` restored), the plugin from this head, one kind cluster (v1.34.0, deleted) as `prod-use1`, `prod-euw1`, `kind-rv4`, nine contexts that cannot connect. `/tmp/rv4/run.mjs`: **43 of 43 in each engine.**

- The sheet before any rename: placeholder `Original name`, Reset offered. After renaming `prod-use1` to `North prod`: Reset offered, emptied field shows `prod-use1` as its placeholder; for `prod-euw1`, never renamed: typed text, no Reset.
- Two Connection settings tabs: `Connection settings, North prod` (tip `Kubernetes › North prod › Connection settings`) and `Connection settings, kind-rv4`; renaming `kind-rv4` to `Lab kind` from its page changes its tab with no reload and the old name is gone from the strip.
- Connections with the quick view open at 1440 (region 752 px), 1280 (592) and 1280 with all eleven columns on (table 1500): the actions cell is `data-ov-pin="end"`, its right edge is the region's right edge (1058 / 898 / 898), the buttons stay there scrolled to the end, the 1 px inset edge line is drawn, the column has no `aria-sort`, and the one cell cut by the pin (Region at 1440, Kubernetes at 1280) is cut under the edge line.
- At 1000 px: Quick view is unavailable with the reason, pressing it shows nothing; back at 1440 it is available.
- Audit, both engines: HTTP 4xx = **1, a 422 `StartConnection`** (`omniview:connection/failed`, `staging-use1`, the one context that cannot connect and was pressed); `CANCELLED`: 0; activity-session 422: 0. Chromium also logs `custom.js net::ERR_ABORTED` at page loads, as before.

Showcase (`~/Notes/omniview/landing-shots/`, `2026-12-01_RV4_*-{chromium,webkit}.png`): `quick-view-beside-connections-1440x900`, `quick-view-beside-connections-1280x800`, `two-connection-settings-tabs-read-differently`, `name-and-tags-sheet-source-name-placeholder`.

## Closed gaps

LK11's (two settings tabs read alike) is removed from that note. LK14's (no source name on `ConnectionV1`: the placeholder, Reset only when renamed) and LK15's first two (no way to ask for room; the table loses its actions at 1280) are closed by this slice; those notes are left as the record of their time.

## Not verified

The native window, Windows and Linux; an older host on a real host (unit tests only); a window narrowed while the quick view is open (the host closes it; the page does not mirror that here).
