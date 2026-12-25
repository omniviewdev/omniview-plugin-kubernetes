#!/usr/bin/env bash
# Build the plugin and pack one archive per platform for the marketplace.
#
#   hack/package.sh <version> [platform...]
#
# Writes dist/<plugin-id>-<os>_<arch>.tar.gz, the names the publish action
# uploads. The plugin ID is the id in plugin.yaml unless PLUGIN_ID is set,
# which publishes the same code under another ID: it is linked into the Go
# binary (pkg/pluginid, with the version) and built into the UI bundle (the
# host tells the UI the ID it is installed under), and `ov plugin pack` stamps
# it into the packaged plugin.yaml and the IDs of the checks and visual packs.
#
# `ov plugin pack` makes the archives (plugin-sdk's docs/ov.md): what they
# hold comes from plugin.yaml, the UI build's list of files and the binary. It
# describes the binary of this machine's platform, so one is built beside the
# asked platforms when it is not among them.
set -euo pipefail
cd "$(dirname "$0")/.."

PLUGIN_ID="${PLUGIN_ID:-$(sed -n 's/^id:[[:space:]]*//p' plugin.yaml | head -n 1)}"
if [[ ! "$PLUGIN_ID" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "invalid plugin ID '$PLUGIN_ID'" >&2
  exit 1
fi
export OMNIVIEW_PLUGIN_ID="$PLUGIN_ID"
export GOWORK=off
VERSION="${1:?usage: hack/package.sh <version> [platform...]}"
VERSION="${VERSION#v}"
shift
if [ "$#" -eq 0 ]; then
  set -- darwin_arm64 darwin_amd64 linux_amd64 linux_arm64 windows_amd64 windows_arm64
fi

# Before the first build: a run that fails leaves no archive of an earlier one to be taken for its own.
rm -rf dist

(cd ui && pnpm install --frozen-lockfile && OMNIVIEW_BUILD_OUTPUT_DIRECTORY=dist pnpm run build)

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

build() {
  local platform="$1" out="$2" ext=""
  if [ "${platform%%_*}" = "windows" ]; then ext=".exe"; fi
  echo "Building $platform"
  GOOS="${platform%%_*}" GOARCH="${platform#*_}" CGO_ENABLED=0 go build -trimpath \
    -ldflags="-s -w -X github.com/omniview/kubernetes/pkg/pluginid.ID=$PLUGIN_ID -X github.com/omniview/kubernetes/pkg/pluginid.Version=$VERSION" \
    -o "$out/$platform/plugin$ext" ./pkg
}

for platform in "$@"; do
  build "$platform" "$stage/bin"
done
host="$(go env GOHOSTOS)_$(go env GOHOSTARCH)"
described=()
if [ ! -d "$stage/bin/$host" ]; then
  # Packed with the rest and removed after: `pack` needs a binary that runs here.
  build "$host" "$stage/bin"
  described=("$host")
fi

go build -C tools/ov -o "$stage/ov" github.com/omniviewdev/plugin-sdk/cmd/ov

"$stage/ov" plugin pack --binaries "$stage/bin" --id "$PLUGIN_ID" --version "$VERSION"
for platform in ${described[@]+"${described[@]}"}; do
  rm "dist/$PLUGIN_ID-$platform.tar.gz"
done

ls -lh dist
