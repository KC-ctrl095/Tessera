#!/bin/sh
# Sourced by android.sh. Only the release signing path may read this folder.
android_key_prepare() {
  KS="${TESSERA_KEYSTORE:-$TOOLCHAIN/android-user/tessera-sideload.jks}"
  KS_PASS_FILE="${TESSERA_KEYSTORE_PASS_FILE:-$TOOLCHAIN/android-user/tessera-sideload.pass}"
  if [ "${TESSERA_ANDROID_PUBLIC_RELEASE:-0}" = 1 ]; then
    [ -n "${TESSERA_KEYSTORE:-}" ] && [ -f "$KS" ] \
      && [ -n "${TESSERA_KEYSTORE_PASS_FILE:-}" ] && [ -s "$KS_PASS_FILE" ] \
      && [ -n "${TESSERA_KEY_ALIAS:-}" ] || {
        echo 'ABORT: public signing requires an existing release key, password file and alias. No key will be generated.' >&2
        return 1
      }
  fi
  if [ -f "$KS" ] && [ ! -s "$KS_PASS_FILE" ]; then
    echo 'ABORT: this release key needs a password file. Re-password legacy sideload keys before building. No key was changed.' >&2
    return 1
  fi
  if [ ! -f "$KS" ] && [ ! -s "$KS_PASS_FILE" ]; then
    mkdir -p "$(dirname "$KS_PASS_FILE")"
    (umask 077; set -C; openssl rand -hex 32 > "$KS_PASS_FILE") || return 1
  fi
  [ -s "$KS_PASS_FILE" ] || { echo 'ABORT: release signing needs a nonempty password file.' >&2; return 1; }
  # Never hand a group/world-readable password to signing tools.
  [ "$(stat -c %a "$KS_PASS_FILE")" = 600 ] || {
    echo 'ABORT: release password file must have mode 600.' >&2; return 1;
  }
  KS_PASS="file:$KS_PASS_FILE"
}

android_key_create() {
  if [ ! -f "$KS" ]; then
    mkdir -p "$(dirname "$KS")"
    (umask 077; keytool -genkeypair -keystore "$KS" \
      -storepass:file "$KS_PASS_FILE" -keypass:file "$KS_PASS_FILE" \
      -alias "${TESSERA_KEY_ALIAS:-tessera}" -keyalg RSA -keysize 2048 \
      -validity 10000 -dname 'CN=Tessera sideload' >/dev/null) || return 1
  fi
  chmod 600 "$KS"
}
