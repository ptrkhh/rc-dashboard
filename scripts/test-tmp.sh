#!/bin/sh
# Cargo starts every test binary through this (.cargo/config.toml). The tests name their temp folders after
# their process and leave them behind, so each binary gets a TMPDIR of its own, removed when it ends.
# The empty CODEX_HOME keeps them from summarizing the real Codex sessions of whoever runs them, on that plan.
hash=${1##*-}
[ ${#hash} = 16 ] || exec "$@" # no hash in its name: `cargo run`, not a test
dir=$(mktemp -d "${TMPDIR:-/tmp}/cdash-t.XXXXXX") || exit
trap 'rm -rf "$dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
TMPDIR=$dir CODEX_HOME=${CODEX_HOME:-$dir} "$@"
