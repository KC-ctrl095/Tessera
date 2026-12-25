# WebKitGTK performance fixture

The Python driver is an equivalent WebKitGTK driver for systems without WebKitWebDriver. It creates an ephemeral GTK 3 WebKit 4.1 view. It does not attach to an existing browser, desktop app, profile or clipboard. It requires a separately created private display socket inside the throwaway runtime directory.

Build each UI snapshot in a staging directory outside `.git`, using its own `npm ci` and `npm run build`. Serve the dist with Vite preview against `dev/mock-server.mjs`, setting `PORT` for the mock and `TESSERA_BACKEND` for Vite. Use ports 18301 through 18309 only. For comparisons, the same current mock serves every snapshot so the fixture is identical.

Example environment for a private, throwaway session

```sh
export PERF_ROOT="$HOME/tessera-webkit-perf"
export XDG_RUNTIME_DIR="$PERF_ROOT/runtime" XDG_CONFIG_HOME="$PERF_ROOT/config"
export XDG_CACHE_HOME="$PERF_ROOT/cache" XDG_DATA_HOME="$PERF_ROOT/data"
export TMPDIR="$PERF_ROOT/tmp" GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$TMPDIR"
chmod 700 "$XDG_RUNTIME_DIR"
unset DISPLAY WAYLAND_DISPLAY
```

Launch a private headless Weston GL compositor with a distinct socket, for example `weston --backend=headless --renderer=gl --shell=kiosk-shell.so --width=2560 --height=1440 --no-config --socket=perf-weston`. If GUI launches need to go through the user service manager, put the entire session in `systemd-run --user --wait --pipe`, including the isolated environment. Do not let a desktop-activated portal inherit the real display. Gamescope headless also works. Check the compositor log for the actual render device and hardware GL renderer. Do not silently use llvmpipe and call it a GPU result.

After the compositor and local mock/UI servers are up, run

```sh
export WAYLAND_DISPLAY=perf-weston GDK_BACKEND=wayland PERF_PRIVATE_DISPLAY=1 WIDTH=2560
# Baseline compatibility renderer
WEBKIT_DISABLE_DMABUF_RENDERER=1 python dev/webkit-perf/webkit.py \
  http://127.0.0.1:18302/ before-1 dev/webkit-perf/scenarios.js "$PERF_ROOT/results" none
# Accelerated direct buffers, identical CSS/JS
WEBKIT_DISABLE_DMABUF_RENDERER=0 python dev/webkit-perf/webkit.py \
  http://127.0.0.1:18302/ after-1 dev/webkit-perf/scenarios.js "$PERF_ROOT/results" none
```

Reset only the throwaway mock with `POST /__mock/reset` between runs. Interleave old/current/fixed runs at least three times. Start a fresh private compositor for each run if the GPU driver leaks imported buffers. Keep the exact viewport recorded by each run. Failed runs, including missing frames or a divider that did not resize, must be rejected rather than averaged in. Kill only child PIDs the session started.

Each run measures idle, 30k-character streaming, scrolling 750 transcript turns with tools, composer input, model picker/menu opening, three-pane resizing and an extra live-glass stress case with three large 24px backdrop-blurred panels. It records rAF p50/p95/max, frames above 33/50ms, raw deltas, timer stalls and synchronous action costs. Input/menu/separator events are synthetic but go through the actual UI handlers. Resize reads a rectangle as an explicit workload assertion, so it includes layout and is a deliberately demanding continuous-reflow case.

WebKitGTK may not implement the Long Tasks API. `longTaskSupported: false` and `longTasks: null` mean unavailable, not zero tasks. Timer stalls are a separate coarse signal, not a substitute claiming to be long-task attribution. rAF deltas measure main-thread frame scheduling, not guaranteed physical monitor presentation.

CSS ablations accepted as the final argument are `shadows`, `gradients`, `transitions`, and `effects`. These are diagnostic only. Do not ship them as a visual downgrade. To measure native alpha support, set `PERF_TRANSPARENT=1` and use the `transparent` fixture, which makes only the fixture's root/background layers clear. It does not claim to measure compositor-level blur behind another application. `PERF_ACCEL_POLICY=always|ondemand|never` compares settings, with the policy printed to the log. On current WebKitGTK `ondemand` is deprecated and behaves as `always`.

A label containing `shots` saves start/chat snapshots in dark and light mode, outside the timed cases. Compare these separately from performance data.
