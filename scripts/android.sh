#!/bin/sh
# Build the Android app. Tauri's Android build uses symlinks, which some
# network shares (SMB/CIFS) do not support, so the source is mirrored to local
# disk first and the APK is copied back to ./out/.
#
#   sh scripts/android.sh [debug|release] [x86_64|aarch64|all]
set -eu
MODE="${1:-debug}"
ARCH="${2:-aarch64}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLCHAIN="${TESSERA_TOOLCHAIN:-$HOME/.local/share/tessera-toolchain}"
# shellcheck disable=SC1091
[ -f "$TOOLCHAIN/env.sh" ] && . "$TOOLCHAIN/env.sh"
BUILD="${TESSERA_ANDROID_BUILD:-$HOME/.cache/tessera/android-build}"
# Public builds must use an existing, private release key, never the local fallback.
if [ "${TESSERA_ANDROID_PUBLIC_RELEASE:-0}" = 1 ]; then
  [ "$MODE" = release ] || { echo 'ABORT: public APKs must use release mode.' >&2; exit 1; }
  if [ -z "${TESSERA_KEYSTORE:-}" ] || [ ! -f "$TESSERA_KEYSTORE" ] \
    || [ -z "${TESSERA_KEYSTORE_PASS_FILE:-}" ] || [ ! -s "$TESSERA_KEYSTORE_PASS_FILE" ] \
    || [ -z "${TESSERA_KEY_ALIAS:-}" ]; then
    echo 'ABORT: public release needs TESSERA_KEYSTORE, TESSERA_KEYSTORE_PASS_FILE and TESSERA_KEY_ALIAS. No key will be generated.' >&2
    exit 1
  fi
fi
case "$MODE:$ARCH" in debug:aarch64|debug:x86_64|debug:all|release:aarch64|release:x86_64|release:all) ;; *) echo 'Invalid Android mode or architecture.' >&2; exit 1 ;; esac
if [ "$MODE" = release ] && [ "${TESSERA_ANDROID_DEFER_SIGN:-0}" != 1 ]; then
  # Validate before the expensive build. Existing keys are never re-passworded here.
  # shellcheck source=scripts/android-key.sh
  . "$ROOT/scripts/android-key.sh"
  android_key_prepare
fi

# Tauri writes these once (`cargo tauri android init`) and git ignores them, so a copy of the
# source from git lacks them. Without proguard-tauri.pro the release shrinker drops the methods
# the Rust side calls (getPluginManager) and the app crashes the moment it opens.
for f in gen/android/app/proguard-tauri.pro gen/android/app/tauri.build.gradle.kts gen/android/tauri.settings.gradle; do
  if [ ! -f "$ROOT/apps/tessera/src-tauri/$f" ]; then
    echo "ABORT: apps/tessera/src-tauri/$f is missing (made by 'cargo tauri android init', not in git); the APK would crash on start." >&2
    exit 1
  fi
done

# SECURITY: the Android WebView must not inject Tauri's IPC bridge into iframes
# (whiteboards show untrusted content there). The vendored wry scopes injection
# to the app origin (see vendor/README.md); refuse to build without it.
ALL_FRAMES='addDocumentStartJavaScript(this, script, setOf("\*"))'
if ! grep -q 'wry = { path = "vendor/wry" }' "$ROOT/Cargo.toml" \
  || grep -q "$ALL_FRAMES" "$ROOT/vendor/wry/src/android/kotlin/RustWebView.kt" \
  || ! grep -q '!is_document_start_script_enabled && own_pages' "$ROOT/vendor/wry/src/android/mod.rs"; then
  echo "SECURITY ABORT: the patched wry (vendor/wry) is missing or reverted; see vendor/README.md." >&2
  exit 1
fi

echo "==> building web UI"
# npm ci: exactly the versions in package-lock.json, and no package's install scripts run.
( cd "$ROOT/apps/tessera/ui" && { [ -d node_modules ] || npm ci --no-bin-links --ignore-scripts --no-audit --no-fund; } ) >/dev/null
( cd "$ROOT/apps/tessera/ui" && npm run build )
# The licence texts travel inside the interface (lib/licences.ts), so inside the APK: an app
# without them may not be handed out.
if ! grep -lq 'THIRD_PARTY_NOTICES.md explains what is where' "$ROOT/apps/tessera/ui/dist/assets/"*.js; then
  echo "ABORT: the web UI build lacks the licence texts (apps/tessera/ui/src/lib/licences.ts)." >&2
  exit 1
fi

echo "==> mirroring sources to $BUILD"
mkdir -p "$BUILD"
rsync -a --delete \
  --exclude '/target' --exclude '/out' --exclude 'node_modules' --exclude '.git' \
  --exclude 'gen/android/app/build' --exclude 'gen/android/.gradle' --exclude 'gen/android/buildSrc/build' \
  --exclude 'gen/android/app/src/main/jniLibs' \
  --exclude 'gen/android/app/src/main/java/dev/tessera/app/generated' \
  "$ROOT/" "$BUILD/src/"
# wry writes its Kotlin (with Tessera's patches, vendor/wry) into `generated/`
# when its build script runs. Those files belong to the mirror: a copy from the
# repo would carry an old timestamp, cargo would see nothing newer and Gradle
# would compile stale Kotlin without the patches. When the patched Kotlin
# changes, drop the old output so wry writes it again.
GEN_DIR="$BUILD/src/apps/tessera/src-tauri/gen/android/app/src/main/java/dev/tessera/app/generated"
KOTLIN_SUM=$(cat "$ROOT"/vendor/wry/src/android/kotlin/*.kt | sha256sum | cut -d' ' -f1)
if [ "$(cat "$BUILD/wry-kotlin.sha256" 2>/dev/null)" != "$KOTLIN_SUM" ]; then
  rm -rf "$GEN_DIR"
  echo "$KOTLIN_SUM" > "$BUILD/wry-kotlin.sha256"
fi
chmod +x "$BUILD/src/apps/tessera/src-tauri/gen/android/gradlew" 2>/dev/null || true
# Re-run tauri-build so plugin Android libraries are always wired into Gradle,
# and our own plugin's build script too: it records the path of its Android
# sources, which must be this mirror's (the target dir is shared).
touch "$BUILD/src/apps/tessera/src-tauri/build.rs" "$BUILD/src/apps/tessera/src-tauri/plugins/background/build.rs"

set -- --apk
[ "$MODE" = "debug" ] && set -- "$@" --debug
if [ "$ARCH" = "all" ]; then set -- "$@" --target aarch64 --target armv7 --target x86_64; else set -- "$@" --target "$ARCH"; fi

# Do not re-sign or copy a stale APK from an earlier build.
rm -rf "$BUILD/src/apps/tessera/src-tauri/gen/android/app/build/outputs/apk"
echo "==> cargo tauri android build $*"
( cd "$BUILD/src/apps/tessera/src-tauri" && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tessera/target}" cargo tauri android build "$@" )

# The rules that keep what the Rust side calls (above) were there when the shrinker ran.
if ! grep -q getPluginManager "$BUILD/src/apps/tessera/src-tauri/gen/android/app/proguard-tauri.pro"; then
  echo "ABORT: Tauri's rules for the release shrinker are missing (proguard-tauri.pro); the APK would crash on start." >&2
  exit 1
fi

# SECURITY: check what was actually compiled into this APK.
GEN_WEBVIEW="$BUILD/src/apps/tessera/src-tauri/gen/android/app/src/main/java/dev/tessera/app/generated/RustWebView.kt"
if ! grep -q "appOrigins" "$GEN_WEBVIEW" || grep -q "$ALL_FRAMES" "$GEN_WEBVIEW"; then
  echo "SECURITY ABORT: the built WebView injects Tauri's IPC bridge into all frames; not shipping this APK." >&2
  exit 1
fi
# Every Tessera patch in vendor/wry's Kotlin must be in what Gradle compiled.
for f in "$ROOT"/vendor/wry/src/android/kotlin/*.kt; do
  # (grep -c exits 1 when it counts none, which `set -e` would take for a failure.)
  want=$(grep -c "TESSERA" "$f" || true)
  have=$(grep -c "TESSERA" "$GEN_DIR/$(basename "$f")" 2>/dev/null || true); have=${have:-0}
  if [ "$want" != "$have" ]; then
    echo "ABORT: $(basename "$f") was built without Tessera's Android patches ($have of $want); not shipping this APK." >&2
    rm -f "$BUILD/wry-kotlin.sha256"
    exit 1
  fi
done

# CI builds without any signing secret, then signs in a separate step.
if [ "$MODE" = release ] && [ "${TESSERA_ANDROID_DEFER_SIGN:-0}" = 1 ]; then exit 0; fi
mkdir -p "$ROOT/out"
if [ "$MODE" = "release" ]; then
  sh "$ROOT/scripts/android-sign.sh" "$BUILD/src/apps/tessera/src-tauri/gen/android/app/build/outputs/apk"
fi
find "$BUILD/src/apps/tessera/src-tauri/gen/android/app/build/outputs/apk" -path "*/$MODE/*" -name '*.apk' | while read -r apk; do
  name="tessera-$(basename "$(dirname "$(dirname "$apk")")")-$(basename "$(dirname "$apk")")-$ARCH.apk"
  cp "$apk" "$ROOT/out/$name"
  echo "==> $ROOT/out/$name"
done
