#!/bin/sh
# Tessera on a real Mac, the way a person gets it and uses it: the install line, the first answer, `tessera serve`, the
# page in a browser, an update, the install line over a server that runs, and what agents run. It writes into this
# account (~/.local/bin and Tessera's own folders), so it only runs on GitHub's computers or, with --throw-away, in an
# account you throw away afterwards. The same steps run on Linux, where they were tried first.
#
#   sh scripts/test-mac.sh OUT FILE.tar.gz NEXT.tar.gz [--throw-away]
#
# FILE is this version as release.yml packs it, NEXT the same source built as the next version. Needs Node.js 22 or
# newer, Python 3, a built apps/tessera/ui/dist and Chrome (CHROMIUM=… names another browser). Nothing here talks to
# the internet: the AI and the releases are made up (apps/tessera/ui/tests/e2e/real/stand-in.mjs).
set -u
if [ $# -lt 3 ]; then sed -n '2,12p' "$0"; exit 2; fi
if [ "${GITHUB_ACTIONS:-}" != true ] && [ "${4:-}" != --throw-away ]; then
  echo "This installs Tessera into your own account. In one that you throw away afterwards, add --throw-away." >&2
  exit 1
fi
cd "$(dirname "$0")/.." || exit 1
SRC=$PWD
mkdir -p "$1" || exit 1
OUT=$(cd "$1" && pwd)
FILE=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
NEXT=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
REAL="$SRC/apps/tessera/ui/tests/e2e/real"
T="$HOME/.local/bin/tessera"
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n 1)
case "$(uname -m)" in x86_64 | amd64) ARCH=x86_64 ;; *) ARCH=aarch64 ;; esac
if [ "$(uname -s)" = Darwin ]; then
  PLATFORM=macos
  SETTINGS="$HOME/Library/Application Support/tessera"
  CHROMIUM=${CHROMIUM:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
else
  PLATFORM=linux
  SETTINGS="${XDG_CONFIG_HOME:-$HOME/.config}/tessera"
  CHROMIUM=${CHROMIUM:-/usr/bin/chromium}
fi
export CHROMIUM
fails=0
passes=0
servers=""

finish() {
  for p in $servers; do kill "$p" 2>/dev/null; done
}
trap finish EXIT
trap 'exit 130' INT TERM

# A failure also becomes a note of GitHub's run, with the end of FILE: those can be read without signing in.
note() { # MESSAGE [FILE]
  [ "${GITHUB_ACTIONS:-}" = true ] || return 0
  printf '::error title=%s::%s' "$PLATFORM $ARCH" "$(printf '%s' "$1" | sed 's/%/%25/g')"
  if [ -n "${2:-}" ]; then tail -n 14 "$2" | sed 's/%/%25/g' | tr -d '\r' | awk '{ printf "%%0A%s", $0 }'; fi
  printf '\n'
}
check() { # STATUS MESSAGE [FILE]
  if [ "$1" -eq 0 ]; then
    passes=$((passes + 1))
    printf '  ok   %s\n' "$2"
    return
  fi
  fails=$((fails + 1))
  printf '  FAIL %s\n' "$2"
  if [ -n "${3:-}" ]; then tail -n 30 "$3" | sed 's/^/    | /'; fi
  note "$2" "${3:-}"
}
has() { grep -q -- "$1" "$2"; echo $?; }
hasnt() { if grep -q -- "$1" "$2"; then echo 1; else echo 0; fi; }
same() { if [ "$1" = "$2" ]; then echo 0; else echo 1; fi; }
free_port() { python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
answers() { # ADDRESS SECONDS
  n=0
  while ! curl -fs -o /dev/null "$1"; do
    n=$((n + 1))
    [ $n -lt $(($2 * 4)) ] || return 1
    sleep 0.25
  done
}
health() { curl -fs "http://127.0.0.1:7878/api/health" 2>/dev/null; }
if health > /dev/null; then echo "Something answers on port 7878 already: not here." >&2; exit 1; fi

# ── What stands in for the world outside ──
FILES=$(free_port)
AI=$(free_port)
RELEASES=$(free_port)
mkdir -p "$OUT/files" "$OUT/releases"
NAME="tessera-$PLATFORM-$ARCH.tar.gz"
cp "$FILE" "$OUT/files/$NAME"
(cd "$OUT/files" && if command -v sha256sum > /dev/null 2>&1; then sha256sum "$NAME"; else shasum -a 256 "$NAME"; fi > SHA256SUMS)
python3 -m http.server "$FILES" --bind 127.0.0.1 --directory "$OUT/files" > "$OUT/files.log" 2>&1 &
servers="$servers $!"
node "$REAL/stand-in.mjs" serve "$OUT/releases" "$AI" "$RELEASES" > "$OUT/stand-in.log" 2>&1 &
servers="$servers $!"
answers "http://127.0.0.1:$FILES/SHA256SUMS" 20 && answers "http://127.0.0.1:$AI/v1/models" 20 || { echo "the stand-ins didn't start"; exit 1; }

echo "— the install line"
# (Read from a pipe, as with curl … | sh.)
install_line() { # shellcheck disable=SC2002
  cat scripts/install.sh | TESSERA_DOWNLOAD_URL="http://127.0.0.1:$FILES" NO_COLOR=1 sh > "$1" 2>&1
}
install_line "$OUT/install.txt"
check $? "it finishes" "$OUT/install.txt"
check "$(has 'checksum verified' "$OUT/install.txt")" "the download is compared with its checksum" "$OUT/install.txt"
check "$(hasnt 'Building Tessera' "$OUT/install.txt")" "nothing has to be built" "$OUT/install.txt"
"$T" --version > "$OUT/version.txt" 2>&1
check "$(same "$(cat "$OUT/version.txt")" "tessera $VERSION")" "it runs, and it is $VERSION" "$OUT/version.txt"
check "$(has 'tessera setup' "$OUT/install.txt")" "it says what comes next" "$OUT/install.txt"
"$T" doctor > "$OUT/doctor.txt" 2>&1
check "$(has "$SETTINGS" "$OUT/doctor.txt")" "the settings are where docs/CONFIGURATION.md says" "$OUT/doctor.txt"

echo "— the first answer, in the terminal"
mkdir -p "$SETTINGS" "$OUT/work"
cat > "$SETTINGS/config.toml" <<EOF
default_model = "ai/stand-in"
[agent]
review_interval = 0
[voice]
engine = "off"
prepare_in_background = false
[[provider]]
id = "ai"
kind = "openai_chat"
base_url = "http://127.0.0.1:$AI/v1"
discover = false
[[provider.models]]
id = "stand-in"
context_window = 200000
EOF
(cd "$OUT/work" && "$T" run "Hello, are you there?") > "$OUT/run.txt" 2>&1 < /dev/null
check "$(has "I'm here on your computer" "$OUT/run.txt")" "it answers" "$OUT/run.txt"
# (There is no sandbox on a Mac: nobody is here to say yes, so it doesn't run.)
(cd "$OUT/work" && "$T" run "Please run a command.") > "$OUT/run-command.txt" 2>&1 < /dev/null
if [ $PLATFORM = macos ]; then check "$(has "The command didn't run" "$OUT/run-command.txt")" "a command isn't run before somebody allows it" "$OUT/run-command.txt"; fi

echo "— tessera serve"
serve() { # LOG: in the background, as an open terminal window would have it
  TESSERA_UPDATE_SOURCE="http://127.0.0.1:$RELEASES" TESSERA_UPDATE_KEY="$(cat "$OUT/releases/public")" "$T" serve > "$1" 2>&1 < /dev/null &
  SERVER=$!
  servers="$servers $SERVER"
  answers http://127.0.0.1:7878/api/health 60
}
serve "$OUT/serve.txt"
check $? "it answers on port 7878" "$OUT/serve.txt"
(cd "$OUT/work" && "$T" run "Are you there, server?") > "$OUT/run-server.txt" 2>&1 < /dev/null
check "$(has "I'm here on your computer" "$OUT/run-server.txt")" "a chat through the server answers" "$OUT/run-server.txt"
"$T" sessions --plain > "$OUT/sessions.txt" 2>&1
check "$(has 'Hello, are you there' "$OUT/sessions.txt")" "the chat is in the list" "$OUT/sessions.txt"
curl -s "http://localhost:7878/web/" > "$OUT/web-off.html" 2>&1
check "$(hasnt '<script' "$OUT/web-off.html")" "no web app before somebody turns it on"
"$T" pair --browser > "$OUT/pair.txt" 2>&1 < /dev/null
check "$(has '[0-9]\{4\}-[0-9]\{4\}' "$OUT/pair.txt")" "tessera pair --browser shows a code" "$OUT/pair.txt"
check "$(has 'http://localhost:7878/web/' "$OUT/pair.txt")" "…and where to type it" "$OUT/pair.txt"
curl -fs "http://localhost:7878/web/" > "$OUT/web.html" 2>&1
check "$(has '<script' "$OUT/web.html")" "…and the web app is there now" "$OUT/web.html"
"$T" serve > "$OUT/second.txt" 2>&1 < /dev/null
check "$(if [ $? -ne 0 ] && health > /dev/null; then echo 0; else echo 1; fi)" "a second one is refused, and the first goes on" "$OUT/second.txt"

echo "— an update"
tar -xzf "$NEXT" -O tessera > "$OUT/next-program" 2>/dev/null && chmod +x "$OUT/next-program"
AFTER=$("$OUT/next-program" --version 2>/dev/null | sed 's/^tessera //')
check "$(if [ -n "$AFTER" ] && [ "$AFTER" != "$VERSION" ]; then echo 0; else echo 1; fi)" "there is a next version to update to ($AFTER)"
node "$REAL/stand-in.mjs" publish "$OUT/releases" "$AFTER" "$PLATFORM-$ARCH-cli=$NEXT" --signed-by-another > /dev/null
"$T" update --yes > "$OUT/update-other.txt" 2>&1 < /dev/null
check "$(same "$("$T" --version)" "tessera $VERSION")" "one that somebody else signed isn't installed" "$OUT/update-other.txt"
node "$REAL/stand-in.mjs" publish "$OUT/releases" "$AFTER" "$PLATFORM-$ARCH-cli=$NEXT" > /dev/null
"$T" update --yes > "$OUT/update.txt" 2>&1 < /dev/null
check $? "tessera update finishes" "$OUT/update.txt"
check "$(same "$("$T" --version)" "tessera $AFTER")" "the program is the new version" "$OUT/update.txt"
health > "$OUT/health.txt"
check "$(has "$AFTER" "$OUT/health.txt")" "the server runs it" "$OUT/serve.txt"
check "$(if kill -0 "$SERVER" 2>/dev/null; then echo 0; else echo 1; fi)" "in the same window: it is the same process" "$OUT/serve.txt"
"$T" sessions --plain > "$OUT/sessions-after.txt" 2>&1
check "$(has 'Hello, are you there' "$OUT/sessions-after.txt")" "the chats are there" "$OUT/sessions-after.txt"
check "$(same "$("$T.previous" --version 2>/dev/null)" "tessera $VERSION")" "the version before is kept, as docs/UPDATES.md says"

echo "— the install line again, while a server runs"
install_line "$OUT/install-again.txt"
check $? "it finishes" "$OUT/install-again.txt"
check "$(has "Tessera's server  restarted with the new version" "$OUT/install-again.txt")" "it restarts the server that was started by hand" "$OUT/install-again.txt"
check "$(if kill -0 "$SERVER" 2>/dev/null; then echo 1; else echo 0; fi)" "the one before has ended" "$OUT/serve.txt"
health > "$OUT/health.txt"
check "$(has "$VERSION" "$OUT/health.txt")" "and one of this version answers" "$OUT/install-again.txt"
NOW=$(sed -n 's/.*"pid"[: ]*\([0-9][0-9]*\).*/\1/p' "$SETTINGS/server.json" "$HOME/.local/share/tessera/server.json" 2>/dev/null | head -n 1)

echo "— Ctrl+C"
if [ -n "$NOW" ]; then kill -INT "$NOW"; fi
n=0
while health > /dev/null && [ $n -lt 80 ]; do n=$((n + 1)); sleep 0.25; done
check "$(if health > /dev/null; then echo 1; else echo 0; fi)" "it stops" "$OUT/install-again.txt"

# The tests beside this one say what they check; their red lines count here too.
beside() { # NAME LOG COMMAND…
  echo "— $1"
  log=$2
  shift 2
  "$@" > "$log" 2>&1
  status=$?
  sed 's/^/  /' "$log"
  passes=$((passes + $(grep -c '^ *ok ' "$log")))
  bad=$(grep -c '^ *FAIL' "$log")
  if [ "$bad" -gt 0 ]; then
    fails=$((fails + bad))
    grep '^ *FAIL' "$log" | cut -c1-900 | while IFS= read -r line; do note "$line"; done
  elif [ $status -ne 0 ]; then
    fails=$((fails + 1))
    note "it broke off" "$log"
  fi
}
mkdir -p "$OUT/agents" "$OUT/browser"
beside "what agents run" "$OUT/agents.txt" env TESSERA_BIN="$OUT/next-program" E2E_OUT="$OUT/agents" PORT="$(free_port)" AI_PORT="$AI" node "$REAL/windows-work.mjs"
beside "a page in the browser" "$OUT/browser.txt" env TESSERA_BIN="$OUT/next-program" E2E_OUT="$OUT/browser" PORT=19655 CDP_PORT="$(free_port)" node "$REAL/web-visual.mjs"

echo
if [ $fails -eq 0 ]; then echo "ALL OK ($passes checks)"; else echo "$fails FAILURE(S), $passes ok"; fi
if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::notice title=$PLATFORM $ARCH::$passes ok, $fails failed"; fi
[ $fails -eq 0 ]
