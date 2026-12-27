# Testing

This page is for people who change Tessera's code. The first part is what to run before you send a change.
Everything after it is reference: what the suites prove, and tests you only need for some changes.

## Before you send a change

```sh
cargo fmt --all
cargo clippy --workspace --exclude tessera-app --exclude tessera-background --all-targets -- -D warnings
cargo test --workspace --exclude tessera-app --exclude tessera-background --no-fail-fast

cd apps/tessera/ui
npm ci --ignore-scripts                                    # once
npm run -s typecheck && npm run build                      # the build also checks the first-load budget
node --test tests/*.test.mjs && node tests/voice-unit.mjs
sh tests/e2e/run.sh smoke chat-ui                          # the browser suites near your change
```

CI runs all of this except the browser suites on every pull request, and the installer's tests. It uses the newest
Rust, and checks that the oldest one the README names still builds it. What fails becomes a note on the run's page,
which anybody can read. `tessera-app` and `tessera-background` are the desktop app and need its system packages, so
they are left out here.

| You changed | Run as well |
|---|---|
| The interface | The browser suites that show your change, on a desktop, a phone and a foldable, in light and dark. A new check has to fail without your change. |
| The protocol (`crates/proto`) | `python3 scripts/export-bindings.py`, then commit the bindings and update [PROTOCOL.md](PROTOCOL.md) |
| What a server answers | The fake server too: `apps/tessera/ui/dev/mock-server.mjs` has to behave like the real one |
| The agent's prompt or a tool's description | `cargo test -p tessera-core --test code --test small_mode` (both have a size budget) |
| The sandbox | The [sandbox tests](#security-checks) with a named mode, so that a skipped test fails |
| `Cargo.lock` or `package-lock.json` | `node scripts/licenses.mjs`, then commit the two notice files |
| `scripts/install.sh` | `sh scripts/test-install.sh` ([the installer](#the-installer)) |
| `scripts/install.ps1` or the Windows setup | [Tessera on a real Windows](#tessera-on-a-real-windows) |
| What only a Mac does | [Tessera on a real Mac](#tessera-on-a-real-mac) |

Good to know:

- **Tests never use real data or accounts.** They use throwaway homes, made-up models and stand-ins for other
  programs. Tests that need a live model are ignored unless you ask for them ([live
  checks](#live-checks-with-a-local-model)).
- **Core tests that run commands** need a small helper program. In a fresh target folder, or when you run only some
  tests, build it first: `cargo build -p tessera-core --example sandbox_launcher`.
- **Some tests look at every process of the computer** and can fail beside others. How to run them alone:
  [CONTRIBUTING.md](../CONTRIBUTING.md#testing).
- **The browser suites** start the interface, a fresh fake server for each suite and a headless Chromium. They need
  Node 22 and a Chromium (`CHROMIUM=/path/to/chrome`). `VITE_PORT`, `MOCK_PORT`, `CDP_PORT` and `E2E_OUT` change the
  ports and where pictures and logs go. Without names, `run.sh` runs every suite. They run on the page Vite serves
  from `src/`. `BUILT=1` runs them on the page as the apps have it, minified: before a release, and whenever a script
  reads what the styles say.
- **`npm run mock`** starts the fake server alone. Without `PORT` it takes 7878, the port of a real Tessera server.
  Set `PORT` when one runs on your computer.

## On this page

- [Automated suites](#automated-suites): what each one proves
- [The first-load budget and recovery from failed loads](#the-first-load-budget-and-recovery-from-failed-loads)
- [Phone checks](#phone-checks)
- [The installer](#the-installer)
- [Tessera on a real Windows](#tessera-on-a-real-windows)
- [Tessera on a real Mac](#tessera-on-a-real-mac)
- [Security checks](#security-checks), with the sandbox tests
- [Session lock-order regressions](#session-lock-order-regressions) and [worker starvation and stall
  breadcrumbs](#worker-starvation-and-stall-breadcrumbs)
- [Live checks with a local model](#live-checks-with-a-local-model)
- [Real-server launch benchmark](#real-server-launch-benchmark-opt-in) and [real web view
  benchmark](#real-web-view-benchmark-linux-opt-in)
- [Measured footprint](#measured-footprint-release-build-x86_64-linux)

## Automated suites

| Suite | Where | What it proves |
|---|---|---|
| Unit | `crates/*/src/**` | edit engine (line anchors, stale tags, fuzzy replace, CRLF), grep/glob, command policy, cron parser, config, store/FTS/pairing, SSE and provider body shapes (Chat, Responses, Anthropic), context view/pruning/budget, memory limits, skills parsing, prompt assembly, TUI rendering/editor/markdown |
| Engine end-to-end | `crates/core/tests/e2e.rs` | the real engine against a scripted OpenAI-compatible mock model |
| Long-horizon harness | `crates/core/tests/harness_long.rs` | checkpoints written while the agent keeps working (and waited for only at the hard limit), Stop mid-compaction saves nothing, ledger updates keep the prompt prefix cache-stable, `task` confirms in one line with bounded lists, cut-off replies retried and kept visible, step-limit progress checks and the loop-aware pause, messages reaching running subagents |
| Verification and loops | `crates/core/tests/verify_loops.rs` | one `[Check]` note when code changed and nothing checked it (not after a check, not when told not to run anything, not for docs; strict/off), quick syntax checks, the check note in place of the completion check, a repeating reply cut and nudged once, an announced action with no call nudged once, near-duplicate failing commands warned and blocked, per-file edit counts, the closest block on "no match", "already applied", `apply_patch` from GPT models only; live: `live_verify.rs` |
| Bots end-to-end | `crates/core/tests/bots.rs` | validation/uniqueness, persona + tool presets + authorship in bot chats, private memory with a shared user profile, private bot-to-bot messages within permissions, channel @mention routing and hand-offs, duties running as the bot, recall privacy, YOLO alias |
| Server/client | `crates/server/tests/ws.rs` | real sockets: pairing, endpoint fall-through, proxy headers, typed errors, revocation, 401s, brute-force throttling |
| Phone route-follow | `crates/client/src/lib.rs`, `crates/server/tests/route.rs` | saved order and last-success preference; health, upgrade and encrypted login raced against a stalled LAN address; idempotent route refresh without reconnect; user-owned headers/addresses and legacy config preserved; Access headers excluded from HTTP and TLS LAN hosts |
| Phone UI | `apps/tessera/ui/tests/e2e/{mobile,phone-fixes,remote-cf,devices,setup,smoke,chat-ui,offline-models,stop-helpers,claude-tools,help-legal}.mjs` | foldable layouts, folded and open, in both themes; shell startup keeps the connection; repeated route notifications keep the workspace, composer and draft; Stop notices and helper cards; keyed Devices refresh keeps focus and scroll; the licenses fit and Back dismisses them |
| Talking to a working agent | `crates/core/tests/{queue,claude_code,bots,agent_tiles,helper_approvals}.rs`, `apps/tessera/ui/tests/e2e/talk.mjs`, `tests/e2e/real/talk.mjs` (opt-in: a built server, a scripted model that takes its time), `real/talk-live.mjs` (opt-in: the same with a real model on a llama.cpp router; `node --test tests/e2e/real/router.test.mjs`: it sends nothing while another model is loaded there) | by the clock, whatever the agent is at (a command, a thought, a job, helpers, an approval, a question), in chats of Tessera's own and on Claude Code: the message is read and answered within seconds, the answer stays right under it while the work goes on, once it has folded and after the chat is opened again; nothing moves as an answered approval goes; what ran goes on, and nothing the user didn't allow runs |
| Claude sign-in | `crates/server/tests/claude_setup.rs`, `crates/cli/tests/login_claude.rs`, `apps/tessera/ui/tests/e2e/signin-claude.mjs`, `tests/shown-pages.test.mjs`, `tests/e2e/real/signin-claude.mjs` (opt-in: a built server and the built app) | with stand-ins for Anthropic's installer and for Claude Code (`crates/server/tests/fixtures`), never a real account: installed and signed in from a phone in two presses; only the two programs ever run; who may start them; one at a time, taken over by a second device; reload, lost connection, restart and closing in the middle; nothing of it in events, log or files; a chat whose sign-in ended goes on once. `REAL_CLAUDE=…` runs the last one with Anthropic's own program in an empty home, up to the page it names and one wrong code |
| First-load budget | `apps/tessera/ui/build/{first-load-budget,chunks,start-page}.mjs`, `tests/{first-load-budget,chunks,start-page}.test.mjs`, `tests/first-load-budget-build.mjs` | Final emitted HTML seeds scripts, module/script preloads, inline JS and their static **and startup dynamic** dependencies anywhere in the closure (including JS assets/workers), counted once from disk. Unknown/external/missing code fails closed. `npm run build` gates three starts, in bytes **and in script files** (the limits: `tests/fixtures/first-load-budget.json`): the native one, a paired browser (`lib/e2e` and its pre-chat imports too) and that with what the app fetches by itself once it has settled (the test names the few parts that are left out, each with its reason). Onboarding (browser and native Setup) and **FileWindow shell only** totals are printed but ungated; negative fixtures and the real-build HTML/manifest proof cover the gates. |
| App polish | `apps/tessera/ui/tests/e2e/{polish,desktop-ui,polish-targets}.mjs`, `tests/{photo-bytes,snippet}.test.mjs` | desktop and foldable, folded and open, in both themes: text contrast and accent button ink; horizontal tables; edge tooltips; offline send/header; separate server-backed voice/search saves with delayed-response edits; pairing; literal highlighted search/note previews; schedule round-trip; freedom and queue controls; actual 40px+ hit-tested fine/coarse targets and coordinate click/tap effects; three named mosaic tabs and server-empty Bots → New bot → create; hashed camera chunks |

## The first-load budget and recovery from failed loads

The limits are fixed (`tests/fixtures/first-load-budget.json`, with what was measured), not recalculated at each
build, and stand at most 1% above the measured start, the page's inline script included. The page's style sheets have one of
their own (`styles`): nothing is drawn before they are here. An ordinary, already-paired
`/web/` launch awaits encryption before chat can show. Files count like bytes: the app is one file, its libraries a
second one that a browser keeps over an update, and what follows by itself travels together (`file` in
`build/startup-edges.mjs`, `build/chunks.mjs`). The connecting page's details stay apart, and are asked for only once
the server answers: many browsers never ask again for a file they couldn't get, and whatever needs it is gone too. The
gates exclude later user-triggered overlays, not the encryption
startup path. `LAUNCH_MODULES` selects the conditional roots and
`build/startup-edges.mjs` explicitly documents excluded conditional/post-chat edges by source and mode.
**Unclassified dynamic edges anywhere in a static or dynamic startup dependency are counted by default**, not
skipped. FileWindow is labelled **shell only** because the separate TextView is requested after the opener hands it
a file. If startup changes, review this contract and both-gate negative fixtures; never silently call a new pre-chat
branch optional. Deferred imports are audited by **importing module and specifier/count** in
`build/startup-calls.mjs`, not by destination alone or literal source prefixes. The proportional AST guard requires
each exempt import to be inside a function, and rejects a loader or lazy component's `.preload()` called from a
module's top-level statement (including `void` and IIFEs, with direct named/namespace imports checked across
modules, named function expressions bound to both their variable and internal name, and optional member/call forms
recognized). Emitted per-owner edge metadata (`startup-edges.json`, written only for these tests:
`TESSERA_STARTUP_PROOF=1`) must match the owning chunk; late unaudited or
duplicate imports count, including imports from shared static dependencies. Negative fixtures cover top-level
imports/loader calls/preloads and the same-target escape. This is not whole-program effect analysis. The
**real-network paired cold-start test** in `tests/e2e/built-ui.mjs` is the independent backstop and is required
before a release (docs/RELEASING.md).

`tests/built-output-run.mjs` serves actual emitted UI files and a throwaway real encrypted server, records the
paired cold-cache `/web/` network set until chat insertion, and compares it to the paired gate file set. Built
CSS/JS and URL-less helper failures prove local Retry repairs the helper itself using an **inlined bundler-emitted
URL**, validated for app origin/asset path (never parsed from error text), then awaits CSS and code together. Voice
uses the SAME `onDemand`/`parts.json` recovery mechanism: an emitted voice failure followed by a second Record is
tested, while `voice-lazy` and `voice-intent` prove cancellation/unmount/chat or server replacement abort the one
`RecordingIntent` token. Capture checks that token before permission and immediately after a grant; a stale grant
stops all tracks before recorder construction, and constructor/start failures also release every track. Tests
include chat replacement without Composer unmount, delayed import/grant, and discarding a live recording without
sending transcription. A second real build changes entry/card hashes. Stale evidence is typed (`updated`,
`unchanged`, `unknown`), latched, and probed with a 2.5-second timeout (`tests/on-demand.test.mjs`). A stale build
hides futile Retry. Reload writes and verifies both workspace/pane identity and composer text before navigating.
Private text, unsent attachments/pastes, pending preparation, or storage failure block Reload and omit the “drafts
kept” claim. All retained non-empty memory-only private drafts block Reload, mounted or not. The banner names each
chat and offers Open/Discard (a draft from another server must be opened after switching back to that server).
Default Copy/Save stays scoped to non-private blocking composers; private text is included **only after the user
selects that named draft**, with an explicit private-data warning. A private-hero-to-public-chat fixture proves
retained text stays protected and Open restores it. Save uses existing `saveText`/`saveBlob` native/browser
handling, with success/error feedback and cancel leaving state untouched. Pending attachment preparation is
registered synchronously; a delayed image-decode fixture blocks Reload and backup until it finishes. Backup never
automatically reloads or authorizes dropping memory-only state. `reload-safety` exercises native save
success/failure/cancel and privacy scope. Run after `node tests/first-load-budget-build.mjs <proof.json>` with
`BUDGET_PROOF=<proof.json>`, isolated ports and normal e2e environment. Finish releases every microphone track
synchronously immediately after calling `MediaRecorder.stop()`, with idempotent release independent of `done`. The
Composer retains the recorder handle until `onstop` or a 2.5-second timeout; identity changes/unmount cancel that
pending finish without sending transcription. Real-source units and `voice-intent` cover delayed and missing
`onstop` after Finish. Attachments, staged handoffs and pending preparation are memory-only and keyed by
**server/pane/chat identity**, including unmounted composers. One Discard removes that identity's text, attachments,
pending state and private marker; late preparation cannot resurrect it. Open never copies, moves or merges text: it
focuses the own identity or reopens its original pane key, only replacing a chat destination with no text,
attachments or pending preparation. An occupied destination yields a warning and no changes. Same-session drafts in
other panes are not reused. `reload-identity.test.mjs` exercises the actual memory/Open/Discard functions with Solid
browser-store semantics; `reload-safety` covers mounted/retained attachment Discard, an attachment-only destination
and same-session collisions, preserving both drafts.

`recall-lazy` intercepts the real recall import and proves wrapper-owned expansion survives arrival, plus same-page
failed-import Retry with intact draft/neighbors and Reload for stale chunks. `rewind-lazy` proves the loading/error
host is cancellable, Retry recovers without a page reload, a cancelled dialog never resurrects when the chunk
arrives, and no non-dry-run request occurs before explicit confirmation. Recovery buttons are at least **44 × 44
px**; `recall-lazy` asserts bounds and no horizontal overflow on a 344 px phone, an open foldable and a desktop in
both themes. Microphone capture is deferred until Record is pressed to offset the already-loaded recovery bootstrap
without loosening either cap.

## Phone checks

What a phone needs, without a phone:

```sh
cargo test -p tessera-client
cargo test -p tessera-server --test route
sh apps/tessera/ui/tests/e2e/run.sh mobile phone-fixes remote-cf devices setup
sh apps/tessera/ui/tests/e2e/run.sh smoke chat-ui offline-models stop-helpers claude-tools help-legal
```

The phone in these suites is Chromium with Android's user agent, not the app. So also check on a real phone,
foldables too: a cold start on mobile data, the change between Wi-Fi and mobile data, coming back to the app, and
folding. **Never run these checks against a Tessera you use.** In the mobile test, a double-tap sends its touch
events without the CDP `tap()` helper's menu-settling waits: two of those waits can exceed the app's 320 ms gesture
window on a software-rendering host.

## The installer

```bash
sh scripts/test-install.sh          # every case (builds Tessera twice: slow the first time)
sh scripts/test-install.sh quick    # only the ready-made-build cases
```

Runs `scripts/install.sh` the ways people do, in a throwaway home (`systemctl` and `sudo` are stand-ins that only
write down what they were asked): from a copy of the source with `--yes </dev/null` (an update from source, with the
service restart), piped from curl with a ready-made build from a local release (checksum verified), a download that
doesn't match its checksum (nothing installed), questions answered from the terminal, the fallback to building the
release's source, and Chrome for Testing updates. CI runs it with `shellcheck`. The README's pictures come from
`sh apps/tessera/ui/tests/e2e/run.sh readme-shots` (see `docs/images/shrink.py`).

## Tessera on a real Windows

`scripts/test-windows.ps1` installs, uses, updates and removes the Windows files of a release the way a person does.
It changes the computer it runs on (an account, a service, settings), so it only runs on GitHub's Windows computers
or, with `-ThrowAway`, on a Windows you throw away afterwards. Actions → Windows → Run workflow tries a branch or a
tag; `release.yml` runs the same script on the files it is about to publish, and one `FAIL` stops the release.

| Part | What it shows |
| --- | --- |
| `before` | with `-Before` and the setup of the version before: that one used in the background, the new setup opened over it by hand; the chat, a paired phone, the start at sign-in and one server are there |
| `program` | the PowerShell installer under the execution policy of a new PC, the PATH, a server by hand, a second one refused, who may read its data, the background service and that it comes back |
| `setup` | the silent setup for an ordinary account, first page, connecting an AI, first answer, a command refused without Tessera Guard, "Allow" under the answer and in front of Claude |
| `guard`, `again`, `signin` | Guard installed by an administrator, the open window goes on by itself, a command allowed; Claude's sign-in, an answer and a command with it; window closed and opened; signed out and in again |
| `update` | a release signed by another, a setup that fails, one that works, `tessera update --yes`, and a setup over an open app whose server doesn't start with Windows |
| `work` | what agents run, with Git Bash and with PowerShell: names with spaces and umlauts, a path over 260, Stop, twelve heavy commands at once, a restart in the middle; a terminal of the person's own; a page in a web view |
| `speech` | only when `-Parts` names it: the server fetches its speech programs (560 MB), the app's microphone hears a recording of a sentence without a question before it, its words come while it is spoken, and a spoken question gets a spoken answer |
| `uninstall` | programs, startup entry and Start menu gone, the person's data still there |

GitHub's Windows computers run Windows Server 2022 and 2025. Windows 11 is there only with an ARM processor, where it
translates these programs: Actions → Windows tries it too, but a fault there doesn't stop anything. The person is an
ordinary account named with a space and umlauts, signed in through Remote Desktop to the same computer (on Windows 11
only their programs run, in the session that is there, and the virus scanner stays off: GitHub's computer goes silent
once it has updated itself). The AI and the releases are made up (`tests/e2e/real/stand-in.mjs`), and so is Claude Code (`real/claude.mjs`: nobody's account belongs there);
the app's pages are pressed through the web view's debugging port (`real/windows-app.mjs`).

**What it can't show:** SmartScreen and Smart App Control, a sleeping computer, a laptop's battery, a moved OneDrive
folder, or Windows' question to an administrator. **What it doesn't try:** notifications, remote access, the PC as a
machine (desktop control, the Stop bar) and Claude Code itself.
[WINDOWS.md](WINDOWS.md#what-is-tested-and-what-is-not) says the same to users.

What it is made of runs on Linux too:

```sh
pwsh -NoProfile -File scripts/test-windows-helpers.ps1       # its own functions
pwsh -NoProfile -File scripts/test-install-windows.ps1       # install.ps1's
sh apps/tessera/ui/tests/e2e/run.sh windows-steps            # the presses, against the mock
TESSERA_BIN=… E2E_OUT=… PORT=… AI_PORT=… node apps/tessera/ui/tests/e2e/real/windows-work.mjs   # beside stand-in.mjs serve
PORT=… TESSERA_BIN=… TESSERA_DATA=… AI_PORT=… KEPT=… node apps/tessera/ui/tests/e2e/real/windows-before.mjs leave   # on a throwaway server, then `look 0.3.0` on the next version
```

**The server's own speech** has a test of its own, for Linux and Windows: a throwaway server fetches its speech
programs, says a sentence and hears it again, as a recording, word by word and in pieces, then does it once more in a
folder whose name has a space, signs and letters from two alphabets. Actions → Windows runs it too.

```sh
TESSERA_BIN=… E2E_OUT=… PORT=… node apps/tessera/ui/tests/e2e/real/voice.mjs   # fetches 560 MB
```

## Tessera on a real Mac

`scripts/test-mac.sh` does the same for the server and the terminal on a Mac: the install line, the first answer, a
command that isn't run unasked, `tessera serve`, the browser on the Mac, an update signed by another and one that
works, the install line over a server that runs, Ctrl+C, and what agents run (Stop, twelve heavy commands at once, a
restart in the middle, a terminal, a web view). The last part opens the web app in Chrome and looks at what an agent draws there.

Actions → macOS → Run workflow tries a branch or a tag on two of GitHub's Macs, one with Apple's processor and one
with Intel's; pushing a branch `macos/…` does it too. It also runs the Rust tests there, most of which were written on
Linux: those are for information, and only the ones about updates, commands and winding down have to pass. A release
doesn't wait for any of it.

It installs Tessera into the account it runs in, so away from GitHub it wants `--throw-away`. The same steps run on
Linux, with a Linux build:

```sh
sh scripts/test-mac.sh OUT tessera-linux-x86_64.tar.gz NEXT.tar.gz --throw-away   # NEXT: the same source as the next version
```

**What it doesn't try:** a Mac that sleeps, macOS' own questions (folders, network, the firewall), downloads that
macOS marks as from the internet, speech, remote access and Claude Code itself.

## Security checks

- `crates/secure`: pairing agrees only on the same code and rejects reflected messages. Sessions detect tampering,
  replay, reordering, oversized messages and a wrong server key.
- `crates/server/tests/ws.rs`:
  - encrypted pairing and sessions end to end;
  - wrong codes cancel the code;
  - plain access is refused from proxies and tunnels;
  - `a_proxy_in_the_middle_sees_only_ciphertext`: a recording relay sees no token, key, code, name, title or method,
    with a plaintext control that shows the check works.
- `crates/core/src/sandbox.rs`: secrets are hidden however they're addressed. Skills stay readable but read-only.
  `/proc/<pid>/root` and `environ` of outside processes and `umount` are denied. Nothing leaks back to the real
  filesystem.
- Working folders in the sandbox (`tools/file_object.rs`, `tools/bash.rs`, `tests/sandbox_shared.rs`): paths
  relative to the working folder see the sandbox's view; a hidden, replaced or symlinked folder runs nothing. The
  shared native launcher receives only device/inode values, stays outside the group's PID namespace until entry is
  checked, and never imports shell functions. Tests stop that launcher and try concurrent same-group descriptor
  capture, and inject exported printf/other functions plus shell startup files into refused launches, checking for
  visible side effects. A constructor-library regression passes LD_PRELOAD/LD_AUDIT/tunables but records execution
  only in the requested program, never the trusted loaders or refused launch. Lifecycle tests cover launcher death,
  stopped launcher timeout, Stop/group kill and descendants; exit/signal statuses; PTY foreground input and process
  accounting; full/one-shot mock Claude turns. No paid model call. Before a release, build the actual CLI and set
  TESSERA_TEST_LAUNCHER_EXE to it, so that the real main dispatch is tested, not just the example. Anchor accounting
  and tty/job-signal checks require live anchors to remain separate from the program/status pid and ignore ordinary
  terminal signals. Bounded readiness tests SIGSTOP or kill either watchdog before readiness or while work runs,
  including launcher loss with a confirmed stopped watchdog. The completion regression uses the production contract:
  the launcher retains its exited leader unreaped while the fallback is killed, then resumes cleanup. Background
  work and both anchors must disappear including zombies, while an unrelated sentinel survives. It does not promise
  cleanup after an early-reaped leader removes production's identity-pinned group fallback. A requested program
  named tessera-anchor must still be selected, counted and traversed. Only private registration plus retained pidfds
  excludes actual anchors. Joined Claude integration expects successful checked-folder entry on the same group-owned
  launch path, not refusal or setsid/double-fork subreaper containment. Both anchor indices are exercised, with
  /proc State T confirmed before launcher loss. A separate pause after the primary's normal exit covers the last
  fallback. Construction errors after zero, one and two forks expose each created identity through a private
  test-only stream and require /proc disappearance within eight seconds, including zombies. Failure-only SIGCHLD
  ignore lets the kernel reap without rollback poll/wait loops blocking synchronous spawn on a Tokio worker. The
  joined-peer regression starts two commands in the same shared namespace and skips only when unforced user
  namespaces are unavailable. With a named mode it still fails rather than skips. The peer stops the child's trusted
  pre-exec and confirms State T; the launcher must refuse within its own exec-error-pipe deadline and clean owned
  work. The trusted child is non-dumpable until exec; ordinary exit/signal/PATH/background-server semantics remain
  unchanged. Memfd tests cover absent/bad/low/closed fds, non-memfd descriptors, every missing seal,
  empty/maximum/oversize/unterminated/duplicate payloads, independent offsets on duplicate fds, closure on
  success/refusal and non-inheritance by the program.

Sandbox tests need user namespaces. Where they are unavailable (for example, restricted containers or remote
commands), tests skip with a `SKIP …` line on stderr. A check run that must exercise the sandbox says which mode,
and then a skip fails the test:

```sh
# Test-only native entry companion (the same code as CLI dispatch).
# Build once per checkout/target before running shared-namespace unit tests.
cargo build -p tessera-core --example sandbox_launcher
# Landlock ABI 2+ (Linux 5.19+): each command gets its own namespaces
TESSERA_TEST_SANDBOX=direct cargo test -p tessera-core --lib -- sandbox file_object bash
# older kernels (or pretend): a chat's commands share one namespace
TESSERA_TEST_SANDBOX=shared TESSERA_TEST_LANDLOCK_ABI=1 \
  cargo test -p tessera-core --lib -- sandbox file_object bash
TESSERA_TEST_SANDBOX=shared cargo test -p tessera-core --test sandbox_shared --test sandbox_compat
# no sandbox at all: what Windows, macOS and many containers do (these pretend it by themselves,
# with TESSERA_TEST_LANDLOCK_ABI=-1 in a process of their own)
cargo test -p tessera-core --test claude_code -- no_sandbox without_a_sandbox the_memory_review
```
- `crates/core/tests/e2e.rs::credentials_stay_out_of_the_models_reach`:
  - vault values reach commands but not models;
  - obfuscated and base64 reads of `auth.json` find nothing;
  - in-process tools refuse outright;
  - the agent can't run `tessera pair`;
  - no request to the model contains a secret in any form.

## Session lock-order regressions

```sh
cargo test -p tessera-core --lib engine::lock_order_tests -- --nocapture
cargo test -p tessera-core --test restart --test security --test subagents_v2 --test e2e
```

The session-map lock must never be held while waiting for a session's state. Clone the live `Arc<Rt>` references
under the map lock, release it, then read states. A helper may hold its state while looking up its parent's
permissions or hold its parent's state while creating a session. Trying the parent's state lock does not make that
map lookup nonblocking. Keep permission lookup fail-closed. `save` snapshots state, releases both state and map
guards, and persists with an UPDATE-only transaction. A finishing worker cannot recreate a deleted stored or private
chat, and a slow disk write cannot own the live map.

The two list regressions gate those actual paths with per-engine test-only barriers. Each runs in a separate
subprocess with a 15-second deadline enforced by its parent process, not by Tokio. On blocked completion an
independent thread checks parking_lot's lock cycles. The fixtures only create sessions; they never call a model.
Companion tests cover parent ceilings, save after delete, live child snapshots, planned-restart IDs and
private-device filtering. Run it with an isolated test home.

## Worker starvation and stall breadcrumbs

```sh
cargo test -p tessera-core --lib store::stall_tests -- --nocapture
cargo test -p tessera-core --lib activity::tests
cargo test -p tessera-core --lib blocking::tests
cargo test -p tessera --bin tessera watchdog::tests -- --nocapture
```

The raw store probe deliberately occupies all four runtime workers with synchronous waits on the database mutex. Its
timer must miss a 500 ms deadline. The fixed probe sends four real store operations (history, entries, KV write,
notification scheduling) through the same contention; its timer must run. A third probe contends on the
parsed-history cache while four memory-report readers call `history_cache_stats`; its timer must also run. All
probes are externally bounded subprocesses and unblock their holder before asserting, so a failed regression cannot
strand the test runner. A session snapshot test covers a current-thread runtime; a second SQLite writer proves that
a waiting save does not own the live-session map.

Store entrypoints use `block_in_place` on multi-thread runtimes: the scheduler core is handed off before
SQLite/mutex/disk work, without changing synchronous tool APIs. Parsed-history cache guards are released before
SQLite version queries and history reads, so memory reports do not inherit disk waits. On current-thread runtimes
this handoff is impossible; callers must use `spawn_blocking`, as GetSession and ListSessions now do. This is not a
claim that every synchronous file/tool path is offloaded, nor a fix for a genuine logical lock cycle (the lock-order
regressions cover that separately).

Watchdog reports include bounded, reusable per-thread atomic breadcrumbs. An `active` name means the thread is
inside that operation's poll or synchronous store call; `last` means only the most recent monitored operation, not a
current wait. Poll guards are cleared on Pending, cancellation and panic, and follow worker migration correctly.
Labels contain only fixed request/task/store names and allowlisted tool names, never arguments, session IDs, paths
or output. Unknown tools use a generic label. No stuck-code mutex is needed to read them. Parking_lot reports each
lock cycle only once: "none newly detected" must not be interpreted as proof that no deadlock exists.

## Live checks with a local model

With an OpenAI-compatible server on `127.0.0.1:1234`:

```bash
tessera run "The tests in test_calc.py fail. Find the bug, fix it, and verify."
```

Observed with a 27B model: parallel glob/read → edit → test run → correct fix. Android (phone and foldable
emulators) paired over the emulator host link, ran a tool-using prompt end to end, and rendered the result.

Long-horizon run (a six-step package build under a small context cap, which forces repeated compaction and checks
that the result passes its tests and that a standing rule survives every compaction):

```bash
TESSERA_LIVE_MODEL=local/your-model TESSERA_LIVE_CAP=32000 \
  cargo test -p tessera-core --test live_long -- --ignored --nocapture
```

Observed with a 27B model at a 32k cap: 33 tool calls, 2 checkpoints (17.8k→5.2k and 18.9k→4.3k tokens, the second
smaller than the first), all 10 Python files kept the standing first-line rule, tests passing, `NOTES.md` complete,
with no nudges. At a 14k cap (about 5k tokens of working room) an earlier build compacted almost every step but
still kept the rule through 8 checkpoints. That run led to the reasoning-first stage and checkpoint condensing.

Skill creation and tile use (the same local model; `live_skills.rs` runs the memory review on scripted chats through
the engine, `live_choices.rs` sends the real system prompt and tools to the model with canned tool answers, and
`PROBE_LEGACY=1` swaps the tile and skill wording back to what it was):

```bash
TESSERA_LIVE_MODEL=local/your-model PROBE_RUNS=2 \
  cargo test -p tessera-core --test live_choices -- --ignored --nocapture
TESSERA_LIVE_MODEL=local/your-model \
  cargo test -p tessera-core --test live_skills -- --ignored --nocapture
```

Observed with a 27B model, 68 runs each (2 per scenario): the old wording opened a whiteboard unasked in 1 of 22
chat-only runs and let the review save a skill for converting photos in 1 of 28 runs on trivial chats (20 reviews
and 8 inline); the tuned wording did neither in any run, still opened a tile in all 8 runs that asked for one, and
the review saved a skill in all 8 runs on chats that worked a procedure out (a walk through a web API, a blog
deploy, a release checklist, a requested standup routine). Engine-driven, the 7 trivial chats made no skill and the
4 worked-out ones each made one (and nothing was asked of the user). That model was already restrained, so these
runs show no regression more than a large gain; the checks in `skills.rs` are what holds when a weaker model is not.

Swarm (8 background subagents in one call, more than can run at once, so some queue; the parent must combine all 8
reports):

```bash
TESSERA_LIVE_MODEL=local/your-model \
  cargo test -p tessera-core --test live_subagents swarm -- --ignored --nocapture
```

Observed with a 27B model on a llama.cpp server with one slot: all 8 reports and the correct total in each of three
runs. The test prints each subagent's state every minute. The mock suite covers the rest: 24-subagent swarms where
the parent resumes once per batch, report excerpts and `agents report`, isolation between conversations, and budgets
that start only when a subagent gets a slot.

## Real-server launch benchmark (opt-in)

`session-list.mjs` is in the normal mock e2e run. The heavier launch test is separate. It starts a real
`tessera serve` with a newly marked synthetic home, empty HOME/XDG directories, no scheduler and a configured inert
local model. It never reads production data or credentials. Allow about 3 GB for the dataset and more for the build.
On a shared machine, run it at low priority so other work keeps going.

```sh
# Build the binary using your own CARGO_TARGET_DIR first.
timeout 3600 nice -n 19 ionice -c3 env \
  TESSERA_PERF_BIN=/absolute/path/to/tessera \
  PERF_WORK=/absolute/path/to/a-new-output-directory \
  PERF_PORT=18101 CDP_PORT=9441 \
  CHROMIUM="$HOME/.local/share/tessera-browser/chrome" \
  LAUNCH_PROFILE=1 bash scripts/launch-perf.sh
```

Run outside a `.git` directory, or rsync into a staging directory first as for normal e2e. Dependencies must already
be installed in the UI directory. The runner refuses an existing output home. `LAUNCH_FULL=0` keeps all metadata but
only the five largest histories. The full set stands for heavy use over a long time: 6,800 sessions (chats,
scheduled runs, helpers, channels), 490,000 entries and about 3 GB of made-up text. The five large chats have
18,000, 12,500, 11,500, 7,700 and 6,700 entries. `shape.json` records the actual bytes.

The measurement build is a production Vite build with opt-in source probes (`tests/launch-probes.test.mjs` fails when
one no longer matches the source). It alone bypasses the bundle-byte check because instrumentation adds bytes. A separate normal `npm run build` MUST pass unchanged startup and size gates. No
probes or bypass are shipped in normal builds.

Chromium uses encrypted Noise `/web/`, desktop and 390/344 px phone viewports, 4x/6x CPU throttling,
browser-cache-cold and warm reloads, restored newest messages and reconnect. JSON metrics record each RPC's response
bytes and client-observed duration, decrypt/parse, metadata installation, snapshot installation/render work, long
tasks, sidebar/newest paint, and out-of-renderer CDP composer input-to-animation-frame latency. `LAUNCH_PROFILE=1`
saves Chromium's trace of each cold start (`*.trace.json`, opens in its own tools) and the same as a tree with the
source's names (`*.flame.json`, from `apps/tessera/ui/dev/flame.mjs`). `ONLY=phone-4x` limits cases. `LAUNCH_CHECKS=1 ONLY=desktop` additionally checks old pins, older
sidebar search, helper counts, jobs, archive and bot/private reconnect. Pairing is inserted only into the explicitly
marked throwaway store. The runner cleans up only its own server and start-identity-verified browser.

`PERF_LINK="80 10 5"` puts a phone's network between the browser and the server (round trip in ms, Mbit down and up;
`scripts/link.sh`, Linux only, no special rights) and prints one `LINK` line for each kind of start: when the list and
the newest words stood on the screen, what had crossed the line by then, how many questions it took. `PERF_PAGE=device`
keeps the app's own files on the device, as in the apps. `PERF_SEEDED=DIR` copies a seeded home instead of making one.
`PERF_AT_WORK=1` has a made-up AI write in the chat on the screen while the page starts, and checks that no word of it
is missing. Measure the old and the new program in turn, `LAUNCH_RUNS=5`.

For exact list-store read and serialization timings, stop that throwaway server and run the ignored Rust component
benchmark below. It is not whole-RPC server time. Chromium RPC duration includes transport, scheduling, decrypt and
parse.

```sh
TESSERA_LAUNCH_STORE=/your/output/home cargo test -p tessera-core --lib \
  launch_store_component_timings -- --ignored --nocapture
```

For old-server fallback, run normal mock smoke/history tests with `MOCK_LEGACY_SESSION_LIST=1`. New mock servers
negotiate paging by default.

## Flame graphs (Linux, opt-in)

Where the server's processor time goes. Build it with names, let a throwaway server do the work to look at, and record
it with Linux's `perf` (as root, or after `sysctl kernel.perf_event_paranoid=1`, for the kernel's share too):

```sh
CARGO_PROFILE_RELEASE_DEBUG=line-tables-only CARGO_PROFILE_RELEASE_STRIP=none \
  RUSTFLAGS="-C force-frame-pointers=yes" cargo build --release --locked -p tessera
python3 scripts/flame.py record now.json --pid PID --seconds 60 --title Now --cost 14.2 --unit "ms a step"
python3 scripts/flame.py text now.json                         # what costs most
python3 scripts/flame.py page flame.html before.json now.json  # a page to look into, on its own or in a chat
```

`--cost` is what the same work took (measure it apart, for example from `/proc/PID/stat`). With a cost in both trees
the cheaper one is drawn narrower, so the saved time can be seen. The interface makes the same kind of tree from
Chromium's trace, with styles, layout and painting under the function that asked for them: `flame()` in
`apps/tessera/ui/dev/flame.mjs` around any part of an e2e suite, or `LAUNCH_PROFILE=1` above.

## Real web view benchmark (Linux, opt-in)

A paired headless browser opens the release UI at `/web/` through a byte-limited, full-duplex TCP link. A throwaway
release server hosts the tile's real Chromium tab. Use Node 22. Built-in user and network namespaces, `ip`, `ss`,
and `flock` are required. Build the normal release server and `apps/tessera/ui/dist` from the revision being tested
first.

```sh
TESSERA_BIN=/path/to/target/release/tessera CHROMIUM=/path/to/chrome \
  SCENARIOS=phone,fold REPEATS=3 E2E_OUT=/path/to/new-results \
  bash apps/tessera/ui/tests/e2e/webview-real.sh
bash apps/tessera/ui/tests/e2e/webview-real.sh --compare before/summary.json after/summary.json
```

`WEBVIEW_BROWSER='video = "off"'` adds a line to the throwaway server's `[browser]` settings (here: pictures instead
of video, to compare the two). `WEBVIEW_UI_DIST` can select another checkout's built UI. The script runs one browser
test at a time (`HEAVY_LOCK` and `E2E_LOCK` name its lock files). Each trial uses a fresh database, profiles, PID
namespace and loopback ports (18510 server, 18511 link, 18512 page, 9447 device). It saves only measurements, not
picture payloads or pairing details. `summary.json` gives individual trials and per-metric medians. The other JSON
files keep individual draws, frame arrivals and input samples. The sizes are **device** viewports. The tile is
smaller because of the UI around it.

The device probe reads a strip of pixels from each new source presented to the canvas, not a screenshot. Position is
the coded scroll position minus the local vertical shift. Clock and scroll FPS count new pictures, not repeat draws.
Ages are times since the page updated its coded cells, not display scanout. Sharpness uses the server's logged still
frame number matched to a drawn bitmap. A missing observation is null. Desktop uses wheel instead of finger drag.
Map and inner-list errors measure only movement of the fixed part of the page.

For a dedicated test browser already running elsewhere, set `CDP_ADDRESS` to its HTTP DevTools address (for example
a loopback SSH forward). Forward **device** loopback port 18511 back to the rig's 127.0.0.1:18511. This option
shares the host network instead of creating a new network namespace. The server and link still bind only to
loopback. Only a fresh disposable context is used on the remote browser. Do not attach to a personal browser.

For a second computer the rig can't reach, because it only connects out, copy `real/fast-device.sh` and
`real/relay.mjs` (from next to `webview-real.sh`) into a private scratch directory there. Share a fresh 32-byte hex
token file (`umask 077; openssl rand -hex 32 > token`) by a secure channel. On the host, in the same private
directory as the token, make a test TLS leaf and get its pin:

```sh
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj /CN=rig-only -addext "subjectAltName=IP:$RIG_LAN_IP" -keyout link.key -out link.pem
openssl x509 -in link.pem -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A
```

On the second computer set `PIN` to that public fingerprint and run
`bash fast-device.sh "$RIG_LAN_IP" "$PWD/token" "$PIN"` from the scratch directory. It starts headless
`/usr/bin/chromium` on loopback 9447 with a throwaway profile and accepts that test certificate key without changing
system trust. End the script with TERM to clean up its children. On the rig host add these to the usual benchmark
environment (leave `CDP_ADDRESS` unset):

```sh
export DEVICE_LINK_IP="$RIG_LAN_IP" DEVICE_PEER_IP="$SECOND_LAN_IP" DEVICE_RELAY_TOKEN_FILE=/private/path/to/token
```

Only the shaped link (18511) and the second computer's authenticated connection pool (18540) bind the rig's LAN
address, and they accept only the second computer's address. Do not expose them to the Internet or use an untrusted
LAN. The CDP relay is plain TCP, not encrypted. The driver uses a per-trial private path on loopback 18541. Tessera
and the fixture stay on loopback. Plain LAN HTTP is intentionally refused by the release server. Here the link
carries actual HTTPS/WSS. A loopback TLS terminator on 18513 forwards only `/web/`, and the server's throwaway
remote URL list contains the test origin. Never forward to an existing Tessera server. Remote trials record
device-minus-host clock offset from the shortest of 11 CDP round trips and the estimated uncertainty (half that RTT
plus 1 ms). Picture age subtracts that offset. `trail_time_*` weights the gap behind the last delivered finger
position by elapsed time. The old `trail_*` cells still weight each move equally. Neither estimates physical
touch-to-photon latency.

## Measured footprint (release build, x86_64 Linux)

The sizes marked 0.3.1 are of that version. The rest was measured on an earlier one in October 2026. The numbers
show the order of things. They are not limits.

| Metric | Value |
|---|---|
| `tessera` binary, with the browser app in it | about 50 MB in 0.3.1 (stripped, LTO thin) |
| Startup (`--version`) | 1.2 ms median |
| Idle `tessera serve` | 19 MB resident, 2.8 MB private, 0.008 wake-ups a second (a fresh server after its first quiet minute) |
| After three long chats (3 × 15 turns, 6 commands of ~29 KB output each, fake provider) | 29 MB private right after, 18 MB a minute later |
| A streamed answer (2,000 pieces at 100 a second) | about 0.74 s of server CPU for one watcher, 1.1 s for six; ~510 messages per watcher instead of ~2,015 |
| Android APK (arm64) | about 19 MB in 0.3.1 |
| Web UI | page, two scripts and the style sheet in 0.3.1: 783 KB raw, 244 KB gzipped (sent gzipped) |
| Base prompt (system + tools) | ≈ 5.2k estimated tokens (with `lsp` more); ≤ 5,260 enforced by `base_prompt_and_tool_specs_fit_the_budget` (`tests/code.rs`) |
| Small model mode prompt (system + tools) | ≈ 2k estimated tokens, 13 tools; ≤ 2,500 enforced by `small_mode_prompt_tools_and_requests` (`tests/small_mode.rs`) |

Measurement method: throwaway servers (temporary `HOME`, `TESSERA_HOME` and XDG folders, a free port), a fake
OpenAI-compatible provider, the kernel's counts from `/proc/<pid>/status` and `/proc/<pid>/stat`, repeated and
interleaved with the earlier build while the machine was otherwise quiet. `tessera doctor` shows what a running
server's memory holds.
