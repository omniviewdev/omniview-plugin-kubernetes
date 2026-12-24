# Releasing

How a version is built, tested and published.

Commit matching versions in `plugin.yaml`, `plugin.json`, `.package/plugin.yaml`
and `ui/package.json` before creating a `vX.Y.Z` tag (or dispatching the release
workflow with `X.Y.Z`).
The release workflow checks those committed values; it never pushes version
changes back to `main`. The Go module and UI lockfile must resolve published
dependencies without a sibling checkout or workspace replacements. Local
`go.work` files are not release inputs: development SDK selection belongs to the
host's isolated workspace, and direct Go commands must use `GOWORK=off GOFLAGS=`.

Commit curated notes in `docs/releases/X.Y.Z.md`, starting with
`# Kubernetes X.Y.Z`, alongside the version bump. Include user-facing changes,
linked feature PRs and real IDE screenshots. The workflow validates and publishes
that file as the GitHub release body; it does not append generated notes.
Kubernetes 0.21.0 requires IDE 0.36.0 or newer. Publish compatible npm packages
and the desktop before distributing the plugin; npm publication alone is not a
desktop release. Keep already-published versions and tags unchanged.

The existing packager builds five platform archives once, then generates
`dist/checksums_sha256.txt` in the same build step. `archive-smoke` consumes that
same-run `plugin-archives` artifact through Omniview's reusable workflow on
`main`, with host `main`. It verifies the checksum manifest before extraction.
The publisher verifies the same manifest before marketplace upload; GitHub
releases include both archives and the generated checksum manifest. No manually
maintained host SHA, npm cohort stamp, or public archive download selects this
gate.

The harness uses the host's production renderer, SystemJS loader, and actual
shared exports, not a plugin source link. It checks the homepage, empty cluster
route, search interaction, browser errors, named shared imports from every
shipped module including lazy chunks, and installed-plugin chunk retirement.
Marketplace publication depends on build → archive smoke → publish; dry runs
also run the smoke. Merge the host's reusable workflow and source runner API
into `main` before merging the Kubernetes workflow caller.

The harness uses an in-page Wails fixture, not a real Kubernetes backend or
WKWebView. Keep unit, connection/backend integration, and real application E2E
checks. Manual native upgrade acceptance must retain an existing profile and
verify that updating a loaded plugin does not reuse old child chunks. Never
clear `~/.omniview` as a test prerequisite: doing so hides upgrade-state defects.

The release workflow uses the Go version declared in `go.mod`, Node.js 26.13.0,
and native pnpm 12.14.0 to build five platform archives on a GitHub-hosted runner.
Marketplace publishing runs on the self-hosted `omniview` runners, which can
reach the API inside its cluster. Set `OMNIVIEW_API_URL` to the intended marketplace;
the publisher action's default is not a substitute for the configured target.
`OMNIVIEW_API_KEY` must authorize publisher `omniview` on that marketplace.
The publisher action submits the version for review; a successful workflow does
not establish marketplace approval. Confirm approval and installability in the
target registry before announcing availability. GitHub release notes are only
created after the build/submission job succeeds.
