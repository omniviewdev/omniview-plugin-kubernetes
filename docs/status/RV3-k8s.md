# RV3-k8s: re-vendor host 8280a0d67 (LH3b rename on `ConnectionsHostV1`, `useConnections` following the sync, the aborted Wails call, activity and SDK changes)

Branch `landing/rv3-revendor`, cut from `feature/ui-next` at 3847b22d (LK9, #310). Host: a read-only worktree of origin/main 8280a0d67 (`lk-host3`). Not pushed.

## What changed

- **Re-vendor commit** (`hack/vendor-host.sh ../lk-host3`, generated files only): the runtime pack (`omniviewdev-runtime-0.7.4.tgz`), `ui/vendor/HOST_COMMIT`, its lockfile integrity line, and the contract types `ui/src/contract/{v1,page}.ts` (`v1.ts` gains `ConnectionsHostV1.rename?(key, name)`, LH3b; the page header carries the new commit). The kit, vite-plugin and points packs came out byte-equal.
- **No product, test or script line changed.** Nothing in `ui/src` uses `rename`; the page that draws the name field is LK14.

## Gates

`pnpm install --frozen-lockfile`, `pnpm run lint`, `pnpm run build` (six typechecks, `vite build`, `check-bundle`), `pnpm test` (5,244 tests), `pnpm run test:scripts`; `GOWORK=off GOTOOLCHAIN=local go build ./...`, `go vet ./...`, `go test ./... -count=1`: exit 0.

## Real host (Chromium and WebKit, headless, 1440x900 and 1280x800; server mode)

Host built from lk-host3 (`OMNIVIEW_UI=next task build:server`; `dist/.gitkeep` restored), plugin built from this head, one kind cluster (v1.34.0, deleted after) as three connections and eight contexts that cannot connect. The LK9 landing harness (58 of 58 checks in each engine: Home, the folder, rule and view pages, reload, the two viewports) and one extra scenario (Connections all / folder / rule folder, the connected cluster's Overview, its Pods list): all pass in both engines.

Audit, both engines, harness and extra: HTTP 4xx/5xx = **2 in each run, both `422 POST /wails/runtime` of `StartConnection` with body type `omniview:connection/failed`** (prod-apse2 and staging-use1, the contexts that cannot connect). `omniview:cancelled` / `CANCELLED`: 0. `activity session unavailable`: 0. The LK9 run on lk-host2 saw the same two. WebKit no longer shows the `pageerror ... /wails/runtime due to access control checks` lines that a reload used to leave (0 in the harness's reloads); Chromium still shows `custom.js net::ERR_ABORTED` at page loads, as before.

## Allowances the host fix may make dead

- `hack/sort-proof/proof.mjs:16-17,179-181,282,395-400`: counts a read the page cancelled (`omniview:cancelled`, a 422) apart from errors and drops one console `status of 422` line for each. With the aborted fetch no such 422 should reach the page. Not removed: it is a manual proof against its own host build (`hack/sort-proof/build-host.sh`), not run here, so not shown dead.
- `ui/src/kinds/state.ts:54-58` and `state.test.ts:133-139` (`isCancelledError`): the hook-level cancel of a read on a connection change; client-side, not the host's 422. Still live.
- No test or script of the plugin names `activity session unavailable` (only LK2's note, `docs/status/LK2-k8s.md:109`, records it).
- Outside the repo, the LK9 harness (`/tmp/lk9/run.mjs`, the `noise` regex of the `pageerror ... access control checks` and `status of 422` lines, and "the calls a reload cancelled") is dead on this host for the first and held only by the two StartConnection console lines for the second.

## Not verified

The native window, Windows and Linux; the rename field itself (LK14); the sort proof on this host.
