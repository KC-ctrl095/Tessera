#!/usr/bin/env bash
# Opt-in, synthetic-only real-server benchmark. Never point this at an existing home.
# PERF_LINK="80 10 5": the browser reaches the server through a network of that kind (scripts/link.sh: round trip in
# ms, Mbit down, Mbit up). PERF_PAGE=device: the app's own files are on the device, as in the apps. PERF_SEEDED=DIR: a
# home seeded before (a run without a link leaves one in PERF_WORK/home), copied instead of made anew.
# PERF_AT_WORK=1: a made-up AI on this computer goes on writing in the chat on the screen while the page starts.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
[ -z "${PERF_LINK:-}" ] || [ -n "${THERE:-}" ] || exec bash "$ROOT/scripts/link.sh" "$PERF_LINK" bash "$0" "$@"
: "${TESSERA_PERF_BIN:?Set an absolute path to the tessera binary being measured}"
: "${PERF_WORK:?Set a NEW output directory outside the checkout}"
[ ! -e "$PERF_WORK" ] || { echo 'PERF_WORK must not exist' >&2; exit 1; }
mkdir -m 700 -p "$PERF_WORK"/{home,user,config,data,cache,runtime}
PERF_HOME=$PERF_WORK/home
touch "$PERF_HOME/LAUNCH-PERF-THROWAWAY"
PORT=${PERF_PORT:-18101}
case "$PORT" in 1810[1-9]) ;; *) echo 'Use a throwaway port in 18101-18109' >&2; exit 1 ;; esac
cat >"$PERF_HOME/config.toml" <<EOF
default_model = "synthetic/synthetic"
[server]
name = "Synthetic launch"
bind = "127.0.0.1:$PORT"
web_access = true
[[provider]]
id = "synthetic"
name = "Synthetic"
kind = "openai_chat"
base_url = "http://127.0.0.1:18109/v1"
discover = false
[[provider.models]]
id = "synthetic"
context_window = 128000
EOF
server=''
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  [ -z "${door:-}" ] || kill "$door" 2>/dev/null || true
  [ -z "${writer:-}" ] || kill "$writer" 2>/dev/null || true
  if [ -f "$PERF_WORK/browser.json" ]; then
    node --input-type=module - "$PERF_WORK/browser.json" <<'JS'
import fs from 'node:fs';
try {
  const {pid,start}=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  if(Number.isInteger(pid)&&pid>1&&start&&fs.readFileSync(`/proc/${pid}/stat`,'utf8').split(') ').pop().split(' ')[19]===start) process.kill(pid,'SIGTERM');
} catch {}
JS
  fi
}
trap cleanup EXIT INT TERM
start() {
  ${THERE:-} env HOME="$PERF_WORK/user" TESSERA_HOME="$PERF_HOME" XDG_CONFIG_HOME="$PERF_WORK/config" \
    XDG_DATA_HOME="$PERF_WORK/data" XDG_CACHE_HOME="$PERF_WORK/cache" XDG_RUNTIME_DIR="$PERF_WORK/runtime" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$PERF_WORK/runtime/no-bus" \
    "$TESSERA_PERF_BIN" serve --no-scheduler "$@" >"$PERF_WORK/server.log" 2>&1 &
  server=$!
  for _ in {1..160}; do
    if ${THERE:-} curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then return; fi
    kill -0 "$server" || { cat "$PERF_WORK/server.log"; return 1; }; sleep .25
  done
  echo 'Throwaway server did not become healthy' >&2; return 1
}
if [ -n "${PERF_SEEDED:-}" ]; then
  [ -e "$PERF_SEEDED/LAUNCH-PERF-THROWAWAY" ] || { echo 'PERF_SEEDED is no seeded home' >&2; exit 1; }
  cp "$PERF_HOME/config.toml" "$PERF_WORK/config.toml"
  cp -a --reflink=auto "$PERF_SEEDED/." "$PERF_HOME/"
  mv "$PERF_WORK/config.toml" "$PERF_HOME/config.toml"
else
  start
  kill "$server"; wait "$server" || true; server=''
  full=(); [ "${LAUNCH_FULL:-1}" = 0 ] || full=(--full)
  python3 "$ROOT/scripts/seed-launch.py" "$PERF_HOME" "${full[@]}"
fi
(
  cd "$ROOT/apps/tessera/ui"
  [ -d "${PERF_DIST:-}" ] || PERF_DIST="$PERF_WORK/dist" node dev/build-launch-perf.mjs >"$PERF_WORK/build.log" 2>&1
)
if [ -n "${PERF_AT_WORK:-}" ]; then
  ${THERE:-} node "$ROOT/apps/tessera/ui/tests/e2e/real/writer.mjs" 18109 &
  writer=$!
  # A chat this long was summed up before, or all of it would go to the AI.
  python3 - "$PERF_HOME/tessera.db" <<'PY'
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
summary = dict(kind='compaction', summary='The files up to here are fine.', first_kept_seq=17983, tokens_before=100000, tokens_after=20000)
c.execute("update entries set kind='compaction', body=? where session_id='perf-chat-0000' and seq=17980", (json.dumps(summary),))
c.commit()
PY
fi
start --web "${PERF_DIST:-$PERF_WORK/dist}"
if [ -n "${PERF_LINK:-}" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=link \
    -keyout "$PERF_WORK/key.pem" -out "$PERF_WORK/cert.pem" 2>/dev/null
  $THERE node "$ROOT/apps/tessera/ui/tests/e2e/real/doors.mjs" "$PORT" "$PERF_WORK/cert.pem" "$PERF_WORK/key.pem" &
  door=$!
  until $THERE bash -c ": </dev/tcp/127.0.0.1/$((PORT + 1))" 2>/dev/null; do kill -0 "$door"; sleep .05; done
fi
APP="http://localhost:$PORT/web/" LAUNCH_HOME="$PERF_HOME" E2E_OUT="$PERF_WORK/metrics" \
  CDP_PORT="${CDP_PORT:-9441}" E2E_BROWSER_PID_FILE="$PERF_WORK/browser.json" \
  node "$ROOT/apps/tessera/ui/tests/e2e/launch-real.mjs" | tee "$PERF_WORK/results.log"
