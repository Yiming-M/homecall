#!/bin/bash
# Builds a notarized HomeCall Host dmg for GitHub Releases. PREPARED: `--build-only` ran on 2026-12-09
# (universal archive + Developer ID export + signature checks pass); steps 4-6 (notarization, dmg) were
# not run. Nothing is uploaded except the notarization submissions to Apple.
#
#   host-app/scripts/release.sh            archive → Developer ID export → notarize + staple the app → dmg
#                                          → notarize + staple the dmg → print the SHA-256 for the cask
#   host-app/scripts/release.sh --build-only   stop after the Developer ID export and its signature checks
#
# Signing: the archive is signed for development (automatic); the export re-signs the app and its helpers
# with Developer ID through Xcode's cloud signing (-allowProvisioningUpdates), so no Developer ID
# certificate is needed in the keychain. The Apple ID signed in to Xcode needs the Account Holder role or
# Admin with access to cloud-managed Developer ID certificates.
#
# One-time setup for notarization:
#   xcrun notarytool store-credentials homecall-notary --apple-id <id> --team-id ABCDE12345
#   (app-specific password from appleid.apple.com; stored in the keychain, never in this repo)
# Environment: NOTARY_PROFILE (default homecall-notary), VERSION (default MARKETING_VERSION in project.yml).
set -euo pipefail
HOST="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HOST"
PROFILE="${NOTARY_PROFILE:-homecall-notary}"
VERSION="${VERSION:-$(sed -n 's/^ *MARKETING_VERSION: "\(.*\)"/\1/p' project.yml)}"
OUT="$HOST/build/release"
APP_NAME="HomeCall Host"
say() { printf '\033[1m%s\033[0m\n' "$*"; }

rm -rf "$OUT"
mkdir -p "$OUT"

say "1/6 Stage Node and the server (universal)"
./scripts/prepare-server.sh --universal
# Nothing private to this Mac may ship: check the staged server (with the built web app in server/web/dist)
# and the native helper. The official Node binary is left out: nodejs.org built it, and its checksum is verified.
node "$HOST/../scripts/leak-guard.mjs" "$HOST/build/server-bundle/server" "$HOST/build/server-bundle/homecall-audio"

say "2/6 Archive $VERSION (Release, universal, hardened runtime)"
xcodegen generate --quiet
xcodebuild -project HomeCallHost.xcodeproj -scheme HomeCallHost -configuration Release \
  -archivePath "$OUT/HomeCallHost.xcarchive" -allowProvisioningUpdates \
  ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO MARKETING_VERSION="$VERSION" \
  archive

say "3/6 Export (method developer-id, cloud signing)"
cat >"$OUT/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>developer-id</string>
  <key>teamID</key><string>ABCDE12345</string>
  <key>signingStyle</key><string>automatic</string>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$OUT/HomeCallHost.xcarchive" -exportOptionsPlist "$OUT/export.plist" \
  -exportPath "$OUT/export" -allowProvisioningUpdates
APP="$OUT/export/$APP_NAME.app"

# Every executable must carry the Developer ID signature, the hardened runtime and a secure timestamp.
for bin in "$APP/Contents/MacOS/$APP_NAME" "$APP/Contents/Helpers/node" "$APP/Contents/Helpers/homecall-audio"; do
  info="$(codesign -dvv "$bin" 2>&1)"
  grep -q "Authority=Developer ID Application" <<<"$info" || { echo "not Developer ID signed: $bin"; exit 1; }
  grep -q "flags=.*runtime" <<<"$info" || { echo "no hardened runtime: $bin"; exit 1; }
  grep -q "Timestamp=" <<<"$info" || { echo "no secure timestamp: $bin"; exit 1; }
done
codesign --verify --deep --strict --verbose=2 "$APP"
if [ "${1:-}" = --build-only ]; then say "Stopped before notarization (--build-only): $APP"; exit 0; fi

say "4/6 Notarize and staple the app"
ditto -c -k --keepParent "$APP" "$OUT/app.zip"
xcrun notarytool submit "$OUT/app.zip" --keychain-profile "$PROFILE" --wait
xcrun stapler staple "$APP"

say "5/6 Build the dmg (app + /Applications link)"
DMG="$OUT/HomeCall-Host-$VERSION.dmg"
mkdir -p "$OUT/dmg"
ditto "$APP" "$OUT/dmg/$APP_NAME.app"
ln -s /Applications "$OUT/dmg/Applications"
hdiutil create -volname "$APP_NAME" -srcfolder "$OUT/dmg" -fs HFS+ -format UDZO -ov "$DMG"
# Cloud-managed certificates sign only inside Xcode; sign the dmg itself when a local Developer ID identity
# exists (optional: the app inside is signed, notarized and stapled either way).
if security find-identity -v -p codesigning | grep -q "Developer ID Application"; then
  codesign --sign "Developer ID Application" --timestamp "$DMG"
fi

say "6/6 Notarize and staple the dmg"
xcrun notarytool submit "$DMG" --keychain-profile "$PROFILE" --wait
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
spctl --assess --type execute --verbose=2 "$APP"

say "Done: $DMG"
echo "sha256 for packaging/homebrew-tap/Casks/homecall-host.rb (version \"$VERSION\"):"
shasum -a 256 "$DMG" | cut -d' ' -f1
echo "Next (manual): attach the dmg to the GitHub release v$VERSION of Yiming-M/homecall, then update the cask's version and sha256."
