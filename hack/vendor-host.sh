#!/usr/bin/env bash
# Vendors what the new UI takes from the host, all of it from ONE commit of omniviewdev/omniview (decision A16; the host's
# docs/ui-next/slices/n19-plugin-seam.md and docs/ui-next/status/N19b.md):
#
#   ui/vendor/omniviewdev-kit-<version>.tgz         `pnpm pack` of packages/kit
#   ui/vendor/omniviewdev-runtime-<version>.tgz     `pnpm pack` of packages/omniviewdev-runtime (shared `./ui/v2` and types-only `./ui/pages/v1`)
#   ui/vendor/omniviewdev-vite-plugin-<version>.tgz `pnpm pack` of packages/omniviewdev-vite-plugin: the preset (`omniviewExtensionsV1()`) that compiles the extension descriptor in a build and serves the page and the descriptor from a dev server
#   ui/vendor/omniviewdev-kubernetes-extension-points-<version>.tgz  this owner's public point package, built against the packed runtime
#   ui/vendor/shared-specifiers.json                the names the host's loader serves to a new-UI bundle (ui-next/plugins/loader/specifiers.ts)
#   ui/vendor/HOST_COMMIT                           the exact revision of the host dependencies and contract
#   ui/src/contract/prose.ts                        the host's guard against sentences on a surface (ui-next/testing/prose.ts): a helper of the tests, which no bundle imports
#
# Until those host packages are available together under a public dist-tag, the plugin builds against
# the packs above; the public point package retains its exact registry version through a local override.
# Run this from a CLEAN host checkout with both runtime entries, never from the owner's working tree:
#
#   git -C <omniview> fetch origin
#   git -C <omniview> worktree add <dir> --detach <host-commit>
#   hack/vendor-host.sh <dir>
#
# The host revision and the checked-in point declarations identify the inputs to this vendor set. The packs are reproducible: the same host commit gives the same bytes
# (checked on macOS arm64 from two checkouts at different paths).
set -euo pipefail

host="$(cd "${1:?usage: hack/vendor-host.sh <omniview checkout>}" && pwd)"
root="$(cd "$(dirname "$0")/.." && pwd)"
vendor="$root/ui/vendor"
test_helpers="$root/ui/src/contract"

if [ -n "$(git -C "$host" status --porcelain -- packages ui-next)" ]; then
  echo "$host has uncommitted changes under packages/ or ui-next/: vendor from a clean checkout" >&2
  exit 1
fi
commit="$(git -C "$host" rev-parse HEAD)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

# Reject an incompatible host before building or replacing the current vendor set.
node --input-type=module - "$host/ui-next/plugins/loader/specifiers.ts" "$host/packages/omniviewdev-runtime/package.json" >"$stage/shared-specifiers.json" <<'NODE'
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { SHARED_SPECIFIERS_V1 } = await import(pathToFileURL(process.argv[2]).href);
if (!SHARED_SPECIFIERS_V1.includes('@omniviewdev/runtime/ui/v2')) {
  console.error('The host checkout does not share @omniviewdev/runtime/ui/v2; vendor from a host commit that does.');
  process.exit(1);
}
const runtime = JSON.parse(readFileSync(process.argv[3], 'utf8'));
if (!runtime.exports?.['./ui/pages/v1']?.types) {
  console.error('The host checkout does not export the @omniviewdev/runtime/ui/pages/v1 types; vendor from a host commit that does.');
  process.exit(1);
}
process.stdout.write(`${JSON.stringify(SHARED_SPECIFIERS_V1, null, 2)}\n`);
NODE

# All host packages come from the same checkout; the Vite compiler uses the same runtime as the author.
(
  cd "$host"
  pnpm install --frozen-lockfile
  pnpm --filter @omniviewdev/providers run build
  pnpm --filter @omniviewdev/runtime run build
  pnpm --filter @omniviewdev/kit run build
  pnpm --filter @omniviewdev/vite-plugin run build
)

packs="$stage/packs"
points="$stage/points"
mkdir -p "$packs" "$points/node_modules/@omniviewdev/runtime" "$vendor" "$test_helpers"
(cd "$host/packages/kit" && pnpm pack --pack-destination "$packs")
(cd "$host/packages/omniviewdev-runtime" && pnpm pack --pack-destination "$packs")
(cd "$host/packages/omniviewdev-vite-plugin" && pnpm pack --pack-destination "$packs")
# The vite plugin's build rewrites a tracked shim of the host (the drift `docs/ui-next/AGENTS.md` names under Commands). It is packed as built; the checkout is left as it was found.
git -C "$host" checkout -- packages/omniviewdev-vite-plugin/shims

# Bootstrap the public contract independently of the UI project that consumes it. Use the actual
# packed runtime (not the host workspace's sources), without installing the not-yet-built contract.
cp "$root/ui/extension-points/"{index.ts,package.json,tsconfig.json} "$points/"
tar -xzf "$packs"/omniviewdev-runtime-*.tgz -C "$points/node_modules/@omniviewdev/runtime" --strip-components=1
"$host/packages/omniviewdev-vite-plugin/node_modules/.bin/tsc" -p "$points/tsconfig.json"
(cd "$points" && npm pack --ignore-scripts --pack-destination "$packs")

# Do not discard a working vendor set if the contract fails to compile, or remove unrelated archives.
rm -f "$vendor"/{omniviewdev-kit-,omniviewdev-runtime-,omniviewdev-vite-plugin-,omniviewdev-kubernetes-extension-points-}*.tgz
mv "$packs"/*.tgz "$stage/shared-specifiers.json" "$vendor/"
printf '%s\n' "$commit" >"$vendor/HOST_COMMIT"

# The guard that a main surface carries no sentence is the host's too (`expectNoProse`), and the host's tests of its own surfaces and a plugin's tests of its pages hold to the same limit, so it is copied unchanged.
{
  printf '// Vendored from omniviewdev/omniview %s (the commit in ui/vendor/HOST_COMMIT): a helper of the tests, which no bundle imports. Do not edit; hack/vendor-host.sh writes it.\n' ui-next/testing/prose.ts
  cat "$host/ui-next/testing/prose.ts"
} >"$test_helpers/prose.ts"

# Refresh the file specs for the three host packages. The contract keeps its exact registry version:
# pnpm-workspace.yaml resolves that version to the tarball above until the package is published.
node --input-type=module - "$root/ui/package.json" "$vendor" <<'NODE'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const [file, vendor] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(file, 'utf8'));
for (const [field, name, prefix] of [
  ['dependencies', '@omniviewdev/kit', 'omniviewdev-kit-'],
  ['dependencies', '@omniviewdev/runtime', 'omniviewdev-runtime-'],
  ['devDependencies', '@omniviewdev/vite-plugin', 'omniviewdev-vite-plugin-'],
]) {
  const [tarball, ...others] = readdirSync(vendor).filter((entry) => entry.startsWith(prefix) && entry.endsWith('.tgz'));
  if (tarball === undefined || others.length > 0) throw new Error(`expected exactly one ${prefix}*.tgz in ${vendor}`);
  manifest[field][name] = `file:vendor/${tarball}`;
}
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE

# The lockfile pins the integrity of each tarball.
(cd "$root/ui" && pnpm install --no-frozen-lockfile)

echo "vendored omniview $commit:"
(cd "$vendor" && shasum -a 256 ./*.tgz)
