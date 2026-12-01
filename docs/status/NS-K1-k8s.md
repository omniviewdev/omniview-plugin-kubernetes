# NS-K1-k8s: Node shell backend on plugin settings

Branch `nodeshell/k1-backend`, on `feature/ui-next` at 7691afac (SDK v0.26.0). Slice K1 of `node-shell-connection-settings-plan.md`, with the sweep (the plan has it in K2) and the changes of the security review of K1. No UI, host or SDK change.

## The Pod, as the API receives it

`name: omniview-node-shell-<8 random hex>` (chosen by the client from `crypto/rand`; no `generateName`), in the configured namespace (default `kube-system`); labels `app.kubernetes.io/managed-by: omniview`, `omniview/node-shell: "true"`.
Spec: `nodeName` = the target; `hostPID: true`; `hostNetwork: true`; one container `debug`: `privileged: true`, `stdin`, `tty`, `image` = the configured one (default `busybox:1.37.0`), `imagePullPolicy: IfNotPresent`, `terminationMessagePolicy: FallbackToLogsOnError`, command `nsenter -t 1 -m -u -i -n -p -- /bin/bash`; `tolerations: [{operator: Exists}]` (every taint); `restartPolicy: Never`; `terminationGracePeriodSeconds: 0`; `activeDeadlineSeconds: 14400`; `automountServiceAccountToken: false`; `enableServiceLinks: false`. No volumes, no `hostIPC`, no limits.
The exec runs a fixed `/bin/bash`: there is no `node_shell_command` or `node_shell_image` parameter, and `opts.Command` is not read. The container is root on the node.
RBAC in the namespace: `pods` create, get, list, delete; `pods/exec` create; no `deletecollection`. PSA must admit `privileged`.

## What it does

- **Settings** `node_shell_image` ("Node shell image") and `node_shell_namespace` ("Node shell namespace"): plugin-level Text, labels only, read at each start (`node_settings.go`; K4 adds `ConnectionOverridable: true` there). Validators: an image is `[domain[:port]/]path[:tag][@sha256:<64 hex>]` with lowercase path components and single separators, at most 255 characters, no scheme, no credentials ("Invalid image"); a namespace is a DNS-1123 label ("Invalid namespace"); empty is "Required". `distribution/reference` is not in `go.mod` and a new module was not allowed, so the grammar is one regexp. It refuses `a//b`, `a/../b`, an uppercase repository and `a:b:c`.
- **At the sink**: before the sweep or any API call, `runNodeShell` refuses a Node name that is not a DNS-1123 subdomain ("Invalid node name"), and an image or a namespace that the validators refuse or that cannot be read ("Invalid image", "Invalid namespace"). The tests count zero API calls.
- **Clients**: the route's leased clients, held until the shell ends, as the Pod shell does. A route is required; a start error reaches `CreateSession`.
- **Delete**: when the shell ends (exit, tab close, cancel) or fails to start, on a context detached from the lease (30 s). A Create that ends in anything but a 4xx answer of the API server (the caller gone, a timeout, a 5xx) may have stored the Pod, so its name, which is ours, is deleted the same way (NotFound is fine). A 4xx stored nothing, and a 409 says the name is another's: nothing is deleted.
- **Sweep rule**: each start lists the Pods of its namespace that carry both labels `app.kubernetes.io/managed-by=omniview` and `omniview/node-shell=true`, and deletes those whose name starts with `omniview-node-shell-` and whose phase is `Succeeded` or `Failed`. `Pending`, `Running` and `Unknown` Pods are never touched: a running one may be another window's shell, and an orphan of a killed client is ended by its deadline first. A Pod that only carries a label, or the name, is not ours. A failed sweep is logged and never blocks the start; a Pod already gone is fine.
- **Resize**: `HandlesResize: true`, and `latestSize` keeps the newest size until the exec stream reads it (the SDK drops a resize that nobody takes within 500 ms); it ends when its input closes.

## Proof (kind v1.35.0, containerd 2.2.0; cluster `ov-ns-k1`, one control plane and one worker, deleted after)

Through the SDK's exec manager (`CreateResourceSession`, `Stream`, `ResizeSession`, `CloseSession`, a real pty) with the plugin's registered handler, in a Go test, not through the host: `OMNIVIEW_PROOF_KUBECONFIG=<kubeconfig> OMNIVIEW_PROOF_NODE=<node> go test -race ./pkg/plugin/exec/ -run TestNodeShellOnACluster -v` (77 s, 60 of them the plugin's wait for an image that cannot be pulled). A lease-shaped stand-in lends the clients. Last run on the final code: pass. T1 and T2 in three engines wait for K3.

| Proof | Observed |
|---|---|
| Namespace and image, read back with `kubectl get pods -l omniview/node-shell=true -o jsonpath='{ns} {image} {nodeName} {activeDeadlineSeconds} {automountServiceAccountToken} {phase}'` | defaults `kube-system busybox:1.37.0 ov-ns-k1-worker 14400 false Running`; set to `omniview-shell` and `alpine:3.22`: `omniview-shell alpine:3.22 ov-ns-k1-worker 14400 false Running`, and none in `kube-system`. The stored spec holds `terminationMessagePolicy: FallbackToLogsOnError` |
| Deleted when the shell ends | tab closed: the list is empty within 30 s; `exit` typed: the session ends and the list is empty |
| Client killed mid-session | after the plugin process is killed: `omniview-shell busybox:1.37.0 ov-ns-k1-worker 14400 false Running`; another window's start leaves it (2 `Running`); with `activeDeadlineSeconds` patched to 5 the kubelet ends it, `Failed DeadlineExceeded`; the next start deletes only it, the live shell stays (2 `Running`) |
| Namespace fails | missing: `[TERMINAL_ERROR] session no namespace: terminal error: create debug pod failed: kubernetes API error (NotFound, status 404)`; PSA `baseline`: `... (Forbidden, status 403)`; no Pod left |
| Image fails | `registry.invalid/busybox:1.37.0`: after 60 s `... terminal error: context deadline exceeded`; no Pod left (K2 makes it fail fast) |
| Resize | after `ResizeSession(31 rows, 97 columns)` the remote `stty size` prints `31 97` |
| A Create that ends after the server stored the Pod | not on kind (that needs a server that stores and then drops the answer): unit tests with a fake client that stores the Pod, cancels the caller and returns `context.Canceled`, a 504, a 403 or a 409 |

## Mutants (scratch copy, one change at a time, the unit tests of the package)

49 killed of 49: privileged, `hostPID`, `hostNetwork`, the deadline removed or 40 h, the token mounted, service links on, the label, the pull policy, the toleration, `nodeName`, the termination message policy, the namespace wrong, the image ignored, a start error not returned, the route check, `HandlesResize`, no delete at the end; `refused` never, always, or for 5xx; no delete after a failed Create, or on the lease's context; a constant name, a name without the prefix; the sweep without the prefix check, with the prefix anywhere, with either label missing from the selector, deleting Pending or Running Pods, an error that blocks the start, a NotFound that stops it; the cleanup delete on the lease's context; the sink not checking the node name, the image or the namespace; four changes of the image grammar, length 256, a namespace as subdomain, a Node name as label (no dots), an empty value accepted; `latestSize` ignoring a closed input, not closing its output, not dropping the stale size, keeping the oldest. On the first version of this slice the kind test alone killed two more: the stop signal never sent, and the cleanup delete on the lease's context.

## Size

Product 168 non-blank lines against 7691afac, 8 of them comments (180 with blank lines): 127 for K1 proper, 20 for the sweep, 21 for the review. Tests 405 (280 unit, 125 kind), over the 1.5x of the shared rules: the review asked for a test of each guard.

## Logs

The image is never logged. The Node's and the Pod's names are, by the handler as before, and the namespace and the Pod's name by the two Debug lines of the shared exec stream (`preparePodStream`), which write `resource_namespace` and `resource_id` for every exec, Pod shells too. Dropping them there would change the Pod shell's logs, and is left to its owner.

## For K2, K3 and K4

- K2: `runNodeShell` runs validation, sweep, create, wait, prepare, `started()` and `run()` in one function, and the handler returns only at `started()`. Create the forwarder at the top, read its first size as the attach signal, and write the terminal lines to `tty` before `started()`.
- K2: `remoteerr.Sanitize` drops the server message, so RBAC and PSA 403s look alike: classify the raw error first. `WaitForPodRunning` polls for `Running` only: fail fast on a `Failed` Pod or an image that is not pulled, instead of waiting 60 s.
- K2: tell a failed cleanup delete in the terminal (today a Warn in the log, and the deadline bounds the Pod). Pin the exec to the Pod's UID (the stream is by name; `Create` returns the UID).
- K2: an age-based sweep. A Pod older than the deadline plus a margin that is still `Running`, `Pending` or `Unknown` (its node is down) is never swept now.
- K2: the "No /bin/bash on node" line. `terminationMessagePolicy: FallbackToLogsOnError` puts the tail of the log in `status.containerStatuses[].state.terminated.message` of a container that fails.
- K3: show the image before the run (the confirmation). The handler needs `opts.Route` and no params, which is what the host's resource shell sends for a Node (read in the host's `resource_shell.go`, not run). [INFERENCE] The two settings show as rows in host Settings, as the plan says; no host was run here.
- K4: there is no import path for the image setting from the old UI's per-connection `nodeShellConfig` (R5).
- Not done here: the terminal lines (K2), the UI action and its confirmation (K3), per-connection values (K4, K5), T1 to T14 in three engines.
