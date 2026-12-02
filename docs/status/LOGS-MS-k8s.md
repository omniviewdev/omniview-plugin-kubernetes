# LOGS-MS-k8s: logs of a set of sources, on the SDK's log contract v2

Branch `wip/logs-v2`, on `feature/ui-next` at 086c111c (#331). The backend comes first in this file, and the UI is its last section; they merge as one PR. Specification and running log: `docs/ui-next/status/LOGS-MS.md` of the main worktree. SDK: `github.com/omniviewdev/plugin-sdk` pseudo-version of its `wip/logs-v2` (`go.mod`).

## What changed

- **The plugin serves logs through the SDK's v2 manager and no longer through v1.** `pkg/plugin/logs` registers one kind of source, the container of a Pod (`container`), and a resolver for each of Pod, Deployment, StatefulSet, DaemonSet, ReplicaSet and Job. The v1 log lane is removed. A CronJob is refused. `plugin.yaml` declares `log.v2` in place of `log`.
- **Catalog.** A source is a container of a Pod that the workload controls (controller owner reference: the workload, or, for a Deployment, one of its ReplicaSets). One list per feed at open, then a watch from the version of the list, a new list when a watch cannot go on (410, an error event, a version that is gone). Defaults: regular containers on; init and ephemeral containers listed and off for a workload; every container of a Pod on. Rank: the pod that has been ready longest first (kubectl's order), then restarts, then age; a pod being deleted last.
- **Instance and restart.** A source's instance is its container ID. A restart gives the source a new instance, and the SDK writes a marker with how the old container ended (`OOMKilled (exit code 137)`) before the first line of the new one. A container of a pod that is being deleted has none in a workload's session (see "Pods being deleted, and logs that are gone").
- **Failures.** The errors of the kind carry a class and no text of the cluster, and the SDK says the sentence of the class. The sentence a kubelet writes in place of a log it cannot read is not a failure and not a line: it ends the source (same section).

This slice (the fixes of the review `s5a-review-k8s`, notes N2, N3, N10, N11, N12, N13, N15):

1. **Lists at `ResourceVersion: "0"`** (pods and ReplicaSets, at open and at each relist). The API server may answer from its watch cache instead of reading etcd, and the watch that follows starts at the version of the list, so what the cache was behind on arrives on the watch.
2. **The dead match is gone.** `"does not have a host assigned"` is no longer read: an unscheduled pod gets an empty answer from pods/log, not a 400.
3. **A Bad Request of pods/log**, which the kubelet words as it likes:
   - on a request for the previous container: the source ends with `No previous instance`, whatever the text;
   - on a request for the current container: `"is waiting to start"` and `"is not available"` make the source not ready (pending, no slot); any other text, `"cannot be found - no logs available"` (a kubelet that has just restarted and does not know its pods yet) among them, is `UNAVAILABLE`: the SDK opens the source again, where `INVALID_REQUEST` failed it for good;
   - a 401 stays permanent (`UNAUTHORIZED`): the client stack of the plugin has no hook to refresh the credentials of a connection, so a request opened again would be refused again.
4. **A workload made again under its name ends its catalog.** A Deployment, StatefulSet, DaemonSet, ReplicaSet or Job that is deleted and made again has another UID, and its old pods and ReplicaSets, which the catalog follows by the old UID, go; the new ones are not its own. The catalog stayed empty and silent. Now, when the catalog becomes empty after having had sources, the plugin reads the workload once (a quorum read, not the cache): another UID, or no workload, closes the events, which the SDK reports as `CatalogStopped` in the session's summary. No watch was added. A workload that cannot be read (403, API server failure) is not known to be replaced and the catalog goes on; it is asked again the next time it becomes empty. No list or watch of the plugin holds the workload itself, so the UID of a relist or of the workload's own event is not a signal here. A Pod is never asked about: a Pod made again under its name is the same source again.
5. **The replay count of a container that is not running** (exited, or waiting to be started again in a back-off) counts a last record that has no line feed: the kubelet ends the follow of a dead container with it, and the SDK's reader takes it as a line. Before, the count was one short, the line was not flagged as replay, and caught-up fired one line early. The pod is read for this (the session's catalog, or one read at `ResourceVersion: "0"` when no session has it) only when the log ends in such a record.

## RBAC

Required, for every resource:

| Verb | Resource | For |
|---|---|---|
| `list`, `watch` | `pods` | the catalog (list at open and at relist, watch for the changes) |
| `get` | `pods/log` | every stream and every replay count |

Optional. Each has a fallback, and the session works without it:

| Verb | Resource | Without it |
|---|---|---|
| `get` | the workload (`deployments`, `statefulsets`, `daemonsets`, `replicasets`, `jobs`) | Its UID and its selector are taken from the resource data the session was opened with (`metadata.uid`, `spec.selector`). When the data has no UID or no selector the open fails `FORBIDDEN`. A workload made again under its name is not detected (the check cannot read it). |
| `list`, `watch` | `replicasets` (Deployment only) | The feed is given up, once, with a log line. A pod is the Deployment's when its controller is a ReplicaSet named `<deployment>-<pod-template-hash>`, as the Deployment controller names them. A pod of a ReplicaSet named otherwise is not a source. |
| `watch` | `pods` (with `list`) | The catalog is listed again after each backoff (0.5 s, doubling to 30 s, jitter of a fifth) instead of watched, and the denial is logged once. Changes show up to 30 s late, and each cycle is a list. |

`list` on `pods`, and `get` on `pods/log`, cannot be done without: an open fails `FORBIDDEN`, and a source whose `pods/log` is refused fails `FORBIDDEN` with the SDK's sentence for it.

## Cost on the API server

From the code and the tests' request counts; **not counted on a cluster**. A Deployment of 300 pods, one container each, with the limit at 20 (so 20 sources stream and 280 wait), and a single Pod with one container. The host always asks for replay markers, so each first opening of a source is two requests of pods/log: a finite read to count the replay, and the follow. The SDK paces openings at 10 at once, then 10 a second.

| Case | At open | Steady state |
|---|---|---|
| Deployment, 300 pods, limit 20 | 1 GET of the Deployment (quorum); 1 LIST of ReplicaSets and 1 LIST of pods (300 items, one response, `ResourceVersion: "0"`); 2 watches (ReplicaSets, pods; bookmarks); then 20 sources × 2 = 40 requests of pods/log, 10 at once and the rest in about a second | 2 watches and 20 follows, held open. 280 sources hold nothing. |
| Single Pod | 1 LIST of pods by `metadata.name` (`ResourceVersion: "0"`); 1 watch; then 2 requests of pods/log per container (a completed init container is a count and a stream to its end) | 1 watch and 1 follow per running container |

What happens in steady state, per event:

- **A watch closes** (the API server ends one after 30 to 60 minutes; a proxy may end it sooner), with events or without: 1 watch, from the last version seen. Bookmarks keep that version current on a quiet watch, so the resume is not a 410. No list, no backoff for a quiet close. A watch that is refused, or ends with an error event (410), is replaced after a backoff (0.5 s, doubling to 30 s, reset once a watch was established) and a list: 1 LIST and 1 watch.
- **A stream is cut** (a proxy, an API server or kubelet restart) with the container running: the pod says so from the catalog (no request), the stream fails `UNAVAILABLE`, the source keeps its slot and reconnects after 1 s, doubling to 30 s: 1 request of pods/log, with the time of the last line; a resume is not counted again.
- **A container restarts**: the same, until the new container ID arrives on the watch; while the pod is in CrashLoopBackOff each attempt is 1 request, up to one every 30 s, and the first opening of the new container is 2 (count, follow).
- **A source ends or is removed** and a waiting one takes its slot: 2 requests of pods/log.
- **The end of a follow** asks what it means from the session's catalog: no request. Only a kind that no session knows (a headless read of a pod a session never saw) reads the pod once (`ResourceVersion: "0"`).
- **A count of a log that ends in a record with no line feed**, for a follow: from the catalog, no request; otherwise 1 GET of the pod.
- **The workload is read** when the catalog becomes empty after having had sources: 1 GET each time. Never otherwise.
- **A Deployment's rollout** costs nothing of its own: the ReplicaSet watch and the pod watch carry it.
- The 300 pods are held in the plugin's memory as a list response until applied (one response, no paging: every item is needed), then as the catalog's sources.

### A Since reading

With a Since the UI's `openLogs` sends the since time and `tailBudget: 0` (explicit: the vendored runtime applies its default of 1,000 lines to an absent budget), so no tail limit is set and the whole range is read; the view's 100,000-line buffer is the bound, and its dropped-lines count is what the reader sees. Without a Since the request keeps the tail budget of 1,000. The backend then asks the API server for `sinceTime` and no `tailLines` at a source's first opening, at a restart of its container, and when a source joins later (promoted from waiting, or a new pod): each reads from the session's one absolute since time, bounded by the range itself, never by a tail. A resume (a reconnect, or a source selected again) keeps the SDK's own bounds: the second of its last line and a tail of 1,000, not the session's since time. The cost on the API server is one `pods/log` stream per streaming source, carrying the range's bytes, and no count read: a request with a since time and no tail returns `ErrReplayUnknown` without reading, so a large range is not read twice. The consequence is that for a Since reading the first screen does not wait for per-source caught-up marks: no source gets a replay count, no line is flagged as replay, and no `SourceCaughtUp` event is sent for it. Counted on the fake kubelet only, not on a cluster.

## Restart-following rule

The end of the follow stream of the current container is the end of its source only when nothing starts the container again. The kubelet ends a follow when the container exits, and a proxy, or a restart of the kubelet or the API server, ends it with the container still running. From the pod as the catalog last saw it, the end goes on (the stream fails `UNAVAILABLE`, the source keeps its slot, and is opened again) when:

- the container runs under that ID (the stream was cut), or
- a container with another ID has replaced it, or
- it exited or waits in a back-off, its pod is not being deleted and has not ended (phase Succeeded or Failed), and it will be started again: a rule of the container that matches its exit code restarts it; otherwise its own restart policy, or the pod's, decides: `Always` restarts; `OnFailure` restarts when the exit code is not 0 (or not known); an init container that is not a native sidecar takes `Always` as `OnFailure`; an ephemeral container is never started again.

Otherwise (the pod is gone or cannot be read, or the container ended for good) the clean end ends the source. A new container ID on the watch is a new instance: the source opens it from its start, with a marker that says how the old one ended. Finite reads, and reads of the previous container, never ask.

Why the slot matters: a clean end frees the slot, and the next waiting source takes it at once. The new container comes 10 seconds to 5 minutes later, and the source would wait behind sources that rank below it. A failed stream keeps the slot.

## Pods being deleted, and logs that are gone

Both come from the first run on a real cluster (kind, Kubernetes 1.35): a Deployment of 30 pods read at limit 20, then scaled to 3. The 27 pods that go spend their termination grace period (30 s) terminating. When the streams of the dying pods ended, the SDK gave their slots to sources of other dying pods that were waiting, and the containers of those were gone already. The kubelet answers a request for a container whose log is gone with HTTP 200 and a sentence as the body, `unable to retrieve container logs for containerd://<id>`. The viewer showed it as an ordinary log line, and, as the source then had a line with no timestamp to resume from, opened it again with "some lines may be missing".

### A workload's session does not open a pod that is being deleted

In the session of a Deployment, StatefulSet, DaemonSet, ReplicaSet or Job, a container of a pod that has a deletion timestamp has no instance (`Instance` is empty). The SDK treats a source with no instance as not openable (its scheduler, rule 6; its own tests cover a source that streams and one that waits for a retry, and this plugin's session tests one that waits for a slot):

- A source that waits for a slot leaves the queue and is `pending`: it is never promoted. A source that holds a slot and has no reader (it waits for its start, or for a retry) gives the slot back and is `pending`.
- A reader that is open is not stopped. It reads to the end of its stream, so the last lines of a container that is killed at the end of its grace period, which say why, are delivered. When the stream ends, whatever it ended with, the slot is free and the source is `pending`: the SDK's word for a source with no instance, not `ended`.
- The pod's sources stay in the default selection (a source the rule left out is stopped, with the lines it had not delivered) and keep their rank, last. The update that takes the instance away has no restart reason: nothing replaces the container.
- A Pod's own session is not changed. It asks for one pod by name, and a pod that is stuck terminating is where one looks to see why, so it is opened whatever it is doing.

What it costs, by the same rule: a read that does not follow (the headless read) skips the pods being deleted, which it lists as `pending`; a source of such a pod whose stream is cut is not opened again; and one that is switched off and on is not read again.

**In a rollout, terminating pods keep their slots until they are gone.** Their streams stay open for their last lines, and the SDK does not stop a stream because a source that ranks better waits (only a pin, or a lower limit, does). When the Deployment has as many pods as the limit, a new pod's source can wait for a slot for up to the termination grace period (30 s unless the pod says another). In the run, the open `pods/log` streams stayed at the limit, 20, for the 30 s that the old pods of a rollout spent terminating; that new pods waited for them is read from the limit and the rule, and was not looked for.

### A log that is gone ends the source

The kubelet of Kubernetes 1.35 says 200 before it hands the request to the container runtime, so what it writes when it cannot read the log is the body of a 200. The kind reads the first line of every stream (follow, finite, previous and a resume) and of every replay count, and when the whole line is one of these the source ends with the reason `The container's log is gone`: the viewer shows `ended: The container's log is gone`, no line is delivered, it is not a failure and not tried again, and a new container ID opens it again.

| First line of the stream | When the kubelet says it |
|---|---|
| `unable to retrieve container logs for <runtime>://<id>` | the runtime has no container with the ID the pod's status holds |
| `failed to try resolving symlinks in path "<path>": ... no such file or directory` (newer kubelets: `failed to resolve log path "<path>": ...`) | the link of the log file cannot be followed |
| `failed to open log file "<path>": ... no such file or directory` | the file of the log is not there |

The match is conservative. The plugin asks for timestamps in every read and the kubelet puts one before each line of a log, so a log never starts with one of these, and only the first line of the stream, whole, is looked at. A line of the application that says the same, a sentence that is not the first line, one that has the words and no `<runtime>://<id>`, and a refusal about the log file that is not "no such file or directory" (a permission denied) are all delivered. The start of a stream is held back only while it could still be one of these: the first byte of a log is a digit, so a log is handed on as it arrives, with nothing read ahead, and a follow of a container that has said nothing yet is not waited on for longer than before.

The replay count reads the same first line and ends the source the same way, so when markers are asked for a log that is gone costs the one request of the count, and its stream is not opened.

## Not verified on a real cluster

All of this ran against fakes: a fake clientset, a fake kubelet over HTTP, and the SDK's `logtest` harness on a fake clock. No kind cluster, no managed cluster, and no RBAC-restricted role was used. Taken from my reading of upstream source and not observed:

- The texts of the kubelet's 400s, that they are the same across runtimes, and that an unscheduled pod gets an empty answer.
- That a follow of a dead container ends with its last record that has no line feed (the fake does so; the kubelet's `ReadLogs` was not read for it).
- That a list at `ResourceVersion: "0"` is served from the watch cache, including with a field selector on `metadata.name`, and the scan an unversioned list costs on servers before 1.31. A cache that lags returns an older list, and the watch from its version brings the rest: not seen to.
- That watch caches send bookmarks to a client that asks, at the interval assumed, and how long the API server keeps a watch.
- That, in a back-off, a container's status keeps the ID of the one that died, and that the kubelet's follow then reads that container's log and ends.
- The order the garbage collector deletes a deleted workload's objects in, and the grace period of the pods. With foreground deletion the workload stays, with a deletion timestamp, until its pods are gone: the check then finds the same UID and the catalog is not asked again, so it stays open though the workload goes after.
- What a 401 at the expiry of a token does to a source in the host (it fails for good by the rule above).
- The numbers of the cost table: they are computed from the code and counted in fakes, not from the API server's metrics.
- The RBAC fallbacks against a role that denies them.
- The two rules of "Pods being deleted, and logs that are gone" have not been run on a cluster since the run that found what they answer. Of the sentences of a log that is gone, the run showed `unable to retrieve container logs for`; the two about the path are taken from the kubelet's source (v1.35.0; `failed to resolve log path` is the wording of its development branch), and that a kubelet writes them after a 200, as it does the first, is not observed. The development branch of the kubelet sends the first sentence before the 200, as a Bad Request, which the plugin takes for `UNAVAILABLE` and opens again, as it did before; it is not read as a gone log. That the sources of dying pods end `pending` and not `ended` is seen in tests only.

## Verification

`GOWORK=off GOTOOLCHAIN=local`: `go build ./...` and `go vet ./pkg/plugin/...` clean; `go test -race -count=1 ./pkg/plugin/logs/...` with and without `-short`, and `-race -count=20`, pass; `gofmt -l pkg/plugin/logs` is empty. Nothing under `ui/` changed in this part of the slice (the UI is the next section). Each change of this slice is a red commit (a failing test) then the fix. The same holds for the two rules of "Pods being deleted, and logs that are gone": each has a red commit and then its fix, and the unit tests of `goneGuard` came with its fix, as the type did not exist before it. The commands above were run after both.

## UI: the Logs of a Pod and of five kinds of workload

`ui/` only; no Go changed in this part. The commits, in order: the re-vendor (generated files only), the tests (red), the implementation, one small refactor that reads a workload's pod counts from the record's tree of values, and this section.

**The host the UI is built against.** `ui/vendor/HOST_COMMIT` is `0795bac050f7e365133f40cd2de51ffdad5ee720`, a commit of the host's branch `wip/logs-multi-source` (the kit's source chips and picker, the feed of a set of sources in the contract, `openLogSession` in the runtime's `ui/v1`). `hack/vendor-host.sh` ran against a clean detached worktree of that commit, as the procedure says, because the host's own checkout had other work in it. The kit and runtime packs, `HOST_COMMIT`, the lockfile's integrity lines and `ui/src/contract/{v1,page}.ts` changed; the vite-plugin and points packs came out byte-equal; nothing was edited by hand. **The commit is not on `origin/main`, and no remote branch of the host contained it when this was checked.** The plugin has to be vendored again from the host's main once the host's S2 to S4 are merged, before anyone can build this branch without that checkout. When this was written the host's branch had moved past that commit only in the fixture plugin (`ui-next/plugins/fixture`): nothing under `packages/`, the contract, the loader's list of shared names, the page types or the shell's registration, which is all the packs and the vendored files are made from.

### What changed

- **Pod logs on the session API.** `podLogTarget.open(options?)` opens `openLogSession` on the Pod's record (`k8s:/pods`), following, with a tail budget of 1,000 lines and no selection: the default one, which is every container, as the backend marks each of them default. No `target`, no `filter_labels`. The plugin imports `openLogStream` nowhere any more (the built bundle holds `openLogSession` and no `openLogStream`). One function, `openLogs` (`ui/src/logs/session.ts`), makes the request for the Pod and for the workloads. It maps what the host reopens a target with onto the request: `selection`, `limit` and `previous` as they are, and `since`, a `Date`, as `sinceTime`, the name the runtime reads (spreading the options would have lost the reader's Since without a word).
- **Logs on a Deployment, StatefulSet, DaemonSet, ReplicaSet and Job.** `workloadLogTarget` (`ui/src/logs/workload/target.ts`): the id is `<kind>/<connection>/<namespace>/<name>`, each part URI-encoded as the Pod's is and the kind the id of the kind's page (`deployment`, `statefulset`, `daemonset`, `replicaset`, `job`); the title is the name, the scope the connection's name, the resource `<Kind> <name>` with the kind's glyph and the page as it was opened for its route. `open` is `openLogs` on the workload's own resource (`k8s:apps/deployments`, `k8s:apps/statefulsets`, `k8s:apps/daemonsets`, `k8s:apps/replicasets`, `k8s:batch/jobs`), with the host's options. `workloadLogsCommand` is the command of the five pages. It is enabled when the host gave the page a panel handle, the page holds the current record of the workload and the workload has pods; otherwise it is disabled, with the first that applies of `This version of Omniview cannot show logs here.`, `Logs need the current <Kind> in this connection.` and `This <Kind> has no pods, so it has no logs to read.`
- **When a workload has pods.** When a count of its status that names pods is above zero; the API leaves a count that is zero out, so an absent one is zero, and an object with no status has none. `status.replicas` for a Deployment, StatefulSet and ReplicaSet; `currentNumberScheduled` and `numberMisscheduled` for a DaemonSet; `active`, `succeeded`, `failed` and `terminating` for a Job (a Job that never started, a suspended one, has none). Each kind says its counts in its own `detail.ts` and wires `workloadLogs(definition, counts, input)` as its `KindDetail.useActions`, so the generic page knows no kind. With Logs done, the sentence of the commands that are not available yet no longer names it: a Deployment and a StatefulSet say `Scale, Restart and Delete`, a DaemonSet `Restart and Delete`, a Job `Delete`, and a ReplicaSet has none.
- **What the page tells that hook.** `KindActionsInput` carries the plugin, the page's route, the namespace and the connection's name, beside the page, the name, the panel and the current record it had.
- **A CronJob keeps its Logs entry unavailable, and says why.** The entry is in the overflow menu and is disabled with `Logs are not available for a CronJob. Open one of its Jobs.` An item of a layout's menu (`KindMenuItem`) can state its own reason; the others stay disabled with none.
- **One card for both.** `logsCard` (`ui/src/logs/card.ts`, in place of the Pod's card): Connection and Namespace for a Pod, and Connection, Namespace and Kind for a workload, told apart by the page in the session's route. The Pod no longer says `Container: All containers`: the host appends its Sources fact.
- **The press is shared.** `NO_PANEL` and `logsCommand` (`ui/src/logs/command.ts`) are what the Pod's and the workloads' commands use; the Pod's keeps its own reason (no container has started).

### Verification

In `ui/`, against the re-vendored packs: the baseline before any code change was `pnpm run typecheck` clean, `pnpm run lint` clean and `pnpm test` 155 files and 5,388 tests passing. After the change: `pnpm run typecheck` (six projects) and `pnpm run lint` clean; `pnpm vitest run src/logs src/pod src/kinds src/entry.test.ts` 115 files and 4,576 tests passing; `pnpm run build` (typecheck, `vite build`, `check-bundle`) passing, with the bundle importing `@omniviewdev/kit`, `@omniviewdev/runtime/ui/v1` and React and exporting `contributionV1`. The tests are red first: the red commit fails 13 files (the new modules do not exist; the Pod's target still opens `openLogStream`, which the test's recorder throws on; the five pages still say Logs is not available yet).

### Not verified

- **Nothing ran in the host's window.** No Logs command was pressed in the real shell and no session was seen: the panel handle and `openLogSession` are recorders in the tests. The one exception, run once and not kept: the vendored runtime's real `openLogSession` took the request this code makes, with and without the host's options, without refusing it. The strip, the picker, the card and the Since and Previous reopening are the host's, built against the same vendored contract, and were not drawn with this plugin's targets.
- **The default selection is the backend's.** That every container of a Pod, and the regular containers of a workload's pods, are the default sources is what the backend's tests say; the UI sends no selection to check it against.
- **The counts that say a workload has pods** come from the API's reference (which status counts exist, and that a zero is left out), and the tests' objects are built from it, not read from a cluster. Two edges follow, the first from my reading of the upstream controllers and not observed: `status.replicas` does not count the pods that are being deleted or have finished, so between a scale to zero and the removal of the last pod Logs is disabled while a log could still be read; and a Job whose pods were removed but whose status still counts them has Logs enabled and an empty session.
- **Logs is disabled while the page reads the workload again, and while a failure stays beside it,** on the five pages, because the generic page gives a kind's actions only the current record (`Logs need the current <Kind> in this connection.`). The Pod's page does not have this rule: it opens from the record it holds. The identity line prints the reason of the first labelled command that has one, so on a Deployment, StatefulSet and DaemonSet the Logs reason is the button's description and not the line's; on a ReplicaSet and a Job, where Logs is first, it is the line's. None of it was seen in the window.
- **Not run:** `pnpm run test:scripts`, the whole `pnpm test` after the change (the directories not named above were not touched), the managed dev loop, and the host's archive smoke.

- **Re-vendored 2026-12-02 from host `fdec7468d1c670913a63f3f1b67361a9638bce70`** (the tip of `wip/logs-multi-source`, taken from a clean detached worktree with `hack/vendor-host.sh`): the kit and runtime packs, `HOST_COMMIT`, the lockfile's integrity lines and `ui/src/contract/{v1,shell,page,definition,detailDefinition}.ts` changed, the vite-plugin and points packs came out byte-equal, and no source of the plugin needed a change. In `ui/`: `pnpm run typecheck` (six projects) and `pnpm run lint` clean, `pnpm test` 160 files and 5,518 tests passing, `pnpm run build` passing (bundle imports `@omniviewdev/kit`, `@omniviewdev/runtime/ui/v1`, React; exports `contributionV1`). Not run: `pnpm run test:scripts`.
