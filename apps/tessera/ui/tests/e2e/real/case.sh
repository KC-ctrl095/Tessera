#!/bin/bash
set -euo pipefail
here=$1
: "${ROOT:?Use webview-real.sh}"
[[ $TESSERA_HOME == "$ROOT/state" && $HOME == "$ROOT/home" && ! -e $TESSERA_HOME/config.toml ]]
for port in "$REAL_PORT_BASE" "$((REAL_PORT_BASE+1))" "$((REAL_PORT_BASE+2))"; do [[ -z $(ss -H -ltn "sport = :$port") ]]; done
cat > "$TESSERA_HOME/config.toml" <<EOF
default_model = "fixture/m"
[server]
web_access = true
[browser]
speed = 12
path = "$CHROMIUM"
${WEBVIEW_BROWSER:-}
[agent]
review_interval = 0
[[provider]]
id = "fixture"
kind = "openai_chat"
base_url = "http://127.0.0.1:$((REAL_PORT_BASE+8))/v1"
discover = false
[[provider.models]]
id = "m"
EOF
if [[ -n ${DEVICE_PEER_IP:-} ]]; then
  [[ -z $(ss -H -ltn 'sport = :18513') && $DEVICE_LINK_IP =~ ^[0-9.]+$ ]]
  printf '{"remote":{"urls":["https://%s:18511"]}}\n' "$DEVICE_LINK_IP" > "$TESSERA_HOME/auth.json"
fi
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; wait || true; }
trap cleanup EXIT
trap 'exit 130' INT TERM
level=debug
[[ ${REAL_TRACE:-} != 1 ]] || level=trace
TESSERA_LOG=tessera_core::browser::tab=$level "$TESSERA_BIN" serve --no-scheduler --bind 127.0.0.1:"$REAL_PORT_BASE" --web "$WEBVIEW_UI_DIST" > "$ROOT/server.log" 2>&1 & pids+=("$!")
if [[ -z $CDP_ADDRESS ]]; then
  [[ -z $(ss -H -ltn "sport = :$CDP_PORT") ]]
  "$CHROMIUM" --headless=new --disable-gpu --disable-background-networking --disable-dev-shm-usage --no-first-run --no-default-browser-check --disable-extensions \
    --blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2 \
    --remote-debugging-address=127.0.0.1 --remote-debugging-port="$CDP_PORT" --user-data-dir="$ROOT/profile" about:blank > "$ROOT/device.log" 2>&1 & pids+=("$!")
fi
node "$here/real/run.mjs" & driver=$!; pids+=("$driver")
status=0
wait "$driver" || status=$?
if [[ ${REAL_TRACE:-} == 1 ]]; then cp "$ROOT/server.log" "$E2E_OUT/$SCENARIO-$TRIAL.server.log"; fi
exit "$status"
