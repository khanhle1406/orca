#!/usr/bin/env bash
# Usage: run-matrix.sh <base-root> <focused-root> <out.jsonl>; run from the checkout that provides Electron and Playwright.
set -u
here=$(dirname "$0")
base=$1
focused=$2
out=$3
: > "$out"
run() { ORCA_BACKGROUND_LAUNCH=1 THROTTLE=${THROTTLE:-1} node "$here/run.cjs" "$@" 2>&1 | grep -E '^\{|rror' >> "$out"; }
for spec in "steps dom 3" "realtime dom 3" "realtime webgl 3" "steps webgl 2"; do
  set -- $spec
  run "$base" base "$3" "$1" "$2"
  run "$focused" focused "$3" "$1" "$2"
done
if [ "${SKIP_THROTTLE:-0}" != 1 ]; then
  THROTTLE=4 run "$base" base 2 realtime dom
  THROTTLE=4 run "$focused" focused 2 realtime dom
fi
