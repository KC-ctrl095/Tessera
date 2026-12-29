#!/bin/sh
# Browser end-to-end suites: the app (served by Vite from src/) against the
# mock server (dev/mock-server.mjs), driven in headless Chromium over CDP.
#
#   sh tests/e2e/run.sh              every suite
#   sh tests/e2e/run.sh smoke paste  only these
#   BUILT=1 sh tests/e2e/run.sh …    on the page as the apps have it, minified
#
# Each suite gets a fresh mock. Ports: VITE_PORT (5191), MOCK_PORT (7891),
# CDP_PORT (9347). Screenshots, logs and the browser profile go to E2E_OUT
# (default: $TMPDIR/tessera-e2e). Needs Node 22+ and /usr/bin/chromium.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
UI="$(cd "$HERE/../.." && pwd)"
VITE_PORT="${VITE_PORT:-5191}"
MOCK_PORT="${MOCK_PORT:-7891}"
export CDP_PORT="${CDP_PORT:-9347}"
export E2E_OUT="${E2E_OUT:-${TMPDIR:-/tmp}/tessera-e2e}"
export APP="http://localhost:$VITE_PORT/" MOCK="http://127.0.0.1:$MOCK_PORT"
mkdir -p "$E2E_OUT/logs"
# Unique to this runner: never kill a browser from another test or a reused PID.
E2E_BROWSER_PID_FILE=$(mktemp "$E2E_OUT/browser-XXXXXXXX.json") || exit 1
export E2E_BROWSER_PID_FILE
# sync-delete also runs the fresh-device cases from sync-fresh.mjs.
SUITES="${*:-smoke approvals cards box rules asks logins yolo composer composer-polish queue queue-still commands-go-on work-in-chats security markdown-sanitize bot extras completion learned skills sync-delete own-row stale-rpc typing-sync stale-chat closed-chat sync-backlog sync-pictures pictures-apart pictures-late photo-frames long-chat-photos board-place drag wb-all rewind rewind-lazy edit-sent leave-forms sync-lock features mobile back press frame menu-frame preview tiles tiles-touch swipe pair tile-header notes notes-edit app-races note-drafts note-kept note-both private-tile signed-out only-here connect-part files-open webview webview-touch webview-video webview-files webview-attach webview-mosaic webview-settings webview-host panels ux-ia settings-security credentials secret-saving typed-passwords setup signin-claude signin-chatgpt first claude claude-tools presentation machines machines-platform devices paste stuck chat-ui chat-agents helpers claude-background stop-helpers helper-display helper-history ui-busy transcript-perf work-count bot-history handoff-history freedom bot-access notify-files camera harness stream stream-cost phone-lag phone-restore inline-visuals visual-letters visual-keys card-press card-long shown enlarged drawing-picture drawing-finger one-hand parts-late own-message own-place figure-frames answer-visuals answer-cold answer-diagram answer-calc answer-status agent-tiles settings-nav settings-scroll viewer video phone-fixes visual sidebar-open webview-grab toasts usage usage-history usage-fast subscriptions-models model-facts fits offline-models newfolder lazy-styles options-lazy recall-lazy voice-lazy voice-intent reload-safety small-mode passwords-machines follow follow-resize follow-layout follow-reading follow-work follow-split note-access note-links tables web-access webview-screen web-browser terminal terminal-away heads arranged first-second opens-still stays-whole stays-read own-in-view out-of-sight out-of-sight-drawn out-of-sight-pages keyboard-room start-mark sideways terminal-races terminal-input terminal-appearance simple homes settings-homes settings-look look bot-work help-legal layers usage-days private-device accounts updates windows-steps windows-allow remote-cf claude-native notification-inbox notification-policy webview-controls notes-list-lazy notes-startup desktop-ui polish polish-safety polish-targets voice voice-talk selection visual-narrow fold-close work-words voice-preparation context-window provider-presets daybreak launch-smoke fresh-install history-paging pages-and-marks assistant share-target session-list finding chat-now waits names list notification-presence clutter turn-fold turn-answer turn-end live-fold live-head empty-bubble topbar voice-stream voice-speech live-line turn-line small-lines step-why live-feedback goal motion composer-recovery voice-view voice-device voice-phone voice-visibility send-safety unsent offline helper-status job-checks reminders ux-safe ux-capfix ux-bot ux-job ux-device ux-alert ux-model ux-memory ux-media ux-know ux-start ux-chat cursor find reopen box-keys get-ready drop-files long-text at follow-state follow-blocks work-fixes work-stability work-rows work-open talk read-file board-frames model3d memory content}"

mock_pid=""
# The browser is shared across suites. A later native-scrollbar test cannot undo the launch flag.
case " $SUITES " in *" follow "*) export E2E_SCROLLBARS=1 ;; esac

stop_mock() { [ -n "$mock_pid" ] && kill "$mock_pid" 2>/dev/null; mock_pid=""; }
suite_pid=""
cleanup() {
  [ -n "$suite_pid" ] && kill "$suite_pid" 2>/dev/null
  stop_mock
  [ -n "${vite_pid:-}" ] && kill "$vite_pid" 2>/dev/null
  # Only the browser spawned by this runner's suites, if still the same PID.
  # JavaScript template literals, not shell interpolation.
  # shellcheck disable=SC2016
  node --input-type=module -e '
    import fs from "node:fs";
    try {
      const { pid, start } = JSON.parse(fs.readFileSync(process.env.E2E_BROWSER_PID_FILE, "utf8"));
      if (!Number.isInteger(pid) || pid <= 1 || !start) process.exit(0);
      const stat = () => fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ");
      if (stat()[19] !== start) process.exit(0);
      process.kill(pid, "SIGTERM");
      // Do not go on to the next runner while Chrome still owns its port.
      for (let i = 0; i < 40; i++) {
        const now = stat();
        if (now[19] !== start || now[0] === "Z") break;
        await new Promise(r => setTimeout(r, 50));
      }
    } catch {}
  '
  rm -f "$E2E_BROWSER_PID_FILE"
}
trap cleanup EXIT
# Stopped (Ctrl+C, kill): stop the suite running now too, and don't go on to the next one.
trap 'exit 130' INT TERM
# wait_port URL [tries]: every 0.25 s (default 20 s; Vite's first start after npm ci prepares its
# dependencies, which takes longer on a busy machine).
wait_port() { i=0; while [ $i -lt "${2:-80}" ]; do curl -s -o /dev/null "$1" && return 0; sleep 0.25; i=$((i + 1)); done; return 1; }

if [ -n "${BUILT:-}" ]; then
  # The page as the apps have it, not as Vite serves it from src/ (built.config.mjs). BUILT=1 builds it, BUILT=FOLDER is one built before.
  [ -f "$BUILT/index.html" ] || {
    BUILT="$E2E_OUT/built"
    (cd "$UI" && exec node node_modules/vite/bin/vite.js build --config tests/e2e/built.config.mjs --outDir "$BUILT" --emptyOutDir) > "$E2E_OUT/logs/build.log" 2>&1 \
      || { echo "the page can't be built (see $E2E_OUT/logs/build.log)"; exit 1; }
  }
  export BUILT
  set -- preview --config tests/e2e/built.config.mjs --outDir "$BUILT"
else
  set --
fi
# Polling: file-change notifications don't arrive on network mounts, and a
# stale module would make a suite test old code.
(cd "$UI" && CHOKIDAR_USEPOLLING=1 TESSERA_BACKEND="$MOCK" exec node node_modules/vite/bin/vite.js "$@" --port "$VITE_PORT" --strictPort) > "$E2E_OUT/logs/vite.log" 2>&1 &
vite_pid=$!
wait_port "$APP" 360 || { echo "vite didn't start (see $E2E_OUT/logs/vite.log)"; exit 1; }

failed=0
for t in $SUITES; do
  if [ -n "${E2E_BEFORE_SUITE:-}" ]; then
    bash "$E2E_BEFORE_SUITE" || { failed=1; break; }
  fi
  stop_mock
  (cd "$UI" && PORT="$MOCK_PORT" QUIET=1 exec node dev/mock-server.mjs) > "$E2E_OUT/logs/mock-$t.log" 2>&1 &
  mock_pid=$!
  wait_port "$MOCK/api/health" || { echo "mock didn't start for $t"; failed=1; continue; }
  log="$E2E_OUT/logs/$t.log"
  # In the background and waited for, so a stop signal is handled at once.
  # The 4x CPU baseline deliberately visits a whole multi-thousand-entry chat.
  timeout_s=900
  [ "$t" = transcript-perf ] && timeout_s=1800
  (cd "$HERE" && exec timeout "$timeout_s" node "$t.mjs") > "$log" 2>&1 &
  suite_pid=$!
  status=0
  wait "$suite_pid" || status=$?
  suite_pid=""
  ok=$(grep -cE '^  ok' "$log")
  verdict=$(grep -E 'ALL OK|FAILURE|SCRIPT ERROR' "$log" | head -1 | cut -c1-140)
  case "$verdict" in "ALL OK"*) [ "$status" -eq 0 ] || failed=1 ;; *) failed=1 ;; esac
  printf "%-18s %3s ok  exit=%s  %s\n" "$t" "$ok" "$status" "${verdict:-(no verdict: see $log)}"
done
exit $failed
