# NS-K3-k8s: the Node shell action (UI)

Branch `nodeshell/k3-action`, on `feature/ui-next` at 8a3c29d6 (K1, SDK v0.26.0). Slice K3 of `node-shell-connection-settings-plan.md`, with the owner's confirmation. UI only: no Go, host or SDK change.

## What it does

- The Node header's "Node shell" is an action. A kind's definition may give `detail.useActions` (`kinds/definition.ts`); the generic detail page calls it each render with `{ page, name, panel, record }`, where `record` is the object only while it is the verified, current one (ready, not read again, the route names the chosen connection, no `connection` route parameter). `unavailableCommands(layout, actions)` lets a command with an action do it; the others keep the unavailable sentence, now `Cordon, Drain… and Delete are not available yet`.
- `nodes/shell.tsx` (`useNodeShell`, a `.tsx` because it returns the dialog). Unavailable with `Not in this version` (no `panel.terminal`), `Not connected` (no verified record or witness), `Linux nodes only` (`kubernetes.io/os` is not `linux`). Choosing it opens the confirmation; Open calls `panel.terminal.open({ record, route: { page: 'node', params: { name } } })` once, with no `params`, and only if the host's witness of the record is the one drawn. A refusal is a header operation, `Could not open shell`, with Dismiss.
- `nodes/confirm.tsx`: a narrow `Sheet`. Title `Open a shell on <node>?`; chip `Privileged` (warning tone) with the muted `Host PID · Host network`; buttons `Cancel` (the focus) and `Open shell`. Close and Escape cancel. It asks every time, and says nothing else.
- The dialog is held by the first row of the Details card (`kinds/detail/view.tsx`): the host's detail page has no slot for an owner's dialog, and a top-layer dialog takes no room. A Node whose Details card has no row draws none.

## Image and Namespace: deferred to K5

The UI cannot read its plugin's settings today: the runtime's `ui/v1` has no reader, and the contract's `settings` is `{ open }` on custom pages only (`ui/src/contract/v1.ts:505`), absent from a detail page's context (`:289`). Decision (Main): the confirmation ships without them, nothing is hardcoded in the UI, and no connection fact is added. K5 adds the Image and Namespace rows to `NodeShellConfirm` (a `KeyValue` in the `Sheet` body) from the H5 reader (`settings.connection.read`: effective values per connection). Until then the first line of the terminal (K2) is where they show. "The confirmation shows the image" is **not met**; the changed default is proved by the Pod (below).

`node_shell_image` and `node_shell_namespace` (Go, K1) render in host Settings, Plugins, Kubernetes, as two flat rows labelled `Node shell image` and `Node shell namespace`, with no description (showcase). There is no UI-side declaration to add, and host Settings has no group for a plugin's rows.

## Real host (Omniview-server @c660ab475, private HOME and port, kind v1.35.0 `ov-ns-k3`, one control plane and one worker, deleted after; headless 1440x900)

Chromium 21 of 21 checks and WebKit 21 of 21 (`/tmp/ns-k3/run.mjs`): the Node page offers Node shell; the confirmation shows the title, `Privileged`, `Host PID · Host network`, both buttons, and the focus is on Cancel; Cancel, Escape and Enter (on Cancel) leave no Pod and no tab; Open opens a terminal tab named `ov-ns-k3-worker`; `hostname` prints `ov-ns-k3-worker`; `cat /etc/os-release` and `grep PRETTY_NAME` print the Node's Debian 12; `stty size` goes `9 193` to `8 144` with the window and back to `9 193`; closing the tab (the host asks `Cancel` or `Terminate session`) leaves no Pod.

| Proof | Read back from the cluster (`kubectl get pod -A -l omniview/node-shell=true`, namespace, image, node, phase, deadline) |
|---|---|
| T1, default | `kube-system busybox:1.37.0 ov-ns-k3-worker Running 14400`, in both engines |
| T2, global default changed in host Settings to `busybox:1.36.1` | `kube-system busybox:1.36.1 ov-ns-k3-worker Running 14400`, in both engines; the Pod is gone after the tab closes |

Audit: no HTTP 4xx or 5xx, no page error, no console error in either engine. Seen and not from this change: the host's `console.warning` for a browser run, the HEAD of `wails/custom.js`, the terminal's WebGL driver messages in Chromium, and client-aborted `POST /wails/runtime` event requests (11 in Chromium, 9 in WebKit; no baseline was taken).

Showcase (`~/Notes/omniview/landing-shots/`, `2026-12-01_NS-K3_<what>-<chromium|webkit>.png`): `node-shell-confirmation`, `node-shell-hostname-output`, `settings-node-shell`.

## Checks

`pnpm run lint`, `pnpm run build`, vitest (155 files, 5,391 tests) and `pnpm run test:scripts` (44) pass. Mutants (scratch copy, one change at a time, the tests of `kinds/nodes` and `kinds/detail`): 43 killed of 43 (the action never applied or without its reason, the sentence naming it, the operation or the dialog dropped, the dialog in another row, each condition of the current record, the hook ignored, each reason and its order, a Windows node allowed, a retired witness opening, the dialog staying, an old refusal kept, parameters sent, no identity sent, opening without asking, always asking, Close or Cancel opening, the focus, the title, the warning tone and both labels).

## Size

Product 122 added lines (111 non-blank, 24 of them comments), against the 170 limit. Tests 229 added lines, 1.9x: over the 1.5x of the rules; the three Node cases that matter (the five reasons, the asked-every-time flow, the retired witness) and the page's gating need them.

## Gaps and limits

- Host contract: no reader of the plugin's own settings (`contract/v1.ts:505`, `:289`), and no slot for an owner's dialog on a detail page (`contract/detailDefinition.ts:165-186`, `DetailView`).
- Kit: `ConfirmDialog` has no body slot (`message` is one string), so the dialog is a `Sheet` with `FormActions`; `jsx-a11y-x/no-autofocus` flags the kit's `autoFocus` prop of `FormActions`, so it carries one `eslint-disable` with its reason, as the landing's dialogs do.
- After Cancel the focus is on the page's first tab, not on the header's Node shell, in both engines.

## Not verified

The native app (`task dev:native-next`): not run. The task needs the app build and a scripted window (System Events is permitted here, but the check was not scripted within this slice). A Windows Node; a Node whose Details card has no row; the first terminal line (K2 has not landed on this branch).
