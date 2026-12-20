#!/usr/bin/env bash
# Keep the local and marketplace archive layouts identical.
set -euo pipefail
stage=$1
archive=$2
cp "$(dirname "$0")/../README.md" "$stage/README.md"

# The stage is disposable. Normalize its metadata and archive paths in a fixed order.
TZ=UTC0 find "$stage" -exec touch -h -t 197001010000.00 {} +
case "$(tar --version)" in
  *bsdtar*) owner=(--uid 0 --gid 0 --uname root --gname root) ;;
  *) owner=(--owner=root:0 --group=root:0) ;;
esac

(
  cd "$stage"
  printf '%s\n' plugin.yaml README.md
  find bin assets checks visuals -print | LC_ALL=C sort
) | COPYFILE_DISABLE=1 tar -c -f - --format=ustar --no-recursion "${owner[@]}" -C "$stage" -T - | gzip -n > "$archive"
