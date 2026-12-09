# Status: CV2-k8s (the Containers tab, v2: reveal a Secret key, and the richer pictures)

**State: in progress. Resume point is at the end of "Progress".**

- Goal: v2 of the richer container views, plugin side. `kubernetes.secret-value.v1` (Go) and Reveal on the Environment rows of a Secret; credential-named inline values masked by default; the Lifecycle's captions are the kit's `Timeline` caption; Security as a `Matrix` and a `LevelMeter`; a Configuration matrix (objects by containers: env, envFrom, mount, pull secret); a Volumes matrix; mounts as a `PathTree`; drift marks; the live `now` of the Startup timeline; the hatch that ran through the label of the template budget bars; the Secret page's Keys table with `SensitiveValue`. Owner decisions that bind it: reveal has no dialog (the press is the consent); a credential-looking inline value is masked by default; no explanatory UI; visuals over text and tables.
- Worktree: `~/Repos/omniviewdev/worktrees/container-views-k8s-v2`. Branch `feat/container-views-v2`, cut from `origin/feature/ui-next` `13eb7901f0` (v1, #367, merged). The PR is against `feature/ui-next`.
- Host: this PR depends on omniview#1028 (kit `SensitiveValue`, `Matrix`, `LevelMeter`, `PathTree`, `Timeline` `caption`; runtime `callAction`), which is open and not merged. `ui/vendor/` is vendored from its head (`73b74186b`, `hack/vendor-host.sh`, a clean detached worktree `~/Repos/omniviewdev/worktrees/container-views-host-v2`) in a commit of its own. Re-vendor from `main` with `hack/vendor-host.sh` once #1028 merges, and do not merge this PR before.
- Design: the lead's `container-views-design.md` (sections 6 to 10, v2), the host's `docs/ui-next/status/SEC1.md` (Reveal) and the security review of `callAction` (`callaction-review.md`; the plugin's items are I1 and I5).

## Progress

- 2026-12-09: host vendored from the head of omniview#1028 (`c74a7f2bd3`).
- 2026-12-09: Go, red first (`93f311ad2f`): 10 tests for `kubernetes.secret-value.v1` (declared on core Secrets only, one key and no other, the incarnation, a read of the cluster each time, errors with fixed text, ids and outcome in the trail). Then the action (`2b6366535d`). `GOWORK=off go test ./pkg/plugin/resource/... -count=1` passes; the CI's `golangci-lint` v2.15.0 with `--no-config` on the changed lines: 0 issues. Planted faults (no incarnation check, the key in the trail, every key returned, a list instead of a get) are each caught by the test that names it.
- Resume: the UI (below, in the order of the plan). Nothing of the UI is written yet.

## Decisions

- **I5 (the incarnation).** The action refuses a request with no incarnation, before it reads anything, and a Secret of another incarnation after one read (the UID and the data come from the same read, so there is no gap between the check and the value). The UI hands the UID of the record it read.
- **I1 (the MCP relay makes `action_<id>` tools of every non-streaming action).** The SDK's `ActionDescriptor` (v0.34.0) has no flag that withholds an action from the relay, so the plugin cannot exclude it from tool generation. What holds, and is recorded here for `SEC1.md` (the host's file): the descriptor is `Dangerous`; the relay's tool for it is `Destructive` like every non-read-only tool, so `confirmWithDefault` asks the user for each call unless the user set `Confirm: false` for that tool, and it is not offered at all under the default `read-only` preset. A flag in the SDK and the relay that excludes a value-revealing action is a host change, not made here.
- **No cache.** The action reads with a typed `Get` of the API server: not the informer cache a source fills (it holds whole Secrets), not a list. The UI keeps the answer in the component that asked (`SensitiveValue`), and the call is `callAction` (no query client, no notification, no activity record).
- **Telemetry.** One span (`kubernetes.secret.reveal`) and one info line (`kubernetes secret value read`) per call: the connection, the Secret's type, namespace and name, the duration and the outcome class. Never a value, the key that was asked for or the words of an error.
