#!/bin/sh
# Sign already-built release APKs. CI calls this only after all build tools finish.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
TOOLCHAIN="${TESSERA_TOOLCHAIN:-$HOME/.local/share/tessera-toolchain}"
APK_DIR=${1:?APK output folder required}
# shellcheck source=scripts/android-key.sh
. "$ROOT/scripts/android-key.sh"
android_key_prepare
android_key_create
BT="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
[ -n "$(find "$APK_DIR" -path '*/release/*' -name '*-unsigned.apk' -print -quit)" ] || {
  echo 'ABORT: no unsigned release APK was produced.' >&2; exit 1
}
find "$APK_DIR" -path '*/release/*' -name '*-unsigned.apk' | while read -r apk; do
  out="${apk%-unsigned.apk}.apk"
  "$BT/zipalign" -f -p 4 "$apk" "$out.aligned"
  # No --key-pass: apksigner then unlocks the key with the store password (the
  # same one here). Given the same file twice, it would read a second line.
  "$BT/apksigner" sign --ks "$KS" --ks-key-alias "${TESSERA_KEY_ALIAS:-tessera}" --ks-pass "$KS_PASS" --out "$out" "$out.aligned"
  "$BT/apksigner" verify "$out"
  rm -f "$out.aligned" "$apk"
done
