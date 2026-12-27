#!/bin/bash
# Run from a private scratch directory on the faster device. Never use a desktop profile.
set -euo pipefail
umask 077
ulimit -c 0
host=${1:?Pass the rig host LAN IPv4 address}; token=$(realpath "${2:?Pass the shared token file}")
here=$(cd "$(dirname "$0")" && pwd)
[[ $host =~ ^[0-9.]+$ && -f $token && -z $(ss -H -ltn 'sport = :9447') ]]
pin=${3:?Pass the test TLS certificate SPKI hash}; [[ $pin =~ ^[A-Za-z0-9+/]{43}=$ ]]
unset DISPLAY WAYLAND_DISPLAY
mkdir -p tmp
root=$(mktemp -d "$PWD/tmp/device.XXXXXX"); pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  wait || true; rm -rf -- "$root"
}
trap cleanup EXIT; trap 'exit 130' TERM INT HUP
export LANG=C.UTF-8 HOME="$root/home" TMPDIR="$PWD/tmp" XDG_RUNTIME_DIR="$root/run" XDG_CACHE_HOME="$root/cache" XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$root/no-bus" DBUS_SYSTEM_BUS_ADDRESS="unix:path=$root/no-bus"
mkdir -p "$HOME" "$TMPDIR" "$XDG_RUNTIME_DIR" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME"
/usr/bin/chromium --headless=new --enable-logging=stderr --no-first-run --no-default-browser-check --disable-extensions --disable-background-networking \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9447 --user-data-dir="$root/profile" \
  --blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2 \
  --ignore-certificate-errors-spki-list="$pin" about:blank >"$root/chrome.log" 2>&1 &
pids+=("$!")
for ((i=0; i<100; i++)); do
  grep -q 'DevTools listening on ws://127.0.0.1:9447/' "$root/chrome.log" && break
  kill -0 "${pids[0]}" 2>/dev/null || break; sleep .1
done
if ! grep -q 'DevTools listening on ws://127.0.0.1:9447/' "$root/chrome.log"; then tail -10 "$root/chrome.log" >&2; exit 1; fi
node "$here/relay.mjs" "$host" "$token" & pids+=("$!")
wait -n
