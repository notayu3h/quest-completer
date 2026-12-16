#!/bin/bash
# Builds "Quest Completer.app" next to this script.
#   ./build-app.sh          -> app bundle only
#   ./build-app.sh --dmg    -> app bundle + dist/Quest Completer.dmg
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
APP="$DIR/Quest Completer.app"
RES="$APP/Contents/Resources"
DK="$RES/dqc"
MAKE_DMG=0
for arg in "$@"; do
  [ "$arg" = "--dmg" ] && MAKE_DMG=1
done

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$DK/data"

# ---------------------------------------------------------------- native shell
# Universal so the app runs on both Apple silicon and Intel Macs.
echo "compiling shell (universal)…"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
swiftc -O -target arm64-apple-macos11 -o "$TMP/shell-arm64" "$DIR/app/main.swift" \
  -framework Cocoa -framework WebKit
swiftc -O -target x86_64-apple-macos11 -o "$TMP/shell-x64" "$DIR/app/main.swift" \
  -framework Cocoa -framework WebKit
lipo -create "$TMP/shell-arm64" "$TMP/shell-x64" -output "$APP/Contents/MacOS/QuestCompleter"

cp "$DIR/app/Info.plist" "$APP/Contents/Info.plist"
cp "$DIR/app/AppIcon.icns" "$RES/AppIcon.icns"
cp "$DIR/app/status.png" "$DK/status.png"
cp "$DIR/cli.mjs" "$DIR/ui.mjs" "$DIR/ui.html" "$DIR/runner.m" "$DK/"
cp "$DIR/data/games.json" "$DK/data/games.json"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# ---------------------------------------------------------------- dummy game runner
# Prebuilt so the app never needs clang at runtime.
echo "compiling runner (universal)…"
clang -arch arm64 -arch x86_64 -fobjc-arc -O2 -framework Cocoa -o "$DK/prebuilt-runner" "$DIR/runner.m"
chmod 755 "$DK/prebuilt-runner"

# ---------------------------------------------------------------- bundled runtime
# Ship Node inside the bundle so the app needs nothing installed at runtime.
# A universal node binary is preferred (the one from nodejs.org is universal);
# otherwise the host architecture's node is bundled.
node_is_universal() {
  local archs
  archs="$(lipo -archs "$1" 2>/dev/null || true)"
  case "$archs" in
    *arm64*x86_64*|*x86_64*arm64*) return 0 ;;
    *) return 1 ;;
  esac
}
pick_node() {
  local cands=()
  [ -n "${DQC_NODE:-}" ] && cands+=("$DQC_NODE")
  cands+=("$(command -v node || true)" "/usr/local/bin/node" "/opt/homebrew/bin/node" "/usr/bin/node")
  for c in "${cands[@]}"; do
    [ -n "$c" ] && [ -x "$c" ] && node_is_universal "$c" && { echo "$c"; return 0; }
  done
  for c in "${cands[@]}"; do
    [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return 0; }
  done
  return 1
}
if ! NODE="$(pick_node)"; then
  echo "node not found — install Node.js (brew install node) to bundle the runtime" >&2
  exit 1
fi
echo "bundling runtime ($(basename "$NODE"), $(lipo -archs "$NODE" 2>/dev/null || echo unknown))…"
cp -L "$NODE" "$DK/node"
chmod 755 "$DK/node"

# ---------------------------------------------------------------- sign
codesign --force --sign - "$APP" >/dev/null 2>&1 && echo "signed (ad-hoc)"
codesign --verify --deep --strict "$APP" >/dev/null 2>&1 || echo "warning: ad-hoc signature did not verify"

echo "built: $APP ($(du -sh "$APP" | cut -f1))"

# ---------------------------------------------------------------- optional dmg
if [ "$MAKE_DMG" = "1" ]; then
  STAGE="$TMP/dmg"
  mkdir -p "$STAGE" "$DIR/dist"
  cp -R "$APP" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  # Volume icon (needs SetFile from the command line tools; harmless if absent)
  cp "$DIR/app/AppIcon.icns" "$STAGE/.VolumeIcon.icns"
  [ -x /usr/bin/SetFile ] && /usr/bin/SetFile -a C "$STAGE" 2>/dev/null || true
  rm -f "$DIR/dist/Quest Completer.dmg"
  hdiutil create -quiet -volname "Quest Completer" -srcfolder "$STAGE" -ov -format UDZO \
    "$DIR/dist/Quest Completer.dmg"
  echo "dmg:   $DIR/dist/Quest Completer.dmg ($(du -sh "$DIR/dist/Quest Completer.dmg" | cut -f1))"
fi
