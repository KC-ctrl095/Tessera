#!/bin/bash
# Real release server and built UI. One private network, profile and database per trial.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
if [[ ${1:-} == --compare ]]; then exec node "$here/real/report.mjs" "$@"; fi
: "${TESSERA_BIN:?Set TESSERA_BIN to the release binary from this checkout}" "${CHROMIUM:?Set CHROMIUM to Chrome for Testing}" "${E2E_OUT:?Use a new results directory}"
out=$(realpath -m "$E2E_OUT")
bin=$(realpath "$TESSERA_BIN"); chrome=$(realpath "$CHROMIUM"); dist=$(realpath "${WEBVIEW_UI_DIST:-$here/../../dist}")
[[ -x $bin && -x $chrome && -f $dist/index.html ]]
bind=${DEVICE_LINK_IP:-127.0.0.1}; peer=${DEVICE_PEER_IP:-}; token=${DEVICE_RELAY_TOKEN_FILE:-}
if [[ $bind != 127.0.0.1 || -n $peer || -n $token ]]; then
  : "${DEVICE_LINK_IP:?}" "${DEVICE_PEER_IP:?}" "${DEVICE_RELAY_TOKEN_FILE:?}"
  [[ $bind != 127.0.0.1 && -z ${CDP_ADDRESS:-} ]] || { echo 'Relay mode sets its own CDP_ADDRESS' >&2; exit 1; }
  token=$(realpath "$token"); [[ -r $token ]]; CDP_ADDRESS=http://127.0.0.1:18541
fi
mkdir "$out"
root=$(mktemp -d "$out/.private.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
trap 'exit 130' INT TERM
IFS=, read -ra names <<< "${SCENARIOS:-lan-desktop,desktop-large,phone,fold,tablet,phone-slow,phone-home}"
[[ ${REPEATS:-1} =~ ^[1-9]$ ]]
for ((i=1; i<=${REPEATS:-1}; i++)); do
  for name in "${names[@]}"; do
    case $name in lan-desktop|desktop-large|phone|fold|tablet|phone-slow|phone-home|tablet-metered|phone-home-metered);; *) echo "Unknown scenario $name" >&2; exit 1;; esac
    dir="$root/$name-$i"; mkdir -p "$dir"/{home,state,tmp,data,cache,config,run}
    ns=(-n); [[ -z ${CDP_ADDRESS:-} ]] || ns=()
    echo "Starting $name $i"
    env -i PATH="$PATH" HOME="$dir/home" TESSERA_HOME="$dir/state" TMPDIR="$dir/tmp" XDG_RUNTIME_DIR="$dir/run" \
      XDG_DATA_HOME="$dir/data" XDG_CONFIG_HOME="$dir/config" XDG_CACHE_HOME="$dir/cache" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=$dir/no-bus" DBUS_SYSTEM_BUS_ADDRESS="unix:path=$dir/no-bus" \
      TESSERA_BIN="$bin" CHROMIUM="$chrome" WEBVIEW_UI_DIST="$dist" E2E_OUT="$out" \
      CDP_ADDRESS="${CDP_ADDRESS:-}" SCENARIO="$name" TRIAL="$i" ROOT="$dir" CDP_PORT="${REAL_CDP_PORT:-9447}" REAL_PORT_BASE="${REAL_PORT_BASE:-18510}" \
      DEVICE_LINK_IP="$bind" DEVICE_PEER_IP="$peer" DEVICE_RELAY_TOKEN_FILE="$token" \
      WEBVIEW_BROWSER="${WEBVIEW_BROWSER:-}" REAL_TRACE="${REAL_TRACE:-}" REAL_BAR_CHECK="${REAL_BAR_CHECK:-}" \
      flock -o "${HEAVY_LOCK:-/tmp/tessera-heavy.lock}" nice -n 19 ionice -c3 flock -o "${E2E_LOCK:-/tmp/tessera-e2e.lock}" \
      unshare -Urmpf --mount-proc --kill-child "${ns[@]}" bash -ec '
        test "$(free -m | awk "/^Mem:/ {print \$7}")" -ge 4096
        test "$(df -Pm / | awk "NR==2 {print \$4}")" -ge 40960
        if [[ -z $CDP_ADDRESS ]]; then ip link set lo up; fi
        # Chrome creates a Unix-domain socket below TMPDIR. A deep result path
        # can exceed sockaddr_un even though the profile path itself is valid.
        mount --make-rprivate /
        short=/tmp
        case "$ROOT:$1:$TESSERA_BIN:$WEBVIEW_UI_DIST:$CHROMIUM" in */tmp/*) short=/dev/shm;; esac
        mount --bind "$ROOT/tmp" "$short"
        export TMPDIR="$short"
        ulimit -c 0
        exec unshare --map-user=12345 --map-group=12345 bash "$1/real/case.sh" "$1"
      ' bash "$here"
  done
done
if [[ -z ${REAL_BAR_CHECK:-} ]]; then node "$here/real/report.mjs" "$out"; fi
