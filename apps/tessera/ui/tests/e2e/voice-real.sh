#!/bin/bash
# Linux release check. Use --build-ui with installed dependencies, or pass a built VOICE_UI_DIST.
# ordinary checks a fresh spoken question without a reply. For overlap trials
# the audio thread waits for actual playback to release the second sound.
# Loudspeaker proof: VOICE_SCENARIOS=long,echo,echo-cough then echo-noise,echo-interrupt
# (two runs, each a few minutes). Read the PASS/FAIL lines and $E2E_OUT/verdicts.json.
# echo, echo-cough, echo-noise: one message, the reply never held or paused. echo-interrupt:
# down 12 dB by 400 ms, silent by 1000 ms, the person's words sent alone.
# room-{mic,speaker,reference}.wav share a single AudioContext clock from frame zero.
# Set VOICE_FINAL to the unpacked, pinned sherpa library and Parakeet model for a
# server with the English final hearing installed. Omit to test Whisper alone.
# Each timing.json has every look the app took (microphone and reply, about 25 a second) and
# each streamed sentence's own record of its sound and waits (`players`). played.wav and
# heard.wav are recorded on the audio thread (complete however busy the page is);
# played-script.wav and heard-script.wav by the older main-thread taps, which lose whole
# blocks while the page is busy: never judge a clipped word or a hole by those.
set -euo pipefail
umask 077
ui=$(cd "$(dirname "$0")/../.." && pwd)
build=0
if [[ ${1:-} == --build-ui ]]; then
  build=1
  [[ -z ${VOICE_UI_DIST:-} ]] || { echo '--build-ui uses the local dist' >&2; exit 1; }
fi
export VOICE_UI_DIST=$(realpath -m "${VOICE_UI_DIST:-$ui/dist}")
export TESSERA_BIN=$(realpath "${TESSERA_BIN:?Set TESSERA_BIN to a binary built from this tree}")
export CHROMIUM=$(realpath "${CHROMIUM:?Set CHROMIUM to the Chrome for Testing executable}")
export VOICE_ENGINES=$(realpath "${VOICE_ENGINES:?Set VOICE_ENGINES to the verified Whisper and Piper assets}")
export VOICE_VOSK=$(realpath "${VOICE_VOSK:?Set VOICE_VOSK to the verified Vosk runtime and model assets}")
export VOICE_FINAL=${VOICE_FINAL:+$(realpath "$VOICE_FINAL")}
export E2E_OUT=$(realpath -m "${E2E_OUT:?Set E2E_OUT to a new evidence directory}")
# Optional: the natural voice from local files (there is no network in here).
# A folder with the program `pocket-tts` (an own build is named in the
# server's settings with its SHA-256), `model.safetensors`, `tokenizer.json`
# and `voices/alba.safetensors`. VOICE_NATURAL_FORCE=1 lets it speak where
# the speed check would leave the sentence to Piper, to record what it does.
export VOICE_NATURAL=${VOICE_NATURAL:+$(realpath "$VOICE_NATURAL")} VOICE_NATURAL_FORCE=${VOICE_NATURAL_FORCE:-}
export VOICE_SCENARIOS=${VOICE_SCENARIOS:-clear,hesitation,list,overlap,cough,long,approval,disconnect,tile}
export VOICE_REPEATS=${VOICE_REPEATS:-3}
# Loudspeaker cases (echo, echo-cough, echo-noise, echo-interrupt): how loud the
# reply comes back into the microphone; the spoken stimulus peaks at 0.61.
export VOICE_ECHO_GAIN=${VOICE_ECHO_GAIN:-0.6}
export VOICE_SERVER_PORT=${VOICE_SERVER_PORT:-18441} VOICE_MODEL_PORT=18449 CDP_PORT=9611
[[ $VOICE_SERVER_PORT =~ ^1844[1-8]$ ]]
test -x "$TESSERA_BIN" && test -x "$CHROMIUM"
if [[ $build == 0 ]]; then test -f "$VOICE_UI_DIST/index.html"; fi
for port in "$VOICE_SERVER_PORT" "$VOICE_MODEL_PORT" "$CDP_PORT"; do
  if [[ -n $(ss -H -ltn "sport = :$port") ]]; then echo "Port $port is occupied" >&2; exit 1; fi
done
mkdir "$E2E_OUT"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
trap 'exit 130' INT TERM
mkdir -p "$root"/{home,tmp,xdg,data,config,cache}
printf 'pcm.!default { type null }\nctl.!default { type hw card -1 }\n' > "$root/alsa.conf"
# No network interface except loopback, no host sound device or audio session,
# and no inherited credentials. The inner UID mapping lets Chrome keep its sandbox.
status=0
python3 -c 'import PIL'
env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" XDG_RUNTIME_DIR="$root/xdg" \
  XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache" \
  ALSA_CONFIG_PATH="$root/alsa.conf" PULSE_SERVER="unix:$root/no-pulse" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=$root/no-dbus" DBUS_SYSTEM_BUS_ADDRESS="unix:path=$root/no-dbus" \
  ROOT="$root" TESSERA_BIN="$TESSERA_BIN" CHROMIUM="$CHROMIUM" E2E_OUT="$E2E_OUT" \
  VOICE_UI_DIST="$VOICE_UI_DIST" VOICE_FINAL="$VOICE_FINAL" VOICE_ENGINES="$VOICE_ENGINES" VOICE_VOSK="$VOICE_VOSK" \
  VOICE_SCENARIOS="$VOICE_SCENARIOS" VOICE_REPEATS="$VOICE_REPEATS" VOICE_ECHO_GAIN="$VOICE_ECHO_GAIN" VOICE_SERVER_PORT="$VOICE_SERVER_PORT" \
  VOICE_MODEL_PORT="$VOICE_MODEL_PORT" CDP_PORT="$CDP_PORT" \
  VOICE_NATURAL="$VOICE_NATURAL" VOICE_NATURAL_FORCE="$VOICE_NATURAL_FORCE" \
  flock -o "${HEAVY_LOCK:-/tmp/tessera-heavy.lock}" nice -n 19 ionice -c3 bash -ec '
    free -m; df -h /
    test "$(free -m | awk "/^Mem:/ {print \$7}")" -ge 4096
    # It writes many recordings and frames: only where 20 GB are free.
    test "$(df -Pm / | awk "NR==2 {print \$4}")" -ge 20480
    if [[ "$2" == 1 ]]; then (cd "$3" && npm run build) > "$E2E_OUT/ui-build.log" 2>&1; fi
    test -f "$VOICE_UI_DIST/index.html"
    exec unshare -Urnm bash -ec '\''
      ip link set lo up
      test "$(ip -o link show | wc -l)" -eq 1
      mount --make-rprivate /
      if test -d /dev/snd; then mount -t tmpfs -o mode=000 tmpfs /dev/snd; fi
      exec unshare --map-user=12345 --map-group=12345 node "$1"
    '\'' bash "$1"
  ' bash "$ui/tests/e2e/voice-real.mjs" "$build" "$ui" || status=$?
# Build review images after releasing the measurement lock. This uses the
# caller's Pillow installation without exposing it to a server or browser.
for run in "$E2E_OUT"/*/frames; do
  [[ -d $run ]] || continue
  nice -n 19 ionice -c3 python3 "$ui/tests/e2e/voice-real-fixtures.py" film "${run%/frames}"
done
exit "$status"
