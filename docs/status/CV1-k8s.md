# Status: CV1-k8s (the Containers tab: richer container views, plugin side, v1)

**State: in progress.** The decoder and the models of every area are done and green; the views, the reader on the kind definitions and the check on the real surface are not (see "Not done").

- Goal: v1 of the richer container views, plugin side. A detail tab **Containers** on the Pod page and on Deployment, StatefulSet, DaemonSet, ReplicaSet, Job and CronJob (order Overview, Containers, Editor), built from the host's `NavList`, `Meter` and `Timeline` (omniview PR #1022). One switcher on the left (the Pod, or for a controller its Template, first; then init containers numbered and joined, containers, debug containers), one scroll of sections on the right: header, Resources, Ports, Lifecycle (probes and hooks), Environment, Mounts, Security, Runtime; the Pod entry adds Placement, Network and facts. No explanatory text anywhere: visuals, glyph plus word, reasons in tips.
- Worktree: `~/Repos/omniviewdev/worktrees/container-views-k8s`
- Branch: `feat/container-views`, from `origin/feature/ui-next` `b490aa9b`. The PR is against `feature/ui-next`.
- Depends on omniview#1022 (`NavList`, `Meter`, `Timeline`): not merged. The host is vendored from its branch head `3c3bfd36ef` (`ui/vendor/HOST_COMMIT`, commit `4296cd04f7`, after `8045958811` at `36d5d8740`); re-vendor from `main` with `hack/vendor-host.sh` after the merge, and this PR then has no host revision of its own.
- Design: the lead's `container-views-design.md` (kept in the lead's session); owner decisions on the lead's questions: label **Containers**, order Overview, Containers, Editor; Config and secrets, Health checks, Requests and limits and Scheduling live in this tab and not on the Overview (a K59 errata of the mock, to be recorded by the lead); the Pod-wide facts are the first switcher entry; the default selection is the first failing container, else the first regular one; no explanatory UI; one component tree for a Pod and for the template of every controller.

## Progress

- 2026-12-08: design read; host vendored from #1022's branch (`36d5d8740`) with `hack/vendor-host.sh` from a clean detached worktree (`~/Repos/omniviewdev/worktrees/container-views-host`); one test of the Node shell confirmation followed the kit's chip (its words are in a span of their own).
- 2026-12-08: a private kind cluster (`cv1-lab`, Kubernetes v1.35.0, its own kubeconfig outside the repositories) holds the lab (`hack/containers-capture/lab.mjs`); the API server's own verdicts for 64 Pods (QoS class, Pod Security Standards warnings at baseline and restricted) are the oracle of the evaluators (`oracle.mjs` to `ui/src/podspec/fixtures/oracle.json`), and the lab's objects as the cluster holds them are `lab.json`.
- 2026-12-08: the host was re-vendored at `3c3bfd36ef`, the head of #1022 that fixes the review of the three parts (`NavList` takes an `id` like `Tabs` and a `queued` status, `Timeline` a `unit` and a `metaWidth`, `Meter` a `valueWidth`).
- 2026-12-08: the decoder and the models are green (red tests first, `54d86020cc`; implementation `2741de9b0b`): the whole spec of a container and of the Pod, the image reference, the command line, the environment (precedence, `$(VAR)`, a Secret's key and size only, the objects that are missing, optional, denied or being read, the filter), the resources and the QoS class (equal to the server's for all 64 Pods), the init peak and the Pod budget, the probes and the hooks as timelines, the Pod Security Standards (equal to the server's baseline and restricted warnings for all 64 Pods, with the user-namespace exemption the oracle showed), the ports, the mounts, the placement, the facts, the switcher and the entry the tab opens on. Ran in `ui/`: `pnpm run typecheck` (passes), `pnpm run lint` (0 errors; the 3 warnings of `discovered/page.tsx` were there before), `pnpm test` (200 files, 6644 tests, all pass). Not run: `pnpm run test:scripts`, `pnpm run build`.
- 2026-12-08: red tests committed (`cab5abe873`) for the reader on the kind definitions (`KindDetail.podTemplate`), the registration of the Containers tab on the Pod and the six workloads with its count, `useReferencedObjects`, the selection store and the queued state of a Pending entry. Next: their implementation, then the views.

## Dev tools

- `hack/containers-capture/lab.mjs`: prints the lab (namespace `cv1`: ConfigMaps, Secrets with synthetic values that carry `sentinel`, a Pod with two init containers (one a sidecar), two containers and a debug container (added with `kubectl debug`), one workload of each kind with the same template, and Pods that fail). `KUBECONFIG=<kubeconfig> node hack/containers-capture/lab.mjs | kubectl apply -f -`.
- `hack/containers-capture/oracle.mjs`: dry-runs 64 Pods in two namespaces that only warn about the Pod Security Standards (baseline and restricted) and keeps the defaulted object, its `status.qosClass` and the server's warnings: `ui/src/podspec/fixtures/oracle.json`.
- `hack/containers-capture/capture.mjs`: the lab's objects as the cluster holds them, Secrets projected as the plugin's backend sends them (a key and its size): `ui/src/podspec/fixtures/lab.json`.

## Not done

- The reader on the kind definitions (`KindDetail.podTemplate`, memoized per record) and the registration of the **Containers** tab on the Pod page and on the six controllers (tab between Overview and Editor, its count).
- The hook that reads the ConfigMaps and the Secrets the containers name (`useReferencedObjects`), and the plugin-side store of the selection per (connection, namespace, name).
- The views: the switcher on `NavList` (the kit's new `id` and `TabPanel`, `queued` for a Pod that is pending), the Pod entry (placement, network, facts, the template's labels and annotations), and a container's header (Logs, Shell), Resources (`Meter`), Ports (Forward), Lifecycle (`Timeline`), Environment, Mounts, Security and Runtime, with their CSS module and the `expectNoProse` guard in their tests.
- The check on the real surface (host with the plugin linked against `cv1-lab`), the dark screenshots in `docs/status/CV1-k8s/`, and the pull request.

## Not verified

- Nothing of the tab has been seen in the host: there is no view yet. The models are held to the lab's real objects and to the API server's verdicts, in tests only.
- The denied state of the environment (a person who may not read Secrets) has been tested on the model only, against no real cluster role.

## Backend catalog

- B-34: revealing a Secret's value is not offered: the backend sends a key and its size, and the environment model never has a value.
- B-33: live usage of a container (processor and memory now) is not read: the resources model has what the spec says (requests, limits, the QoS class, the Pod's budget) and no usage.
- Tab deep link: the host does not offer a link to a detail tab; a Pod's list row opens the Overview.
