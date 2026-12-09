#!/bin/bash
# Xcode build phase: copies the staged server (scripts/prepare-server.sh) into the app and signs the two
# helper executables, so the outer app signature seals them:
#   Contents/Helpers/node             official Node.js build (no Homebrew dylibs)
#   Contents/Helpers/homecall-audio   the native ringer / Core Audio / keep-awake helper (native/)
#   Contents/Resources/server/        server/src, shared, web/dist, sounds, node_modules (ws, zod)
set -euo pipefail
STAGE="$PROJECT_DIR/build/server-bundle"
if [ ! -x "$STAGE/node" ] || [ ! -x "$STAGE/homecall-audio" ] || [ ! -f "$STAGE/server/server/src/index.ts" ]; then
  echo "error: $STAGE is missing. Run host-app/scripts/prepare-server.sh first."
  exit 1
fi
APP="$TARGET_BUILD_DIR/$WRAPPER_NAME"
mkdir -p "$APP/Contents/Helpers" "$APP/Contents/Resources/server"
rsync -a --delete "$STAGE/server/" "$APP/Contents/Resources/server/"
install -m 755 "$STAGE/node" "$APP/Contents/Helpers/node"
install -m 755 "$STAGE/homecall-audio" "$APP/Contents/Helpers/homecall-audio"

if [ "${CODE_SIGNING_ALLOWED:-YES}" = YES ] && [ -n "${EXPANDED_CODE_SIGN_IDENTITY:-}" ]; then
  ts=--timestamp=none
  [ "${CONFIGURATION:-Debug}" = Release ] && ts=--timestamp
  for b in node homecall-audio; do
    codesign --force --options runtime $ts --entitlements "$PROJECT_DIR/HomeCallHost/Helper.entitlements" \
      --sign "$EXPANDED_CODE_SIGN_IDENTITY" "$APP/Contents/Helpers/$b"
  done
fi
