#!/bin/sh
# Sign already-built release APKs: all in a build's output folder, or one file (a release's app, which GitHub
# builds unsigned and a maintainer signs, scripts/release-finish.py).
#
#   sh scripts/android-sign.sh APK_FOLDER | --file UNSIGNED SIGNED
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
TOOLCHAIN="${TESSERA_TOOLCHAIN:-$HOME/.local/share/tessera-toolchain}"
FROM=${1:?APK output folder, or --file UNSIGNED SIGNED, required}
# shellcheck source=scripts/android-key.sh
. "$ROOT/scripts/android-key.sh"
android_key_prepare
android_key_create
BT="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
sign_one() {
  "$BT/zipalign" -f -p 4 "$1" "$2.aligned"
  # No --key-pass: apksigner then unlocks the key with the store password (the
  # same one here). Given the same file twice, it would read a second line.
  "$BT/apksigner" sign --ks "$KS" --ks-key-alias "${TESSERA_KEY_ALIAS:-tessera}" --ks-pass "$KS_PASS" --out "$2" "$2.aligned"
  "$BT/apksigner" verify "$2"
  rm -f "$2.aligned" "$2.idsig"
}
if [ "$FROM" = --file ]; then
  sign_one "${2:?unsigned APK required}" "${3:?name for the signed APK required}"
  exit 0
fi
[ -n "$(find "$FROM" -path '*/release/*' -name '*-unsigned.apk' -print -quit)" ] || {
  echo 'ABORT: no unsigned release APK was produced.' >&2; exit 1
}
find "$FROM" -path '*/release/*' -name '*-unsigned.apk' | while read -r apk; do
  sign_one "$apk" "${apk%-unsigned.apk}.apk"
  rm -f "$apk"
done
