# Status: CV1-k8s (the Containers tab: richer container views, plugin side, v1)

**State: in progress.**

- Goal: v1 of the richer container views, plugin side. A detail tab **Containers** on the Pod page and on Deployment, StatefulSet, DaemonSet, ReplicaSet, Job and CronJob (order Overview, Containers, Editor), built from the host's `NavList`, `Meter` and `Timeline` (omniview PR #1022). One switcher on the left (the Pod, or for a controller its Template, first; then init containers numbered and joined, containers, debug containers), one scroll of sections on the right: header, Resources, Ports, Lifecycle (probes and hooks), Environment, Mounts, Security, Runtime; the Pod entry adds Placement, Network and facts. No explanatory text anywhere: visuals, glyph plus word, reasons in tips.
- Worktree: `~/Repos/omniviewdev/worktrees/container-views-k8s`
- Branch: `feat/container-views`, from `origin/feature/ui-next` `b490aa9b`. The PR is against `feature/ui-next`.
- Depends on omniview#1022 (`NavList`, `Meter`, `Timeline`): not merged. The host is vendored from its branch head `36d5d8740` (`ui/vendor/HOST_COMMIT`, commit `8045958811`); re-vendor from `main` with `hack/vendor-host.sh` after the merge, and this PR then has no host revision of its own.
- Design: the lead's `container-views-design.md` (kept in the lead's session); owner decisions on the lead's questions: label **Containers**, order Overview, Containers, Editor; Config and secrets, Health checks, Requests and limits and Scheduling live in this tab and not on the Overview (a K59 errata of the mock, to be recorded by the lead); the Pod-wide facts are the first switcher entry; the default selection is the first failing container, else the first regular one; no explanatory UI; one component tree for a Pod and for the template of every controller.

## Progress

- 2026-12-08: design read; host vendored from #1022's branch (`36d5d8740`) with `hack/vendor-host.sh` from a clean detached worktree (`~/Repos/omniviewdev/worktrees/container-views-host`); one test of the Node shell confirmation followed the kit's chip (its words are in a span of their own).
- 2026-12-08: a private kind cluster (`cv1-lab`, Kubernetes v1.35.0, its own kubeconfig outside the repositories) holds the lab (`hack/containers-capture/lab.mjs`); the API server's own verdicts for 57 Pods (QoS class, Pod Security Standards warnings at baseline and restricted) are the oracle of the evaluators (`oracle.mjs` to `ui/src/podspec/fixtures/oracle.json`), and the lab's objects as the cluster holds them are `lab.json`.

## Dev tools

- `hack/containers-capture/lab.mjs`: prints the lab (namespace `cv1`: ConfigMaps, Secrets with synthetic values that carry `sentinel`, a Pod with two init containers (one a sidecar), two containers and a debug container (added with `kubectl debug`), one workload of each kind with the same template, and Pods that fail). `KUBECONFIG=<kubeconfig> node hack/containers-capture/lab.mjs | kubectl apply -f -`.
- `hack/containers-capture/oracle.mjs`: dry-runs 57 Pods in two namespaces that only warn about the Pod Security Standards (baseline and restricted) and keeps the defaulted object, its `status.qosClass` and the server's warnings: `ui/src/podspec/fixtures/oracle.json`.
- `hack/containers-capture/capture.mjs`: the lab's objects as the cluster holds them, Secrets projected as the plugin's backend sends them (a key and its size): `ui/src/podspec/fixtures/lab.json`.
