#!/usr/bin/env bash
# Build the plugin and package one archive per platform for the marketplace.
#
#   hack/package.sh <version> [platform...]
#
# Writes dist/<plugin-id>-<os>_<arch>.tar.gz, the names the publish action
# uploads. The plugin ID is the id in plugin.yaml unless PLUGIN_ID is set,
# which publishes the same code under another ID: it is stamped into the
# packaged plugin.yaml, the Go binary (pkg/pluginid, with the version), the
# name of the UI bundle's stylesheet (the host tells the UI the ID it is installed under)
# and the IDs of the checks and visual packs.
# Each archive holds plugin.yaml, README.md, bin/plugin, assets/, checks/ and visuals/ at its root.
# Put the manifest and documentation before the larger platform files.
set -euo pipefail

PLUGIN_ID="${PLUGIN_ID:-$(sed -n 's/^id:[[:space:]]*//p' "$(dirname "$0")/../plugin.yaml" | head -n 1)}"
if [[ ! "$PLUGIN_ID" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "invalid plugin ID '$PLUGIN_ID'" >&2
  exit 1
fi
export OMNIVIEW_PLUGIN_ID="$PLUGIN_ID"
VERSION="${1:?usage: hack/package.sh <version> [platform...]}"
VERSION="${VERSION#v}"
shift
if [ "$#" -eq 0 ]; then
  set -- darwin_arm64 darwin_amd64 linux_amd64 linux_arm64 windows_amd64
fi

cd "$(dirname "$0")/.."

check_pack=checks/workloads.yaml
if [[ -L checks || ! -f "$check_pack" || -L "$check_pack" ]]; then
  echo "expected a regular check pack at $check_pack" >&2
  exit 1
fi

(cd ui && pnpm install --frozen-lockfile && pnpm run build)

rm -rf dist
for platform in "$@"; do
  os="${platform%%_*}"
  arch="${platform#*_}"
  ext=""
  if [ "$os" = "windows" ]; then ext=".exe"; fi

  stage="dist/stage/$platform"
  mkdir -p "$stage/bin" "$stage/assets"

  echo "Building $platform"
  GOOS="$os" GOARCH="$arch" CGO_ENABLED=0 \
    GOWORK=off go build -trimpath \
      -ldflags="-s -w -X github.com/omniview/kubernetes/pkg/pluginid.ID=$PLUGIN_ID -X github.com/omniview/kubernetes/pkg/pluginid.Version=$VERSION" \
      -o "$stage/bin/plugin$ext" ./pkg

  # The released version is the tag, not whatever plugin.yaml said at the time,
  # and the ID is the one the binary and bundle were built for.
  sed -e "s/^version: .*/version: $VERSION/" -e "s/^id: .*/id: $PLUGIN_ID/" \
    plugin.yaml > "$stage/plugin.yaml"
  cp -R ui/dist/assets/. "$stage/assets/"

  # Check and visual pack IDs use the installed plugin ID. Targets keep the
  # stable resource provider (pkg/pluginid.ResourceProvider).
  mkdir -p "$stage/checks" "$stage/visuals"
  sed -e "s#^  - id: [a-z0-9-]*/#  - id: $PLUGIN_ID/#" "$check_pack" > "$stage/$check_pack"

  # Include the visual packs and their artwork without the pack test.
  cp -R visuals/. "$stage/visuals/"
  rm -f "$stage"/visuals/*_test.go
  for pack in "$stage"/visuals/*.json; do
    sed -e "s#^  \"id\": \"[a-z0-9-]*/#  \"id\": \"$PLUGIN_ID/#" "$pack" > "$pack.stamped"
    mv "$pack.stamped" "$pack"
  done

  hack/archive-package.sh "$stage" "dist/$PLUGIN_ID-$platform.tar.gz"
done
rm -rf dist/stage

ls -lh dist
