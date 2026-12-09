#!/bin/bash
# Stages what HomeCall Host bundles into host-app/build/server-bundle:
#   node             an official Node.js build from nodejs.org (checksum verified). Not Homebrew's node:
#                    that one links Homebrew's dylibs and would not run on a Mac without them.
#   homecall-audio   the native helper (native/HomeCallAudio.swift)
#   server/          package.json, server/src, shared, web/dist, sounds, node_modules/{ws,zod}
# Then starts the staged server once on a free port as a smoke test.
#
#   host-app/scripts/prepare-server.sh             this Mac's architecture (development)
#   host-app/scripts/prepare-server.sh --universal arm64 + x86_64 (release)
#   NODE_VERSION=26.14.0 (default)    NODE_CACHE=<dir> keeps downloaded tarballs (default host-app/build/node-cache)
set -euo pipefail
HOST="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HOST/.." && pwd)"
OUT="$HOST/build/server-bundle"
NODE_VERSION="${NODE_VERSION:-26.14.0}"
NODE_CACHE="${NODE_CACHE:-$HOST/build/node-cache}"
ARCHS=("$(uname -m)")
[ "${1:-}" = --universal ] && ARCHS=(arm64 x86_64)

say() { printf '\033[1m%s\033[0m\n' "$*"; }
rm -rf "$OUT"
mkdir -p "$OUT/server" "$NODE_CACHE"

# ---- Node.js (official build, SHA-256 checked against nodejs.org's SHASUMS256.txt)
nodes=()
for arch in "${ARCHS[@]}"; do
  na="$arch"; [ "$arch" = x86_64 ] && na=x64
  name="node-v$NODE_VERSION-darwin-$na"
  if [ ! -x "$NODE_CACHE/$name/bin/node" ]; then
    say "Downloading Node.js $NODE_VERSION ($na)"
    (cd "$NODE_CACHE" &&
      curl -fsSLo "SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" &&
      curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" &&
      grep " $name.tar.gz\$" "SHASUMS256-$NODE_VERSION.txt" | shasum -a 256 -c - &&
      tar xzf "$name.tar.gz" && rm "$name.tar.gz")
  fi
  nodes+=("$NODE_CACHE/$name/bin/node")
done
if [ "${#nodes[@]}" -gt 1 ]; then lipo -create "${nodes[@]}" -output "$OUT/node"; else cp "${nodes[0]}" "$OUT/node"; fi
chmod 755 "$OUT/node"

# ---- native helper (same flags as native/build.sh, per architecture)
helpers=()
for arch in "${ARCHS[@]}"; do
  swiftc -O -swift-version 5 -target "$arch-apple-macos14.0" \
    -framework CoreAudio -framework AudioToolbox -framework AVFoundation -framework IOKit \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$ROOT/native/Info.plist" \
    -suppress-warnings -o "$OUT/homecall-audio-$arch" "$ROOT/native/HomeCallAudio.swift"
  helpers+=("$OUT/homecall-audio-$arch")
done
lipo -create "${helpers[@]}" -output "$OUT/homecall-audio"
rm -f "${helpers[@]}"

# ---- server, web app, sounds, runtime dependencies
(cd "$ROOT" && [ -f sounds/ringtone.wav ] || node scripts/gen-sounds.mjs)
(cd "$ROOT" && npx vite build --logLevel warn)
S="$OUT/server"
cp "$ROOT/package.json" "$S/"
mkdir -p "$S/server" "$S/web" "$S/node_modules"
rsync -a --exclude test "$ROOT/server/src" "$S/server/"
rsync -a --exclude samples "$ROOT/shared" "$S/"
rsync -a "$ROOT/web/dist" "$S/web/"
rsync -a --include '*.wav' --exclude '*' "$ROOT/sounds/" "$S/sounds/"
for dep in ws zod; do rsync -a "$ROOT/node_modules/$dep" "$S/node_modules/"; done

# ---- smoke test: the staged server starts with the staged Node and answers /api/health
say "Smoke test"
tmp="$(mktemp -d)"
port=$((47900 + RANDOM % 80))
HOMECALL_ENV_FILE=/dev/null HOMECALL_PORT=$port HOMECALL_DATA_DIR="$tmp" HOMECALL_NATIVE_DRY_RUN=1 HOMECALL_TURN_ENABLED=0 \
  HOMECALL_OPEN_RECEIVER_ON_START=0 HOMECALL_NATIVE_HELPER="$OUT/homecall-audio" \
  "$OUT/node" "$S/server/src/index.ts" >"$tmp/log" 2>&1 &
pid=$!
ok=""
for _ in $(seq 1 40); do curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && ok=1 && break; sleep 0.25; done
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null || true
if [ -z "$ok" ]; then cat "$tmp/log"; rm -rf "$tmp"; echo "smoke test failed"; exit 1; fi
rm -rf "$tmp"
say "Staged $(du -sh "$OUT" | cut -f1) in $OUT (Node $NODE_VERSION, ${ARCHS[*]})"
