#!/usr/bin/env bash
# Usage: capture.sh <base-root> <focused-root> <out.mp4>; records the 60 Hz WebGL replay of both roots side by side (needs ffmpeg).
# Offscreen capture does not scale WebGL canvases under an emulated device scale, so recordings use BENCH_DPR=1.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
for spec in "base|$1|main $(git -C "$1" rev-parse --short HEAD) (before)" "focused|$2|PR $(git -C "$2" rev-parse --short HEAD) (after)"; do
  IFS='|' read -r label root title <<< "$spec"
  BENCH_DPR=1 BENCH_TITLE="$title" BENCH_CAPTURE_DIR="$tmp/$label" ORCA_BACKGROUND_LAUNCH=1 \
    node "$here/run.cjs" "$root" "$label" 1 realtime webgl | grep '^{'
  node -e '
    const fs = require("node:fs"), dir = process.argv[1]
    const frames = JSON.parse(fs.readFileSync(`${dir}/frames.json`, "utf8"))
    const list = frames.map((f, i) => `file '\''${f.name}'\''\nduration ${(Math.max(1, (frames[i + 1]?.t ?? f.t + 500) - f.t) / 1000).toFixed(4)}`)
    fs.writeFileSync(`${dir}/list.txt`, `${list.join("\n")}\nfile '\''${frames.at(-1).name}'\''\n`)
  ' "$tmp/$label"
  ffmpeg -v error -y -f concat -safe 0 -i "$tmp/$label/list.txt" -vf "crop=600:440:0:0,fps=60,format=yuv420p" -c:v libx264 -crf 18 "$tmp/$label.mp4"
done
ffmpeg -v error -y -i "$tmp/base.mp4" -i "$tmp/focused.mp4" -filter_complex \
  "[0:v]tpad=stop_mode=clone:stop_duration=1[a];[1:v]tpad=stop_mode=clone:stop_duration=1[b];[a]pad=iw+8:ih:0:0:color=0x333333[a2];[a2][b]hstack=inputs=2:shortest=0,format=yuv420p" \
  -c:v libx264 -crf 18 -movflags +faststart "$3"
rm -rf "$tmp"
