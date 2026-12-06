# WebKitGTK renderer measurements

Measured three interleaved runs per version and size on a private GPU-rendered Weston headless display. No owner display, desktop app, real profile, clipboard or server was used. UI sources were `1c2b4b6c` and `739bb010`. All versions used the same current throwaway mock fixture. The fixed run changes renderer selection, not CSS.

The installed stack was WebKitGTK 2.54.2, NVIDIA 615.71.09 and RTX 5090. The described 2.52 version was no longer installed. The connected 5120x1440 display and Hyprland render node were NVIDIA, not AMD. Tests also ran at 2560x1440. Each run recorded the actual viewport and validated real three-pane resizing.

## Primary cause

The native workaround disabled DMA-BUF whenever an NVIDIA module existed. Current WebKitGTK then takes its software compatibility paint path. The new look's blurred shadows amplify that cost dramatically. Changing only the renderer preserves the entire design and restores GPU painting/compositing.

At 5120x1440 the median run p50/p95 and worst observed frame, in milliseconds, were

| Scenario | Old UI, compatibility p50/p95/max | New UI, compatibility p50/p95/max | New UI, DMA-BUF p50/p95/max |
|---|---|---|---|
| Start idle | 16/17/18 | 16/17/18 | 16/17/17 |
| Streaming reply | 27/38/77 | 273/303/328 | 17/23/55 |
| Transcript scrolling | 22/48/95 | 103/155/180 | 16/18/24 |
| Composer typing | 26/41/51 | 249/291/329 | 20/33/47 |
| Model picker and menu | 18/35/61 | 16/280/341 | 16/21/39 |
| Three live-blurred panels | 30/100/156 | 299/1163/1342 | 16/20/27 |
| Three-pane continuous resizing | 75/182/440 | 432/487/548 | 65/113/150 |

Frames above 33ms across all three 5120px runs, before then after, were stream 73/74 then 11/1106, scroll 151/154 then 0/926, typing 54/64 then 47/671, menus 41/378 then 3/901, glass 41/43 then 0/905, resize 39/39 then 217/234. Frame counts differ because the workloads run for a fixed duration, not a fixed number of frames.

At 2560x1440, median p95 values were

| Scenario | Old UI, compatibility | New UI, compatibility | New UI, DMA-BUF |
|---|---|---|---|
| Stream | 22 | 128 | 19 |
| Scroll | 18 | 76 | 17 |
| Type | 21 | 153 | 20 |
| Menus | 23 | 135 | 19 |
| Live glass | 70 | 445 | 18 |
| Resize | 130 | 765 | 68 |

## Attribution and remaining work

Diagnostic CSS ablations on the compatibility path at 2560px gave stream/type/glass p95 values of 18/18/44ms with shadows off, 122/117/448ms with gradients off, 118/118/463ms with transitions narrowed, and 24/126/461ms with animations/filters off. These ablations were not shipped. Every colour, font, corner, layout and effect stays unchanged.

Forced software acceleration policy is slow. Explicit ALWAYS did not improve on the default, which current WebKitGTK documents as equivalent. Accelerated shared buffers were also fast on the private compositor, so the fallback tries them before disabling accelerated paint entirely.

After DMA-BUF, continuous three-pane resizing remains expensive even in the old look. Synchronous separator actions with forced geometry validation cost tens of milliseconds. The pipeline fix makes the main chat interactions usable but does not claim resizing is a stable 60fps. No speculative transcript rewrite was included.

The start screen had no active `document.getAnimations()` entries when the timed idle section began and stayed at p95 17ms. That does not rule out other imperative canvas work. The Long Tasks API is not implemented by this WebKitGTK build, so long-task results are null, not zero. Timer stalls separately tracked large compatibility-paint stalls. rAF deltas describe UI-thread frame scheduling, not physical display presentation.

## Native alpha and glass

With an RGBA visual, transparent native background and transparent fixture root at 5120px, three runs gave median p95 stream 19, scroll 17, type 19, menus 18, glass 18 and resize 68ms. The change of background is an opt-in fixture, not the default look. A real Tauri window with the new IPC commands also rendered a computed 24px backdrop-blurred panel at p50 17, p95 17, max 26ms with zero frames above 33ms. Its snapshot had actual alpha-zero pixels. Saved opt-in survived reopening and switching off restored the saved false choice.

This proves alpha and in-app CSS backdrop filtering. Behind-window compositor blur and Windows DWM effects were not runtime-tested. The private compositor does not provide Hyprland's behind-window blur. No compositor settings were changed.

## Appearance and verification

Before/after start and chat snapshots were saved in desktop dark and light themes. Start snapshots have zero pixels differing by more than 5 RGB levels. Chat differences were 673 dark and 445 light pixels out of 3,686,400, consistent with incidental timestamp/text rasterization, not a redesign.

Linux release build, all 130 native library tests and Linux clippy with warnings denied passed. Windows cross-clippy with warnings denied passed for core, server CLI, service and desktop app. The native app painted its real embedded welcome page, passed the renderer smoke check, and an intentional crash of only its own private WebKit child relaunched once with the compatibility renderer and persisted that fallback.

The full UI check on the build server passed typecheck, build budgets and 102 unit tests before adding the optional native wrappers. The final staged source then passed typecheck, unchanged 603.4/662.5 KiB startup budgets and all 105 unit tests, including three bridge contract tests. Required e2e results were visual 262, polish 234, polish-targets 280, tile-header 51, mobile 37, chat-ui 276, composer-polish 226 and lazy-styles 43 passing assertions. Tiles had 60 passing and one existing expected-menu mismatch because Find in chat was absent from the expected list. Stream had 53 passing and two 4x-throttled long-task count failures on the shared build server. No UI rendering code was changed. The required e2e run preceded the native-only wrapper additions, which have their own final unit coverage. It was not presented as an all-green e2e result.

The repeatable driver and scenarios are beside this report. Full raw runs and screenshots are in the task's `final-webkit-evidence.tar.gz` artifact, with aggregated measurements in `summary.json`.
