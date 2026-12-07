#!/bin/sh
# Keep the local and marketplace archive layouts identical.
set -eu
stage=$1
archive=$2
cp "$(dirname "$0")/../README.md" "$stage/README.md"
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$stage" plugin.yaml README.md bin assets visuals
