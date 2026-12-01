# NS-K1-k8s: Node shell backend on plugin settings

Branch `nodeshell/k1-backend`, on `feature/ui-next` at 5321abff (SDK v0.26.0). Slice K1 of `node-shell-connection-settings-plan.md`, plus the sweep, which the plan puts in K2 and the assignment moved here. No UI, no host and no SDK change.

## The Pod, as the API receives it

`generateName: omniview-node-shell-`; labels `app.kubernetes.io/managed-by: omniview`, `omniview/node-shell: "true"`; in the configured namespace (default `kube-system`).
Spec: `nodeName` = the target; `hostPID: true`; `hostNetwork: true`; one container `debug` with `privileged: true`, `stdin`, `tty`, `image` = the configured one (default `busybox:1.37.0`), `imagePullPolicy: IfNotPresent`, command `nsenter -t 1 -m -u -i -n -p -- /bin/bash`; `tolerations: [{operator: Exists}]` (every taint); `restartPolicy: Never`; `terminationGracePeriodSeconds: 0`; `activeDeadlineSeconds: 14400`; `automountServiceAccountToken: false`; `enableServiceLinks: false`. No volumes (the stored spec has none), no `hostIPC`, no limits.
The exec into it runs `/bin/bash`, fixed: `opts.Command` is no longer read, and there is no `node_shell_command` or `node_shell_image` parameter. The container is root on the node.
RBAC in the namespace: `pods` create, get, list, delete; `pods/exec` create. No `deletecollection`. PSA must admit `privileged`.

## What it does

- **Settings** `node_shell_image` ("Node shell image") and `node_shell_namespace` ("Node shell namespace"): plugin-level Text, labels only, read at each start from the session's settings. Validators: image up to 255 characters, a name with a tag or registry:port and at most one `@sha256:<64 hex>`, no scheme or credentials ("Invalid image"); namespace a DNS-1123 label ("Invalid namespace"); empty is "Required". Declared by `NodeShellImageSetting()` and `NodeShellNamespaceSetting()` (`node_settings.go`), listed in `pkg/main.go`. K4 adds `ConnectionOverridable: true` there, not in `main.go`.
- **Clients**: `nodeSessionHandler(borrow)` holds the route's leased clients until the shell ends, as the Pod shell does. A route is required; a start error is returned to `CreateSession`. The namespace and the image are never logged.
- **Delete**: when the shell ends (exit, tab close, cancel) or fails to start, with a detached 30 s context (kept).
- **Sweep rule**: each start lists the Pods labelled `omniview/node-shell=true` in its namespace and deletes those whose phase is `Succeeded` or `Failed`. `Pending`, `Running` and `Unknown` Pods, Pods without the label and Pods of other namespaces are never touched: a running one may be another window's shell, and an orphan of a killed client is ended by its 4 h deadline first. A failed sweep is logged and never blocks the start.
- **Resize**: `HandlesResize: true` (before, the SDK resized only its own pty), and `latestSize` keeps the newest size until the exec stream reads it, because the SDK drops a resize that nobody takes within 500 ms.

## Proof (kind v1.35.0, containerd 2.2.0; cluster `ov-ns-k1`, one control plane and one worker, deleted after)

Through the SDK's exec manager (`CreateResourceSession`, `Stream`, `ResizeSession`, `CloseSession`, a real pty) with the plugin's registered handler, in a Go test, not through the host: `OMNIVIEW_PROOF_KUBECONFIG=<kubeconfig> OMNIVIEW_PROOF_NODE=ov-ns-k1-worker go test -race ./pkg/plugin/exec/ -run TestNodeShellOnACluster -v` (13 s). The borrower stands in for the lease with a lease-shaped `ClientSet`. T1 and T2 in three engines wait for K3.

| Proof | Observed |
|---|---|
| Namespace and image, read back with `kubectl get pods -l omniview/node-shell=true -o jsonpath='{ns} {image} {nodeName} {activeDeadlineSeconds} {automountServiceAccountToken} {phase}'` | defaults `kube-system busybox:1.37.0 ov-ns-k1-worker 14400 false Running`; set to `omniview-shell` and `alpine:3.22`: `omniview-shell alpine:3.22 ov-ns-k1-worker 14400 false Running`, and nothing in `kube-system` |
| Deleted when the shell ends | tab closed: the list is empty within 30 s; `exit` typed: the session ends and the list is empty |
| Client killed mid-session | after `kill -9` of the plugin process: `omniview-shell busybox:1.37.0 ov-ns-k1-worker 14400 false Running`; a start by another window leaves it (2 `Running`); with `activeDeadlineSeconds` patched to 5 the kubelet ends it, `Failed DeadlineExceeded`; the next start deletes only it, the live shell stays (2 `Running`) |
| Namespace fails | missing: `[TERMINAL_ERROR] session no namespace: terminal error: create debug pod failed: kubernetes API error (NotFound, status 404)`; PSA `baseline`: `... (Forbidden, status 403)` after 7 ms; no Pod left |
| Image fails | `registry.invalid/busybox:1.37.0`: after 60 s `... terminal error: context deadline exceeded`; no Pod left (K2 makes it fail fast). PSA and image runs: one-off scratch test, not committed |
| Resize | `stty size` printed `0 0`; after `ResizeSession(31 rows, 97 columns)` it prints `31 97` |

## Mutants (scratch copy, one change at a time)

40 killed of 40 by the unit tests: privileged, `hostPID`, `hostNetwork`, the deadline removed or ten times longer, token mounted, service links on, a fixed name, the label, the pull policy, the toleration, the grace period, `nodeName`, `tty`, the `nsenter` target, the namespace wrong in create only or in delete only, the image or the settings ignored, no delete at the end, a start error not returned, the route check, `HandlesResize`, the forwarder not dropping or keeping the oldest, the sweep deleting running, Pending or Unknown Pods, skipping `Succeeded`, ignoring the label or the namespace or never running, the defaults, and six validator changes. Two more are killed only by the kind test: the stop signal never sent, and the delete on the session's context.

## Size

Product 147 non-blank lines against 5321abff, 10 of them comments: 127 for K1 proper (`b67e6310`, limit 130) and 20 for the sweep (`1b5338f2`, so 17 over the limit; to cut it, drop that commit and leave the sweep to K2). Tests 269: 158 unit and 111 kind (K1 proper alone: 222 against the plan's 200).

## For K2 and K3

- K2: `runNodeShell` runs sweep, create, wait, prepare, `started()` and `run()` in one function, and the handler returns only at `started()`. It must create the forwarder at the top, read its first size as the attach signal, and write its lines to `tty` before `started()`. `remoteerr.Sanitize` drops the server message, so RBAC (`Forbidden`) and PSA (`violates PodSecurity`) look alike; classify the raw error first. `WaitForPodRunning` polls for `Running` only.
- K3: the handler needs `opts.Route` and no params, which is what the host's resource shell sends for a Node (read in the host's `resource_shell.go`, not run). [INFERENCE] The two settings show as rows in host Settings, as the plan says; no host was run here.
- Not done here: the terminal lines (K2), the UI action and the confirmation before it opens (K3), per-connection values (K4, K5), T1 to T14 in three engines.
