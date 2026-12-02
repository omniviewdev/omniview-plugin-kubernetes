# NS-K4-k8s: plugin-sdk v0.28.0, per-connection Node shell settings

Branch `nodeshell/k4-sdk-v0.28`, on `feature/ui-next` at 91d66ffc. Slice K4 of `node-shell-connection-settings-plan.md`. No UI change.

- `go.mod`/`go.sum`: `plugin-sdk` v0.26.0 to v0.28.0 (`h1:RepSD/XyRd4fcYrklMH6Dxp2q1crBJET8ErP6Vg2qfk=`). The v0.26.0 bump (#325) touched only these two files; so does this one. Nothing else in the tree changed with it.
- `node_shell_image` and `node_shell_namespace` are `ConnectionOverridable`. The Node shell handler reads both through one `settings.ForConnection(ctx.PluginConfig, route.Connection)` per start. The sink checks (`validImage`, `validNamespace`) still run on what it reads.
- The id: `route.Connection`, the one the lease is bound to. `nativeExecTarget` refuses a route whose id is not `ctx.Connection.ID`, and that is `connid.ID(...)` set in `resource/connections.go`: the key of the plugin's connection list. The host must key the override table by that id.
- Tests: connection A gets A's values, B and a removed table get the plugin-level ones; an override the sink refuses (a lax validator let it into the table) is refused at the start and nothing runs. Mutants (plugin-level read; a fixed id; image not overridable) each fail them.
- Gates: build, vet, `go test -race ./...` pass; the kind-gated `TestNodeShellOnACluster` passes on a private kind cluster, deleted after. `golangci-lint` 2.11.2 cannot load this repo (v1 config; with `--no-config` it refuses go.mod's Go version), so it did not run; `staticcheck` on the package reports only two old ST1005 in `pod_attach.go`.
