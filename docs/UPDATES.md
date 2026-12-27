# Updates

One press brings your server, your other computers and the app you hold to the
newest version. Your chats and settings stay, and work that was going on goes
on afterwards.

- [Install a new version](#install-a-new-version), or
  [have it done at night](#at-night-by-itself)
- [In a terminal](#in-a-terminal)
- [From a version before 0.3.0](#from-a-version-before-030)
- [Where one thing is left to do](#where-one-thing-is-left-to-do)
- [When it doesn't work](#when-it-doesnt-work)
- [What is sent, and what protects you](#what-is-sent-and-what-protects-you)
- [How it works](#how-it-works), in detail

## Install a new version

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/updates-light.png">
  <img src="images/updates-dark.png" width="560" alt="Settings, Updates: what is new in the next version, and one button">
</picture>

Tessera looks once a day whether there is a new version. When there is one,
**Settings → Updates** shows it, with what is new. Press **Update**.

You see where it is:

| It says | What happens |
|---|---|
| "Downloading…" | It fetches the new version and checks it |
| "Waiting for what is running to finish" | What your chats are doing gets up to a minute to come to a good place |
| "Starting again as …" | Tessera is away for a moment. Your chats and drafts are kept |
| "Installing… If Android asks, say yes." | The app on your phone. Android wants your OK |
| "Tessera closes for a moment and opens again by itself" | The app on Windows |
| "Updated to …" | Done |

**Where Tessera runs**, below it, lists your server, your other computers and
this app, and how each is doing. Your other computers follow by themselves. One
that is off follows when it is back. Another phone gets its new app when you
open the same page there.

**In a web browser** you can look, but not install. Press **Update** in the app
on your phone or computer.

**Check now** looks at once. To stop looking, turn off **Look for new
versions**.

## At night, by itself

Turn on **Install them at night**. Tessera then installs a new version between
2 and 5 at night, by the server's own clock, and only when nothing is going on:
no chat works, nobody is asked anything, no terminal is open. Otherwise it
waits for the next night. It starts off.

## In a terminal

On the computer Tessera runs on:

| Command | What it does |
|---|---|
| `tessera update` | Shows what is new, asks, installs it and says when Tessera is back |
| `tessera update --yes` | The same without asking |
| `tessera update --check` | Only looks |

On Windows the setup does the last step. The command says so and ends, because
the setup puts a new program in its place, and Tessera is back a moment later.

The exit code is 0 when all is well, 1 when something didn't work, and 2 when
`--check` found a new version.

## From a version before 0.3.0

Those can't update themselves yet. Run the installer once more, as in
[Linux and macOS](GETTING-STARTED.md#1-install) or
[Windows](GETTING-STARTED-WINDOWS.md#1-install-tessera). It goes over what is
there, and your chats and settings stay. On a phone, install the new app file
from the [latest release](../../../releases/latest) over the old one. After
that, the button does it.

This always works, for later versions too.

## Where one thing is left to do

Some installations can't change themselves. The page then says why, and shows
the one command to run, with a button to copy it. Once it was run, the page
goes on by itself.

| Tessera is | What to do |
|---|---|
| in a folder only an administrator may change | `sudo tessera update`, with the path the page shows. Then the page's button starts the new version |
| from a package (apt, pacman, dnf, Nix, Homebrew, Snap) | Update it with that program |
| in a container that starts from an image | Start it from an image with the new version |
| built from its source | `git pull && sh scripts/install.sh` |
| on Windows, unpacked from the archive | Run the installer's line for PowerShell |
| on another computer, from before 0.3.0 | Run the installer there once |

## When it doesn't work

- **The version before comes back by itself.** A new version is on trial for
  its first half minute. If it can't start three times, or doesn't answer for
  five minutes, the one before runs again, and the page says so. Nothing you
  have is lost.
- **"… couldn't be installed"** says why, and has **Try again**. A version that
  was put back is not installed at night again.
- **"… is taking longer than usual":** wait five minutes. If nothing changed,
  restart the computer Tessera runs on.
- **On Windows** there is no version before to go back to. Tessera's setup does
  the update there. Whatever ran is started again, also when the setup was cut
  short. If Tessera doesn't come back, open the newest setup by hand.

**To go back by hand** on Linux or macOS: stop Tessera, rename
`tessera.previous`, which lies beside `tessera`, to `tessera`, and start it.

## What is sent, and what protects you

- **Looking** reads one public file on GitHub. GitHub sees your server's
  internet address, as with any visit, and not even which version you have.
- **Every version is signed.** Tessera carries the maker's public keys. What
  isn't signed with one of them, or is older than what you have, is not
  installed, whoever serves it. Your server, each of your other computers and
  the apps check this for themselves.
- **Only you install.** Agents have no tool for it, and `tessera update`
  refuses in their commands. The command sandbox makes that hold: without it,
  as on Windows and macOS, a command you allow can do whatever you can.

## How it works

For people who want to know exactly.

**A release is one signed file.** `releases/latest.json` in the public
repository names the version, what is new, and each build with its size and
SHA-256. `latest.json.sig` beside it is an Ed25519 signature over it. The
public keys are in `crates/release/keys.txt` and built into every Tessera. An
older list never takes the place of a newer one seen before. A server can tell
your other computers that there is a release, but they check it and download it
from the project's page themselves.

**On Linux and macOS:**

1. The build is downloaded into `updates` in Tessera's data folder, checked and
   unpacked there. With the command sandbox on, agents' commands never see that
   folder. The build has to run and say its version, so a wrong processor or an
   old system shows before anything changes. The free disk space is checked
   first.
2. Running work gets up to a minute.
3. A note is written (`updates/pending.json`) and Tessera starts again: through
   systemd when its service runs it, otherwise in the same process, so a
   terminal or a container doesn't see it end. Up to here, a stop or a power
   cut leaves everything as it was.
4. What starts first is still the version before. It ends the agents' commands
   it finds, copies the new program beside itself and compares it with the
   signed archive. Then it keeps itself as `tessera.previous`, puts the new
   program in its place in one step and becomes it. If any of that fails, it
   goes on as it was.
5. The new version is on trial until it has answered for 30 seconds. After
   three failed starts, or five minutes without an answer, the version before
   goes back in its place. The program that starts decides this from the note,
   so it holds after a power cut too. Stopping it yourself doesn't count as a
   failure.

**Two servers with one program file**, or a server and this computer as a
machine, don't fight over it. While commands of another server's chats run, the
update waits for a better moment and says so. Otherwise the first one replaces
the file and the others start it in turn, each with its own trial.

**The desktop app on Linux** unpacks and tries its new version in a folder no
agent's command can see, copies it to its place in one step and compares it
there once more. The old app waits until the new one shows its page. If that
doesn't happen, it puts itself back and opens again.

**On Windows** the published setup updates the app, the server and this
computer as a machine together. Right before it starts, it is compared with the
signed release once more. It doesn't ask about Tessera Guard, see
[WINDOWS.md](WINDOWS.md).

**Your other computers** follow after the server has proven itself, each in the
same way. One that is paused, or was stopped by you, is left alone until it
goes on. One that went back isn't tried again by itself.

**Settings** in the [config file](CONFIGURATION.md#where-things-are):

```toml
[updates]
check = true    # look once a day
auto = false    # install at night by itself
```

**A mirror, or a test,** can name another source with two variables in the
server's environment: `TESSERA_UPDATE_SOURCE` (an https folder, or a folder on
this computer) and `TESSERA_UPDATE_KEY` (its public key). Both are needed.

How a release is made: [RELEASING.md](RELEASING.md).
