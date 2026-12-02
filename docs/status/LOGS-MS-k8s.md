# LOGS-MS-k8s: logs of a set of sources, on the SDK's log contract v2

Branch `wip/logs-v2`, on `feature/ui-next` at 086c111c (#331). Backend only; the UI half merges with it as one PR. Specification and running log: `docs/ui-next/status/LOGS-MS.md` of the main worktree. SDK: `github.com/omniviewdev/plugin-sdk` pseudo-version of its `wip/logs-v2` (`go.mod`).

## What changed

- **The plugin serves logs through the SDK's v2 manager and no longer through v1.** `pkg/plugin/logs` registers one kind of source, the container of a Pod (`container`), and a resolver for each of Pod, Deployment, StatefulSet, DaemonSet, ReplicaSet and Job. The v1 log lane is removed. A CronJob is refused. `plugin.yaml` declares `log.v2` in place of `log`.
- **Catalog.** A source is a container of a Pod that the workload controls (controller owner reference: the workload, or, for a Deployment, one of its ReplicaSets). One list per feed at open, then a watch from the version of the list, a new list when a watch cannot go on (410, an error event, a version that is gone). Defaults: regular containers on; init and ephemeral containers listed and off for a workload; every container of a Pod on. Rank: the pod that has been ready longest first (kubectl's order), then restarts, then age; a pod being deleted last.
- **Instance and restart.** A source's instance is its container ID. A restart gives the source a new instance, and the SDK writes a marker with how the old container ended (`OOMKilled (exit code 137)`) before the first line of the new one.
- **Failures.** The errors of the kind carry a class and no text of the cluster, and the SDK says the sentence of the class.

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

## Restart-following rule

The end of the follow stream of the current container is the end of its source only when nothing starts the container again. The kubelet ends a follow when the container exits, and a proxy, or a restart of the kubelet or the API server, ends it with the container still running. From the pod as the catalog last saw it, the end goes on (the stream fails `UNAVAILABLE`, the source keeps its slot, and is opened again) when:

- the container runs under that ID (the stream was cut), or
- a container with another ID has replaced it, or
- it exited or waits in a back-off, its pod is not being deleted and has not ended (phase Succeeded or Failed), and it will be started again: a rule of the container that matches its exit code restarts it; otherwise its own restart policy, or the pod's, decides: `Always` restarts; `OnFailure` restarts when the exit code is not 0 (or not known); an init container that is not a native sidecar takes `Always` as `OnFailure`; an ephemeral container is never started again.

Otherwise (the pod is gone or cannot be read, or the container ended for good) the clean end ends the source. A new container ID on the watch is a new instance: the source opens it from its start, with a marker that says how the old one ended. Finite reads, and reads of the previous container, never ask.

Why the slot matters: a clean end frees the slot, and the next waiting source takes it at once. The new container comes 10 seconds to 5 minutes later, and the source would wait behind sources that rank below it. A failed stream keeps the slot.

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

## Verification

`GOWORK=off GOTOOLCHAIN=local`: `go build ./...` and `go vet ./pkg/plugin/...` clean; `go test -race -count=1 ./pkg/plugin/logs/...` with and without `-short`, and `-race -count=20`, pass; `gofmt -l pkg/plugin/logs` is empty. Nothing under `ui/` changed. Each change of this slice is a red commit (a failing test) then the fix.
