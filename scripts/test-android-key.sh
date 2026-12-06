#!/bin/sh
# Only throwaway keys and toolchain folders. No Android SDK needed.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
TOOLCHAIN="$TMP/toolchain with spaces"
export TOOLCHAIN
. "$ROOT/scripts/android-key.sh"
! TESSERA_ANDROID_PUBLIC_RELEASE=1 android_key_prepare 2>/dev/null
[ ! -e "$TOOLCHAIN/android-user/tessera-sideload.pass" ]
android_key_prepare
[ "$(stat -c %a "$KS_PASS_FILE")" = 600 ]
[ "$(wc -c < "$KS_PASS_FILE")" -ge 64 ]
[ ! -e "$KS" ]
# A new password is stable on subsequent runs, never silently regenerated.
sum=$(sha256sum "$KS_PASS_FILE")
android_key_prepare
[ "$(sha256sum "$KS_PASS_FILE")" = "$sum" ]
# Key creation passes paths as single arguments, not a shell-expanded list.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/keytool" <<'SH'
#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -keystore) shift; store=$1 ;;
    -storepass:file|-keypass:file) shift; [ -s "$1" ] ;;
    -storepass|-keypass) exit 1 ;;
  esac
  shift
done
: > "$store"
SH
chmod +x "$TMP/bin/keytool"
PATH="$TMP/bin:$PATH" android_key_create
[ "$(stat -c %a "$KS")" = 600 ]
rm "$KS_PASS_FILE"
! android_key_prepare 2>/dev/null
[ ! -e "$KS_PASS_FILE" ]
# Existing keys never get a generated password that does not fit the key.
[ -f "$KS" ]
printf '%s' 'fixture-only password' > "$KS_PASS_FILE"
chmod 644 "$KS_PASS_FILE"
! android_key_prepare 2>/dev/null
chmod 600 "$KS_PASS_FILE"
android_key_prepare
printf '%s\n' 'Android signing password checks passed (8 cases).'
# Verify the coordinator migration syntax on disposable keys only.
if command -v keytool >/dev/null 2>&1; then
  for type in JKS PKCS12; do
    key="$TMP/$type.jks"
    pass="$TMP/$type.pass"
    openssl rand -hex 32 > "$pass"
    chmod 600 "$pass"
    keytool -genkeypair -storetype "$type" -keystore "$key" -storepass old-fixture-password -keypass old-fixture-password -alias tessera -keyalg RSA -keysize 2048 -validity 1 -dname 'CN=Disposable test' >/dev/null 2>&1
    keytool -exportcert -keystore "$key" -storepass old-fixture-password -alias tessera -file "$TMP/$type.before.der" >/dev/null 2>&1
    before=$(sha256sum < "$TMP/$type.before.der")
    keytool -storepasswd -keystore "$key" -storepass old-fixture-password -new:file "$pass" >/dev/null 2>&1
    if [ "$type" = JKS ]; then
      keytool -keypasswd -keystore "$key" -storepass:file "$pass" -keypass old-fixture-password -new:file "$pass" -alias tessera >/dev/null 2>&1
    fi
    keytool -exportcert -keystore "$key" -storepass:file "$pass" -alias tessera -file "$TMP/$type.after.der" >/dev/null 2>&1
    after=$(sha256sum < "$TMP/$type.after.der")
    [ "$before" = "$after" ]
    echo "$type password migration preserved the disposable certificate."
  done
else
  echo 'No keytool installed. Real disposable keystore migration tests skipped.'
fi
