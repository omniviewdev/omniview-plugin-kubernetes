# NS-K5-k8s: Node shell image and namespace per connection (UI)

Branch `nodeshell/k5-connection-settings`, on `feature/ui-next` at e1b47a6b. Slice K5 of `node-shell-connection-settings-plan.md`, the last one. Two commits. **Re-vendor** (`hack/vendor-host.sh ../k5-host`, host 942ee7c07 = H5): the runtime pack, `ui/vendor/HOST_COMMIT`, the lockfile line, `ui/src/contract/{v1,page}.ts`; the kit, vite-plugin and points packs came out byte-equal. **Feature**: UI only, no Go, host or SDK change.

## What it does

- **Connection settings, card Node shell** (`landing/nodeShellSettings.tsx`, over `connectionSettings.ts`): one field for each setting `context.settings.connection.read(key)` answers, drawn by `type` (text is edited, any other type is read-only), so a setting added later appears with no code. Label without the card's title (`Node shell image` is Image). Value = the connection's own, placeholder = the inherited one, empty inherits. **Save** sends one `write` (`set` for changed non-empty fields, trimmed; `clear` for emptied ones); **Use default** clears one override (shown only where one exists); a value equal to the inherited one is kept. A refusal puts the plugin's own words on the field and keeps the text; a failure that is no refusal says `Not saved` on the fields sent.
- Labels, by the card title: `Not applied` (`running && !inSync`, fields editable), `Plugin not running` (not running: fields read-only, no Use default; also the host's `notRunning`), `Not available` (`failed`). `N not applied` + **Clear** (`clearAll`, confirm `Clear Node shell settings for <connection>?`); store unreadable: `Saved Node shell settings cannot be read. Reset to continue.` + **Reset…** (confirm `Reset Node shell settings for all connections?`, `resetAll`); **All connections…** (`settings.open`). No card: `unsupported`, an older host (no accessor), a plugin that holds nothing to override and nothing kept. `subscribe` re-reads; a read that comes back after a later one is dropped. The page starts the card over for another connection (`key`).
- **Node shell confirmation** (`kinds/nodes/confirm.tsx`): rows Image and Namespace, the effective values (override else inherited) read for this connection each time it opens: a dash while they are read, no rows without the accessor or when the read fails, the same word by the rows when not in effect. The rows are `wide`: the page holds the dialog in its two-column Details list and the kit's CSS gives a nested list those columns.
- **Node header**: `Cordon, Drain… and Delete are not available yet` is gone. `reasonOf` (generic, so every kind) says the label `Not in this version` for a labelled command with no action; the kit prints the first reason once in the identity line. Node shell keeps its own reasons.
- Privacy: a value goes to the accessor only (tests: no contributor menu, no other page member, no console call, from the card and from the dialog).

## Real host (Omniview-server from k5-host 942ee7c07; fresh private HOME and port per engine; kind v1.35.0, one cluster, two kube contexts = connections A `k5-a`, B `k5-b`, deleted after; 1440x900)

`/tmp/k5/run.mjs`: **71 of 71 checks in Chromium and 71 of 71 in WebKit**. Every step through the UI; every Pod read back with `kubectl get pod -A -l omniview/node-shell=true` (namespace image node phase). Each row also checked the confirmation's rows, and that closing the tab removes the Pod.

| Case | A runs | B runs | Chromium / WebKit |
|---|---|---|---|
| T1 default only | `kube-system busybox:1.37.0` | `kube-system busybox:1.37.0` | pass / pass |
| T2 global set in host Settings (opened by All connections…) | `kube-system busybox:1.36.1`; A's placeholder follows | `kube-system busybox:1.36.1` | pass / pass |
| T3 A override `busybox:1.35.0` | `kube-system busybox:1.35.0` | `kube-system busybox:1.36.1` | pass / pass |
| T4 Use default on A | `kube-system busybox:1.36.1` | | pass / pass |
| T5 override = global kept (Use default there); global then `busybox:1.37.0` | `kube-system busybox:1.36.1` | `kube-system busybox:1.37.0` | pass / pass |
| T6 image on A, namespace `omniview-shell` on B | `kube-system busybox:1.35.0` | `omniview-shell busybox:1.37.0` | pass / pass |
| T7 `http://x/y` on A | `Invalid image` on the field, text kept; a fresh page holds `busybox:1.35.0`; A runs `kube-system busybox:1.35.0` | | pass / pass |
| T8 A changed to `busybox:1.36.1` with a shell open | first shell answers a command, its Pod stays `kube-system busybox:1.35.0`; next `kube-system busybox:1.36.1` | | pass / pass |
| T9 second window follows with no reload; plugin reloaded; host restarted | `kube-system busybox:1.35.0` after each | | pass / pass |
| T10 plugin reload (host Plugins page) | card states seen: editable, `Plugin not running` (fields read-only), editable again | | pass / pass |

Audit, both engines: no HTTP 4xx or 5xx, no page error, no console error (both contexts connect: no 422 `StartConnection`). Client-aborted `POST /wails/runtime` (the host aborts a superseded call): 46 in Chromium, 44 in WebKit (`cancelled`).

Showcase (`~/Notes/omniview/landing-shots/`, `2026-12-02_NS-K5_<what>-<chromium|webkit>.png`): `node-shell-card-override-and-inherited-placeholder`, `refusal-on-the-field`, `node-shell-confirmation-image-and-namespace`, `host-settings-with-the-global-default`, `node-header-without-the-sentence`.

## Native (`task dev:native-next`, DATA_DIR `/tmp/k5-native`)

Built and installed (plugin 0.21.2). Launched on channel `feature-ui-next`, the app exits at once: the single-instance guard (`main.go:329`, `com.omniview.<channel>`) is held by the owner's native app (`~/Notes/omniview/native-build`, pid 28257), which was not touched. Launched on another channel (`OMNIVIEW_CHANNEL=feature-k5`, the plugin copied to that state root): the window drew Home with Kubernetes and the connections `k5-a`, `k5-b`, and the asset server served `plugins/kubernetes/assets/entry.js`; quit by its pid. **Not run natively: T1, T3, the Connection settings card.** System Events cannot tell the two `Omniview` processes apart (`first process whose unix id is <mine>` answered the owner's pid), so no click or key was sent. My `osascript` probes made macOS ask for permission for Tern (Finder automation, screen capture): those prompts are still on screen to be answered.

## Checks

`pnpm run lint` (0 errors; 2 warnings in `kinds/useKindPage.test.tsx`, not touched), `pnpm run build`, vitest (158 files, 5,614 tests), `pnpm run test:scripts` (44) pass. Go unchanged: not run. Mutants (scratch copy, one change at a time, the six test files of the slice): 81, 77 killed in the first run; the 2 survivors a test could see (Enter saving with nothing changed; the Clear notice at zero) were killed by one assertion each; 2 equivalent survivors remain (the dialog closing before the read that the host's event also triggers; the page's `settings === undefined` guard, where no accessor draws nothing anyway).

## Size

Product 168 added lines (15 comments): `connectionSettings.ts` 27, `landing/nodeShellSettings.tsx` 101, the rest 40. Tests 363 added lines (2.2x, over the 1.5x: the brief's list of states and the mutants; the fake accessor is 51 of them).

## Gaps and limits

- Kit: `KeyValue` styles its list by descendant (`packages/kit/src/components/KeyValue/KeyValue.module.css:49,53`), so a list nested in a many-column list takes its columns; the confirmation uses `wide` rows against it. `Field`'s `trailing` slot is 24 by 24 px: Use default is a labelled button, so it sits beside the input, not in the slot.
- Host: the accessor names a setting by its `label` alone (`Node shell image`); the card drops its own title from it. The Pod page's `Delete is not available yet.` (`pod/overview/commands.ts:43`) is the same kind of sentence and is not changed here.
- Native driving: see above.
