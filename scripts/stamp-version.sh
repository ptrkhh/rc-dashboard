#!/usr/bin/env bash
# On a release tag build, set the workspace version to the tag's, so the agent,
# the apps and the image report the release they ship in. A no-op elsewhere.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ${GITHUB_REF:-} == refs/tags/v* ]] || exit 0
v=${GITHUB_REF#refs/tags/v}
[[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "tag v$v is not a semver version" >&2; exit 1; }
# perl, not sed -i: the macOS runner's sed takes different flags.
V=$v perl -0pi -e 's/(\[workspace\.package\]\nversion = )"[^"]*"/$1"$ENV{V}"/' Cargo.toml
V=$v perl -0pi -e 's/(name = "cdash-(?:agent|tauri)"\nversion = )"[^"]*"/$1"$ENV{V}"/g' Cargo.lock
# Fail here, not as a silently mislabelled build, if either pattern stopped matching.
[[ $(grep -A1 '^\[workspace\.package\]$' Cargo.toml | grep -c "^version = \"$v\"$") == 1 &&
   $(grep -A1 -E '^name = "cdash-(agent|tauri)"$' Cargo.lock | grep -c "^version = \"$v\"$") == 2 ]] || {
  echo "could not stamp version $v into Cargo.toml and Cargo.lock" >&2; exit 1; }
echo "stamped version $v"
