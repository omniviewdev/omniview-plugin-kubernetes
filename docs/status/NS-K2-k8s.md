# NS-K2-k8s: Node shell failures in the terminal, and what K1's review left for K2

Branch `nodeshell/k2-failures`, on `feature/ui-next` at 3d9e57b2 (K3's Node shell action; SDK v0.26.0). Slice K2 of `node-shell-connection-settings-plan.md` with the items of `NS-K1-k8s.md` that were left for it. Plugin Go only (`pkg/plugin/exec/node_handler.go`, `node_start.go`): no UI, host or SDK change.

## How a failure reaches the terminal

- `runNodeShell` calls `started()` once its input is checked, so the handler returns at once and the session exists. What the handler refuses before that (invalid Node, image or namespace; no route; a lease that is refused) is still an error, which the host shows as "The resource shell could not start.": the only path the Pod shell has.
- The work starts when the tab's first resize arrives, with a 2 s fallback. The host attaches inside its create call and fails the launch if the session has ended by then (`attachResourceProcess`, host `c660ab475`), and what is written before the attach only reaches the replay.
- Lines go to the session's tty, ended by `\r\n` (the SDK's slave is raw). A start that fails writes one label and returns nil: the session ends cleanly (host state `ended`), not by an error (host: "The resource shell failed."). A shell that started and then fails still ends by its error, as before.
- No UI or host capability was needed.

## Lines, as built

| When | Line |
|---|---|
| Start | `<pod> · <namespace> · <image>` |
| Create: 403 whose message says `cannot create resource` (RBAC) | `Not allowed · pods in <namespace>` |
| Create: any other 403 (PodSecurity, a webhook, a quota) | `Blocked by policy · <namespace>` |
| Create: 404 | `No namespace · <namespace>` |
| Node Get before the create: 404 | `No such node · <node>` |
| Node Ready is not True, or the Node has no Ready condition | `Node not ready · <node>` |
| `ErrImagePull`, `ImagePullBackOff` or `InvalidImageName` | `Image not pulled · <image>` |
| Container terminated with exit 127 and `/bin/bash` in its termination message | `No /bin/bash on node` |
| Any other container that ended, a Failed Pod, any other create error, an exec refused before it was admitted | `Did not start · <image>` |
| No container running in 60 s | `Timed out` |
| The delete at the end is refused or fails | `Pod left running · <pod> · <namespace>` |

The label is read from the server's own words before `remoteerr.Sanitize` drops them, and nothing but the label leaves: the start returns nil, so no error text carries a server message. A Node that cannot be read (403) does not refuse the start; the line comes from a 404 or a Ready that is not True.
A failed delete is told in the terminal while it is open; once it is closed, by the `ExecError` that ends the session (title `Pod left running`). A Pod that is already gone is not left.

## Rules

- **Wait.** `Get` of the Pod every 500 ms, for 60 s: the RBAC of the plan has no `watch`. A read that fails is tried again.
- **Exec pin.** The exec goes through the Pod shell's `podShellTarget.stream`, with the UID `Create` returned and the container's ID and restart count read from the status. It reads the Pod before and after the upgrade and refuses another UID, so no exec reaches the server for a Pod that took the name.
- **Sweep.** Each start deletes the Pods of its namespace that carry both labels and the name prefix, and either ended (`Succeeded`, `Failed`) or were created longer ago than 4 h + 10 min (the deadline and a margin) *whatever their phase*, except those this process runs (`liveShells`, in every window). The second test uses the creation time and never the phase, so a shell that runs is never taken, whoever runs it. A Pod on a dead node is never ended by its deadline, and this is what ends it. A shell kept open past 4 h is ended by the deadline anyway.
- **Clock.** The age is the API server's stamp against this machine's clock; the margin is 10 min.

## Proof

Kind v1.35.0, containerd 2.2.0, cluster `ov-ns-k2` (one control plane and one worker; deleted after). `OMNIVIEW_PROOF_KUBECONFIG=<kubeconfig> OMNIVIEW_PROOF_NODE=<worker> go test -race ./pkg/plugin/exec/ -run OnACluster -v`: one test, 41 s, passes on the final code: K1's flows, then six cases as subtests over one setup. They open shells through the SDK's exec manager as the host does (create, attach, send the first size), not through the host.

| Proof | Observed (from opening the session to the label) |
|---|---|
| `registry.invalid/busybox:1.37.0` | `Image not pulled · registry.invalid/busybox:1.37.0` after 1.06 s; no Pod left |
| Namespace with PSA `baseline` | `Blocked by policy · psa-baseline` after 20 ms |
| `/bin/bash` moved on the worker (the runtime's own hook, a bash script, pointed at the copy, or no container starts) | `No /bin/bash on node` after 1.02 s; the termination message is `nsenter: can't execute '/bin/bash': No such file or directory`, exit 127; restored after |
| A user (impersonated) that may create, get and list Pods and exec, not delete; the shell works, `exit` typed | the line `Pod left running · omniview-node-shell-… · omniview-shell`; the Pod is there; deleted by hand |
| The Pod deleted under a working shell | the stream's error signal, and no `Did not start` line |
| Three labelled, prefixed `Running` Pods, a sweep at 15 s | the one of 25 s that this process does not run is deleted; the live one of 25 s and the young one stay |
| K1's flows (defaults, `stty size` after a resize, configured, exit, killed plugin, deadline, sweep) | pass on the asynchronous start; the first line names Pod, namespace and image |

Run once from an earlier version of the test and not kept (the unit table holds them, with the servers' own words): a missing namespace gave `No namespace · no-such-namespace` after 60 ms; a service account without `create` on pods `Not allowed · pods in omniview-shell` after 20 ms; a Node that does not exist `No such node · no-such-node` after 20 ms. Two more were run once from a scratch test: the worker's kubelet stopped (the node is `Unknown` after 46 s) gave `Node not ready · ov-ns-k2-worker` after 20 ms and no Pod; a session that is never resized gave the label after 3.0 s (the 2 s fallback and 1 s for the pull to fail).

An exec refused for lack of `pods/exec` shows `Did not start · <image>` after 0.6 s and the Pod is deleted: the error that reaches the plugin is already sanitized to a class that does not say 403.

## Through the host (Chromium and WebKit)

Host `Omniview-server` at c660ab475 (`OMNIVIEW_UI=next task build:server`), one fresh private HOME and port per engine (`scripts/ui-next-pods/host.sh`), the plugin from `hack/package.sh` of this branch rebased on 3d9e57b2 (K3's Node shell action and confirmation), kind `ov-ns-k2`, headless 1440x900. Node page, Node shell, Open shell. 20 of 20 checks in Chromium and 20 of 20 in WebKit.

| Case | In the terminal tab |
|---|---|
| Default | the first line `omniview-node-shell-<8 hex> · kube-system · busybox:1.37.0`, then the Node's own prompt `root@ov-ns-k2-worker:/#`; closing the tab removes the Pod |
| Settings, `Node shell image` = `registry.invalid/busybox:1.37.0` | the first line with that image, `Image not pulled · registry.invalid/busybox:1.37.0`, `[Process ended]`; the tab says `Ended` and the host shows no `could not start` or `failed` text; no Pod is left |
| Settings, `Node shell namespace` = `psa-baseline` (PSA `baseline`) | the first line with `psa-baseline`, `Blocked by policy · psa-baseline`, `[Process ended]`, `Ended`; no Pod anywhere |
| Both settings back to their defaults | the default shell starts again |

Timing is read from the terminal's pixels against a `kubectl get pod -w` of the Pod (the screen reader's tree refreshes once a second, so it cannot say when a line is drawn). The Pod exists 0.1 s after the click. The kubelet reports `ErrImagePull` 0.35 to 0.9 s after the Pod was created (0.47 to 1.0 s from the click, five rounds in all); the image label is drawn 156 ms (Chromium) and 408 ms (WebKit) after that report in the two runs above, and 158, 182 and 224 ms after it in three more Chromium rounds, so 0.65 to 1.2 s from the click. The policy label is drawn with the first line, 0.24 s (Chromium) and 0.17 s (WebKit) from the click. The wait is the kubelet's, plus at most one poll of 500 ms.

The audit of both engines holds no HTTP 4xx or 5xx, page error or console error; the only requests that failed are the host's own superseded `POST /wails/runtime` fetches (9 in Chromium, 12 in WebKit; the K3 note counts 10 to 12 for a run of its own). Showcase: `~/Notes/omniview/landing-shots/2026-12-01_NS-K2_first-line-<engine>.png` and `..._image-not-pulled-<engine>.png`.

## Mutants

Scratch copy, one change at a time: 72 mutants of the labels, the status reading, the Node check, the attach wait, the live set, the cleanup line, the UID pin and the sweep. 68 are killed by the unit tests; the other 4 (a shell's end told as a failed start in two ways, a shell's error swallowed, resizes not forwarded) by the cluster test. None survives. The first round left 4 alive (a terminated container before the phase says, the label of a failed create, the error of a lost Pod, an unused phase test); each got an assertion or was removed.

## Size

Product: 167 lines added and 67 removed, the 13 of `resourcers.WaitForPodRunning`, which had no other caller, among them. Tests: 335 lines added and 96 removed: one table for the labels, one test each for the first line, the attach wait, the UID pin, the cleanup line, and the sweep rows added to K1's test, and six cluster cases.

## Not done

- The Node going down while the Pod waits: it ends as `Timed out`.
- The exec refused by RBAC is not told apart from `Did not start`.
- Through the host only the first line and the labels for an unpullable image and a blocked namespace were run. The other labels are proved by the cluster test and the unit table. The native app was not run.
