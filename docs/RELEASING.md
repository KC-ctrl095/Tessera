# Preparing a public release

This is the maintainer checklist, not installation instructions for users.

## Before publishing

- `workspace.package.repository` in `Cargo.toml` names the public repository. It is the source of truth for every link, and for where Tessera looks for new versions.
- Licence: Apache-2.0. Before each release run `node scripts/licenses.mjs --check` so the third-party notices match the lockfiles.
- Keep the version in `Cargo.toml`, `apps/tessera/src-tauri/tauri.conf.json` and `apps/tessera/ui/package.json` in step. Tag that source as `v<version>`.
- Make the key that signs releases ([below](#everyones-tessera-updates-itself)), put its public line into `crates/release/keys.txt` and back up the private one offline. A release without a key in it is refused, because nobody could update it later.
- Make the Android signing key and back up its keystore and password offline. Its certificate's fingerprint stands in `scripts/android-certificate.txt`, and an app signed by any other key is refused. Keep the key for good: Android installs a new version only over one with the same signature. Neither key is ever given to GitHub. Never commit keys, passwords or signed-key configuration.
- `.github/workflows/release.yml` and `windows.yml`, step "The version before": the address and the SHA-256 of the Windows setup that is public now. The new setup is tried over it. If that file isn't there, the test leaves this part out and says so.
- What a start fetches: in `apps/tessera/ui`, `node tests/first-load-budget-build.mjs /tmp/proof.json` (it builds the page and proves its limits), then `BUDGET_PROOF=/tmp/proof.json TESSERA_BIN=<the built program> node tests/built-output-run.mjs`. The build's own limits read the files; this counts what a browser really asks for, and that a part which did not come can be asked for again.
- The browser suites on the page as the apps have it: `BUILT=1 sh apps/tessera/ui/tests/e2e/run.sh`. The build writes styles and scripts shorter, and what goes wrong with that shows nowhere else.
- Tauri (with it `tao` and `wry`) or the GTK bindings were raised: the Linux window counts on what they do inside, and GitHub's checks leave the desktop app out. Run its tests, `cargo test -p tessera-app --lib`, and the one of the window on a display of its own: `Xvfb :7 &`, then `TESSERA_TEST_DISPLAY=:7 cargo test -p tessera-app --lib -- --ignored a_window`.
- Windows: the checked-in build makes a complete per-user installer without an Authenticode signature; signing it needs a certificate or a signing service of your own. SmartScreen and Smart App Control can block an unsigned download. Do not tell users to disable those protections.

## The order of a release

1. Raise the version, write what is new into [CHANGELOG.md](../CHANGELOG.md) and the short form into `.github/release-notes.md` (one line per paragraph: GitHub's page of a release keeps every line break), publish the source, push the tag `v<version>`. GitHub Actions builds every file and puts them on a **draft** of the release, which only the maintainers see. The Android app is built there without a signature.
2. On the maintainer's own computer: `scripts/release-finish.py get` fetches the files, proves where each came from, signs the Android app and checks the whole. Test exactly these files (below).
3. `release-finish.py put`, then `publish`: the release is public, new people install it. Nobody's Tessera knows of it yet.
4. Announce it: `releases/latest.json` and its signature on the main branch. From then on every Tessera offers it.

```sh
export GH_TOKEN=…            # for this repository alone: contents and actions
export TESSERA_KEYSTORE=~/somewhere-private/android.jks TESSERA_KEYSTORE_PASS_FILE=~/somewhere-private/android.pass TESSERA_KEY_ALIAS=tessera
python3 scripts/release-finish.py get v0.3.0 --commit <the published commit> --to ~/release-0.3.0
python3 scripts/release-finish.py put v0.3.0 --from ~/release-0.3.0
python3 scripts/release-finish.py publish v0.3.0 --from ~/release-0.3.0
```

`get` asks GitHub for its signed word that this repository's release workflow built every single file from that commit under that tag (`gh attestation verify`). A file somebody put on the page, a moved tag or a build of another branch ends there, before anything is signed. What it can't see is a build tool or an action that is bad itself: they are pinned, and that is all.

A public release is never changed, not even by running the workflow again: every computer proves the files by the checksums that were announced. A release that turns out bad after step 4: publish a higher version. Tessera never goes back to a lower one, and an update that doesn't start is undone on the spot by the computer it happened on (not on Windows, whose setup keeps no version before: there the higher version has to be installed by hand).

## Everyone's Tessera updates itself

Tessera reads `releases/latest.json` on the main branch once a day. It takes only what is signed with a key built into it (`crates/release/keys.txt`) and only the files listed there, proven by size and SHA-256. The private key stays with the maintainer and is not a secret of the repository: whoever gets into the repository can't update anybody's Tessera, and what GitHub built is proven before it is signed (above).

Once, before the first release that updates itself (needs openssl 3):

```sh
python3 scripts/release-feed.py new-key ~/somewhere-private/tessera-release-key
# Put the printed line into crates/release/keys.txt, commit it. Back up the file offline.
```

For each release, with the folder `release-finish.py` proved and what is new in `notes.txt` (one to twelve lines, a plain sentence each):

```sh
python3 scripts/release-feed.py make ~/release-0.3.0/dist --version 0.3.0 --notes notes.txt
TESSERA_RELEASE_KEY_FILE=~/somewhere-private/tessera-release-key python3 scripts/release-feed.py sign
python3 scripts/release-feed.py check --folder ~/release-0.3.0/dist
git add releases && git commit -m "Tessera 0.3.0 is out"   # and push to main
```

`make` takes only a folder that was proven and hasn't changed since, and reads the Android certificate from the APK with `apksigner`. To change the key, add the new line to `keys.txt` beside the old one in a release signed with the old key; sign with the new one from the release after it, and remove the old line later. A lost key means everyone has to install one version by hand again.

To try all this without publishing anything, `TESSERA_UPDATE_SOURCE` (a folder address with `latest.json`, `latest.json.sig` and one folder `v<version>`, over https or on the same computer) and `TESSERA_UPDATE_KEY` (the public line) point a server or a desktop app somewhere else. [UPDATES.md](UPDATES.md) says what happens on each computer.

## One public project address

After changing `repository` in `Cargo.toml`, run these from the repository root.

```sh
node scripts/release-links.mjs --write
node scripts/release-links.mjs --check
```

The UI reads that same value through `apps/tessera/ui/src/lib/repo.ts`. Standalone installers and copyable Markdown commands have generated copies checked by CI. Gitea/Forgejo publishing also requires an explicit `--repo https://host/owner/name` or `TESSERA_RELEASE_REPO`. This supports a mirror. Its packaged installers point at that chosen release.

## Required downloads

Both release paths refuse to publish an incomplete release.

| Download | Contents and installation |
| --- | --- |
| `tessera-linux-x86_64.tar.gz` | CLI and server with the built browser UI, glibc 2.28 or newer. `install.sh` selects this on x86_64 Linux |
| `tessera-linux-aarch64.tar.gz` | Same for ARM64 Linux |
| `tessera-desktop-linux-x86_64.tar.gz` | Desktop executable and icons. `install.sh` offers it on an x86_64 desktop with WebKitGTK 4.1 |
| `tessera-windows-x86_64.zip` | CLI, service helper, PowerShell installer and legal notices. For terminal/server-only use |
| `tessera-desktop-windows-x86_64-setup.exe` | Recommended Windows installer. Includes the desktop app, `tessera.exe` and `tessera-service.exe` together. No Rust or Node needed to install |
| `tessera-android-arm64.apk` | Signed release app for ARM64 devices, Android 7.0 / API 24 or newer. Connects to a server, not a server itself |
| `install.sh`, `install.ps1`, `SHA256SUMS` | Installers and checksums for every published artifact |

Platform archives also carry the licence and third-party notices. macOS CLI builds are additional, optional downloads. Neither path builds a Linux ARM64 desktop or a macOS desktop. Linux ARM64 users can use the browser UI or build the desktop from source. Android APKs for x86_64 and ARMv7 are not among the downloads.

## GitHub Actions

Push the version tag. A run that failed is run again from its own page (Re-run failed jobs), so that its files are still proven to come from the tag. Linux CLI jobs first build the UI and set `TESSERA_WEB_APP` when compiling the server. Linux desktop and Windows jobs are required. Windows runs `scripts/release-windows.ps1`, which builds the UI and both helpers, stages the helpers for the Windows-only Tauri resource map, then builds NSIS. The job then builds the next version for itself (`scripts/next-windows.ps1`, never published) and runs `scripts/test-windows.ps1` on the files that go out ([what it shows](TESTING.md#tessera-on-a-real-windows)); a failure stops the release. Before tagging, push the commit as a branch `windows/<version>`: that runs the Windows workflow and all the other checks on it, before the main branch has it; a branch `macos/<version>` does the same on two Macs ([what they show](TESTING.md#tessera-on-a-real-mac)). The branches can go again afterwards.

The Android job builds the app without a signature and needs no secret. It generates Tauri's ignored Gradle/ProGuard files into a fresh Android project, then overlays the checked-in Android customizations. `scripts/android.sh` retains its source and compiled vendor/wry patch guards. The workflow installs SDK 37, build-tools 37.0.0, NDK 29.0.13846066 and Java 17, matching the checked-in SDK level.

The last job generates `SHA256SUMS`, runs the completeness checker on everything but the Android app, attests every file and puts them on the draft. It refuses when the release is public already.

## Local builds and Gitea / Forgejo

On Windows with Rust MSVC, Node 22 and NSIS available, run this from PowerShell.

```powershell
.\scripts\release-windows.ps1
```

The complete installer is written to `out/tessera-desktop-windows-x86_64-setup.exe`. The installer build passes `--config windows/installer.conf.json`, which bundles both helpers from the ignored `windows/resources` staging folder; without them staged it fails rather than creating a broken installer. Ordinary builds, `cargo clippy` and `cargo tauri dev` don't need the helpers. For Linux cross-builds, `release-gitea.sh` performs those staging steps and uses cargo-xwin. Use the version of tauri-cli recorded by `TAURI_CLI` in `scripts/install.sh`.

For a local public APK, first initialize Tauri Android on a full source checkout with the Android SDK/NDK and Java installed. Keep its generated Gradle and ProGuard files and the checked-in customizations. `android.sh` refuses to build if generated files or vendor guards are missing. Set these variables to files outside the repository, not to the local developer sideload key.

```sh
export TESSERA_ANDROID_PUBLIC_RELEASE=1
export TESSERA_KEYSTORE=/private/path/release.jks
export TESSERA_KEYSTORE_PASS_FILE=/private/path/release-password.txt
export TESSERA_KEY_ALIAS=your-release-alias
RUST_MIN_STACK=134217728 sh scripts/android.sh release aarch64
cp out/tessera-universal-release-aarch64.apk out/tessera-android-arm64.apk
```

Public mode requires an existing key and password file. It never generates a key. Store and key passwords must match. Before publishing, smoke the APK on a throwaway Android emulator/profile, confirm the app stays open and the crash log is empty. Increment the Android version code for updates, as derived from the Tauri version, and verify it with `aapt dump badging`.

On an x86_64 Linux build host with WebKitGTK development libraries, cargo-xwin, cargo-zigbuild, Zig, NSIS and the checker tools installed, run this from the same tagged source used for the APK.

```sh
sh scripts/release-gitea.sh v0.3.0 --repo https://host/owner/name \
  --android-apk out/tessera-android-arm64.apk --dry-run
# After checking out/release, repeat without --dry-run to publish.
```

This builds both Linux CLIs, Linux desktop and a complete Windows installer. It always requires the signed APK. `--skip-build` packages complete existing target outputs only, never a partial set. It does not silently pick an unrelated Windows installer from `out/`. Clean stale NSIS outputs first if more than one exists. `TESSERA_BUILD_WRAP` puts a command of yours in front of each cargo command, for example `nice` on a computer you work on. No server is restarted by this release script.

## Check the exact downloads

Install Python 3, 7z with NSIS support and Android SDK build-tools. Add `apksigner` and `aapt` to PATH, then run this on the final artifacts folder.

```sh
python3 scripts/check-release.py out/release
python3 scripts/test-check-release.py
python3 scripts/test-release-finish.py
```

The checker requires every file of the table above, verifies all SHA-256 entries and rejects missing, extra or duplicate entries. It inspects both Linux CLIs, the Windows CLI and Linux desktop for bundled `index-*.js` UI names. It extracts NSIS without executing it and matches both root-level helpers byte for byte against the Windows zip. It verifies the APK signature using `apksigner`, takes only the certificate named in `scripts/android-certificate.txt` (a fork with its own key: `TESSERA_ANDROID_CERT_SHA256`), rejects debug/developer certificates and a debuggable manifest, checks the app ID and looks for the UI bundle in the ARM64 native library. The checker is a packaging gate, not proof that every program runs.

Use isolated profiles for runtime install testing, never a running Tessera installation.

```sh
sh scripts/test-install.sh
sh scripts/test-first-run.sh
```

Linux smoke tests cover source and binary install, bad checksums, source fallback, keeping settings on reinstall and systemd ownership. On Windows the release job does this ([TESTING.md](TESTING.md#tessera-on-a-real-windows)); what it can't show, above all SmartScreen on a downloaded setup, needs a look on a PC. A Linux packaging check does not prove Windows runtime behavior.

The installers compare archives against the release's `SHA256SUMS`. This detects corruption, not independent publisher identity because both files come from the same release; only updates from within Tessera prove the maintainer's signature. Use HTTPS and check the publisher. A checksum mismatch stops installation instead of falling back.
