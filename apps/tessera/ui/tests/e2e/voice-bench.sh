#!/bin/bash
# Run the real UI, Tessera transport, private engines and a scripted model.
# Supply the Tessera executable and directory of SHA-256 checked catalog downloads.
set -euo pipefail
if [[ ${1:-} != --locked ]]; then
  # One heavy run at a time on a shared machine: HEAVY_LOCK names the lock other jobs take too.
  exec flock -o "${HEAVY_LOCK:-/tmp/tessera-heavy.lock}" nice -n 19 ionice -c3 bash "$0" --locked
fi
umask 077
: "${TESSERA_BIN:?}" "${VOICE_ENGINES:?}" "${E2E_OUT:?}" "${CHROMIUM:?}"
ui=$(cd "$(dirname "$0")/../.." && pwd)
export VITE_PORT=${VITE_PORT:-5404} CDP_PORT=${CDP_PORT:-9604}
export APP="http://localhost:$VITE_PORT/" VOICE_SERVER_PORT=${VOICE_SERVER_PORT:-18431} VOICE_MODEL_PORT=${VOICE_MODEL_PORT:-18432}
mkdir -p "$E2E_OUT"
root=$(mktemp -d "$E2E_OUT/run.XXXXXX")
export TESSERA_HOME="$root/home" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache"
export VOICE_PAIR_FILE="$root/pair" E2E_BROWSER_PID_FILE="$root/chrome.pid"
export VOICE_WAV=${VOICE_WAV:-"$root/input.wav"}
cleanup() {
  for pid in ${vite:-} ${server:-} ${model:-}; do kill "$pid" 2>/dev/null || true; done
  node --input-type=module <<'EOF'
import fs from 'node:fs';
try {
  const {pid,start} = JSON.parse(fs.readFileSync(process.env.E2E_BROWSER_PID_FILE));
  if (fs.readFileSync(`/proc/${pid}/stat`,'utf8').split(') ').pop().split(' ')[19] === start) process.kill(pid);
} catch {}
EOF
  rm -f "$VOICE_PAIR_FILE"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$TESSERA_HOME/voice"/{models,voices,whisper-b5454,piper-2023.11.14-2}
ln -s "$VOICE_ENGINES"/whisper/*/* "$TESSERA_HOME/voice/whisper-b5454/"
ln -s "$VOICE_ENGINES"/piper/*/* "$TESSERA_HOME/voice/piper-2023.11.14-2/"
ln -s "$VOICE_ENGINES"/ggml-*.bin "$TESSERA_HOME/voice/models/"
ln -s "$VOICE_ENGINES"/*.onnx* "$TESSERA_HOME/voice/voices/"
cat > "$TESSERA_HOME/config.toml" <<EOF
default_model = "fixture/m"
[voice]
engine = "server"
server_model = "tiny"
language = "en"
[agent]
review_interval = 0
[tuning."*"]
small = "off"
check = false
[[provider]]
id = "fixture"
kind = "openai_chat"
base_url = "http://127.0.0.1:$VOICE_MODEL_PORT/v1"
discover = false
[[provider.models]]
id = "m"
context_window = 32768
EOF
if [ ! -f "$VOICE_WAV" ]; then
  ffmpeg -nostdin -loglevel error -f lavfi -i "flite=voice=slt:text=Tell me something interesting about the moon." -af 'volume=2,silenceremove=stop_periods=-1:stop_duration=0.35:stop_threshold=-42dB' -ar 16000 -ac 1 "$VOICE_WAV"
fi
node --input-type=module > "$root/model.log" 2>&1 <<'EOF' &
import http from 'node:http';
http.createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  for await (const _ of req) {} // Never store or print the prompt.
  res.writeHead(200, {'content-type':'text/event-stream'});
  function text(content, finish_reason = null) { res.write(`data: ${JSON.stringify({ choices: [{index:0,delta:{content},finish_reason}] })}\n\n`); }
  const first = setTimeout(() => text('The moon keeps the same face toward us. '), 100);
  const second = setTimeout(() => text('Its far side also gets plenty of sunlight. '), 400);
  const last = setTimeout(() => { text('That is all for now.', 'stop'); res.end('data: [DONE]\n\n'); }, 4500);
  res.on('close', () => { clearTimeout(first); clearTimeout(second); clearTimeout(last); });
}).listen(Number(process.env.VOICE_MODEL_PORT), '127.0.0.1');
EOF
model=$!
nice -n 19 ionice -c3 "$TESSERA_BIN" serve --no-scheduler --bind "127.0.0.1:$VOICE_SERVER_PORT" > "$root/server.log" 2>&1 &
server=$!
(cd "$ui" && TESSERA_BACKEND="http://127.0.0.1:$VOICE_SERVER_PORT" exec nice -n 19 ionice -c3 node node_modules/vite/bin/vite.js --port "$VITE_PORT" --strictPort) > "$root/vite.log" 2>&1 &
vite=$!
for i in {1..100}; do
  if curl -fsS "http://127.0.0.1:$VOICE_SERVER_PORT/api/health" >/dev/null 2>&1 && curl -fsS "$APP" >/dev/null 2>&1; then break; fi
  sleep .25
done
# Create the one-use code after waiting for the lock so it cannot expire in the queue.
python3 - "$TESSERA_HOME/tessera.db" "$VOICE_PAIR_FILE" <<'EOF'
import secrets, sqlite3, sys, time
code = f'{secrets.randbelow(10000):04d}-{secrets.randbelow(10000):04d}'
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('INSERT INTO pairing_codes(code, expires_at) VALUES (?, ?)', (code, int(time.time() * 1000) + 600000))
with open(sys.argv[2], 'w') as f:
    f.write(code)
EOF
node "$ui/tests/e2e/voice-bench.mjs"
