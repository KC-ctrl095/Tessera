# Tessera on Windows

Tessera runs on Windows 10 (1809 or newer) and 11, 64-bit: the server, the desktop app, the terminal app, the setup,
and this PC as a machine for agents. On a PC with an ARM processor, Windows 11 translates it while it runs. This page
is for people who run Tessera on a Windows PC and want to know how to install it in other ways, where things are, and
what works differently from Linux.

New to Tessera? [Getting started on Windows](GETTING-STARTED-WINDOWS.md) walks you through it step by step. The
short version is in the app: **Settings → Help & tour → Tessera on Windows**. (On macOS the server and the terminal
app work. There is no desktop app yet.)

**Know this first:**

- **There is no command sandbox on Windows.** What the agent runs can reach everything your account can, Tessera's
  keys included. That is why new chats start in **Ask me**. [More](#commands-the-agent-runs)
- **AI runs no program on this PC before you allow it once.** That installs [Tessera Guard](#tessera-guard).
- **Tessera runs while you are signed in to Windows**, not before. [More](#running-in-the-background)
- **Not everything has been tried on a real Windows yet:** notifications and desktop control, for example, haven't.
  [What is tested, and what is not](#what-is-tested-and-what-is-not)

## On this page

- [Install](#install): the installer, PowerShell, your own server, a zip, options, [updates](#updates),
  [uninstall](#uninstall)
- [Commands the agent runs](#commands-the-agent-runs)
- [Tessera Guard](#tessera-guard)
- [Running in the background](#running-in-the-background)
- [Network, firewall and remote access](#network-firewall-and-remote-access)
- [This PC as a machine](#this-pc-as-a-machine): [desktop control](#desktop-control), [the Stop bar](#the-stop-bar),
  files, web views
- [Web views](#web-views) and [interactive terminal tiles](#interactive-terminal-tiles)
- [Where things are](#where-things-are)
- [Troubleshooting](#troubleshooting)
- [What is tested, and what is not](#what-is-tested-and-what-is-not)
- [How Stop and Guard work inside](#how-stop-and-guard-work-inside)
- [Why it doesn't start before sign-in](#why-it-doesnt-start-before-sign-in)

## Install

**The desktop app's installer (easiest).** Download `tessera-desktop-windows-x86_64-setup.exe` from the project's
[latest release](../../../releases/latest). It installs the app together with the server, for your account only, in
`%LOCALAPPDATA%\Tessera`. It needs no administrator rights, Rust or Node. The app draws with Microsoft's WebView2,
which Windows 10 and 11 already have; the installer downloads it if yours lacks it. In the app, **Start Tessera
here** runs the server on this PC and connects to it. The next page asks for an AI to use.

**If Windows warns about it:** Tessera's programs aren't code-signed yet, so Windows doesn't know the publisher.
Stop and check where the download came from. Choose **More info → Run anyway** only if you trust it. If Smart App
Control blocks it, don't turn Smart App Control off for Tessera. It can only be turned off for the whole PC.

**Let AI work on this computer?** The installer asks this, with **Yes** selected. Yes installs [Tessera
Guard](#tessera-guard), and Windows asks an administrator once. Without it no AI runs a program on this PC, Claude
Code included. It doesn't turn this PC on as a machine and changes no permission: new chats still ask before each
command. After a **No**, or when Windows refuses, the app offers it where it is needed, next to Claude and under an
answer whose command was refused. The button **Allow** is in the Tessera app on this PC. Phones and browsers say so,
and go on by themselves once it was pressed. Silent installs and updates from inside the app never ask and never
raise their rights.

**With PowerShell**, for the server and the terminal app, with the desktop app if you like. No administrator rights
are needed.

```powershell
irm https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.ps1 | iex
```

1. It downloads Tessera for Windows from the latest release and checks it against the release's published checksums
   (`SHA256SUMS`) before it installs anything.
2. It puts `tessera.exe` and `tessera-service.exe` in `%LOCALAPPDATA%\Programs\Tessera` and adds that folder to your
   PATH. Open a new terminal window to use `tessera`.
3. It offers the desktop app, with its own installer.
4. It offers the guided setup, `tessera setup`.

Run the same line again to update. A running background service restarts with the new version.

**From your own server** (a mirror, or your own Forgejo):

```powershell
$env:TESSERA_REPO_URL = "http://git.example.com:3000/you/tessera"
$env:TESSERA_TOKEN = "<access token>"   # a private repository only: a read-only token
irm -Headers @{ Authorization = "token $env:TESSERA_TOKEN" } "$env:TESSERA_REPO_URL/raw/branch/master/scripts/install.ps1" | iex
```

**From a release zip you already have** (`tessera-windows-x86_64.zip`): download `SHA256SUMS` from the same release
and compare its entry with `Get-FileHash .\tessera-windows-x86_64.zip -Algorithm SHA256`. Then unpack the zip and
run the installer in it, with the zip named:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Zip C:\full\path\tessera-windows-x86_64.zip -NoDesktop
```

**Options**, as environment variables before the `irm` line, or as parameters when you run the file:

| Variable | Parameter | What it does |
|---|---|---|
| `TESSERA_NO_DESKTOP=1` | `-NoDesktop` | Leaves out the desktop app |
| `TESSERA_VERSION` | `-Version v0.3.0` | Installs this release instead of the latest |
| `TESSERA_DIR` | `-Dir` | Installs into this folder |
| `TESSERA_ZIP` | `-Zip` | Installs from this release zip |
| `TESSERA_REPO_URL`, `TESSERA_TOKEN` | `-Repo`, `-Token` | Another server than GitHub, and a read-only token for it |
| `TESSERA_YES=1` | `-Yes` | Answers every question with yes |
| `TESSERA_SOURCE=1` | `-Source` | Builds with cargo. Needs Rust from <https://rustup.rs> with the Visual Studio C++ build tools. |

### Updates

Press **Update** in **Settings → Updates** ([UPDATES.md](UPDATES.md)). The app fetches the published setup, runs it
only if the project signed that release and the file is the one listed in it, and opens again. Nothing else can make
the app install anything, a server neither.

Running a newer installer yourself does the same. It stops the server and this computer's machine in good order
(chats that were working carry on), replaces them and starts them again. It also offers to update Guard. Stop agent
work here before you approve that.

**Apps before 0.3.0 can't update themselves.** Install the setup once by hand, or let your server offer it to them,
under their **Settings → Help & tour**:

```text
tessera updates add tessera-desktop-windows-x86_64-setup.exe --platform windows-x86_64-desktop --version 0.3.0
```

Such an app asks first. It proves only that it got the bytes the server offered, not who made them.

### Uninstall

**The desktop app:** in Windows, Settings → Apps → Installed apps → Tessera → Uninstall. It stops the server and
this computer's machine, takes them out of the programs Windows starts at sign-in, and removes the app. It asks
whether to remove Guard too, with **No** selected: Guard is shared by every Tessera on the PC. **Your chats, keys
and settings stay** in `%APPDATA%\tessera`.

**The PowerShell install:**

```powershell
tessera service uninstall; tessera node service uninstall
Remove-Item -Recurse "$env:LOCALAPPDATA\Programs\Tessera"
```

Then take that folder out of your PATH (Settings → System → About → Advanced system settings → Environment
Variables).

**Only if you want your chats and keys gone for good**, delete `%APPDATA%\tessera` as well.

Did you install both ways? Updating or removing one leaves the other's startup entries alone.

## Commands the agent runs

**There is no command sandbox on Windows yet.** On Linux the agent's commands run in a sandbox in which Tessera's
keys, chats and settings don't exist. On Windows they run with your account's rights: a command can read Tessera's
settings and keys, and everything else your account can. Tessera says so in **Settings → Privacy & safety** and in
`tessera setup`.

That is why on a Windows server new chats start in **Ask me** until you choose something else. Every command and
every change to a file waits for you. A yes to a command counts once, also in a YOLO chat and for Claude Code.
Changes to a file can be allowed for the whole chat. Settings → Privacy & safety changes it for all your devices:
with **What commands can reach** on **Off**, commands ask only as the chat's mode says. A stricter
`agent.permission` in `config.toml` stays.

**To have the sandbox**, run the Tessera server on a Linux computer (a small virtual machine is enough) and use
Windows as a machine.

What holds here all the same:

- A saved password reaches a command only when the command names it, and its value is taken out of the output the
  model reads. It isn't taken out of screenshots: keep passwords off the screen while agents look.
- Risky commands ask first, Windows ones too: deleting folders, changing the registry, services, scheduled tasks,
  the firewall or Defender. Catastrophic ones are refused.
- A command and everything it starts is one Windows job and is stopped as a whole. Nothing it starts can leave that
  job, and a command that can't be put in one isn't run. When a command ends, whatever it left running ends with it.
  (On Linux that may go on.)

**Which shell.** Models know bash best, so commands run in **Git Bash** when Git for Windows is installed
(<https://git-scm.com>, recommended). Without it they run in PowerShell 7, else in Windows PowerShell 5.1, which is
part of Windows, else in cmd. The agent is told which one it has. To choose yourself, set `TESSERA_SHELL` to the
full path of bash.exe, pwsh.exe, powershell.exe or cmd.exe and restart Tessera. Claude Code uses Git Bash too, else
PowerShell. Tessera finds Git from `git.exe` on the PATH and in the usual folders, and tells Claude Code
(`CLAUDE_CODE_GIT_BASH_PATH`) unless you set that yourself.

In an account that never used PowerShell, Windows PowerShell needs about 20 seconds to find a command, and again for
the next one, until it had the time to write down where its commands are. Tessera gives it that time in the
background, in the first minutes after the server or a machine starts. Everyday commands are quick from the start.

## Tessera Guard

Guard is a small Windows service that keeps your **Stop** where your own programs, an agent's among them, can't undo
it without your approval. Every program an AI starts on this PC needs it, the server's own chats and Claude Code
included. So does desktop control.

**Install it once**, with an administrator's approval: with the installer's question, with **Allow** in the app
where it is needed, with **Install Tessera Guard** (Settings → Devices → this computer → Access), or with
`tessera guard install`. Do it before you give agents Full access or desktop control. They can't have those before,
so no agent's program can have changed the Tessera you approve.

**What it does**

- **Stop ends everything Tessera started for agents here**, whatever those programs do. Anyone signed in may stop.
- **Only you can resume.** Resume asks for an administrator in Windows' own prompt. Approve it only when you pressed
  Resume yourself.
- **Nothing runs without it.** Without Guard no command and no desktop action runs. When it is installed but doesn't
  answer, or hasn't taken this PC's machine in yet, nothing an agent asks for runs there, file actions neither, and
  what was running is ended.
- **It vouches for this PC.** Before every action your server sends through the machine, it asks for Guard's signed
  word that this computer isn't stopped.

**What it needs.** User Account Control has to be on, with its prompt on the secure desktop. If your account is an
administrator, set it to **Always notify** (Control Panel → User Accounts → Change User Account Control settings).
At Windows' default level some of Windows' own programs get administrator rights without asking, and other programs
can use them to approve themselves. Tessera never changes this for you. It says so when it isn't set, and refuses
commands and desktop control until it is.

**What it can't do**

- Microsoft doesn't treat User Account Control as a security boundary. Guard makes undoing your Stop take your
  approval. It doesn't make it impossible for every program on earth.
- A program that already runs as administrator, such as a window you left open, could resume. Close those.
- Programs an agent starts some other way than through Tessera run on as your own after a Stop: through the screen
  with Explorer or its Run box, with Task Scheduler, or with WMI. Guard can't tell them from yours. Closing that
  takes commands that run as a separate, more limited account, which isn't built yet.
- Between Stops the machine runs as you, so a program of yours could change what it does. Guard still ends it when
  you stop, and your server still asks Guard before each action.

**Remove it** with `tessera guard uninstall`. Windows asks again. Stopping, updating or removing Guard ends the
machine. After a stop or an update the machine starts again by itself. One Guard serves the whole computer.

The details: [How Stop and Guard work inside](#how-stop-and-guard-work-inside).

## Running in the background

`tessera setup` offers it, or:

```powershell
tessera service install     # starts now and whenever you sign in to Windows
tessera service status      # running? where's the log?
tessera service uninstall   # stops it and removes it; your data stays
```

It is a startup program of your own account, not a Windows service. It needs no administrator rights and runs while
you are signed in. Task Manager → Startup apps shows it as "tessera-service" and can turn it off. In the desktop
app, **Start Tessera here** sets it up the same way when **Keep Tessera running** is ticked. Without the tick, the
server runs until the PC restarts: it is still started again after a crash, but it doesn't keep the PC awake. You
can change it later under **Settings → Devices →** this computer. Tessera restarts once for that, and chats that
were working carry on.

- **It restarts by itself.** If Tessera stops with an error, it starts again after 5 seconds. After 5 failures
  within 2 minutes it waits 10 minutes before the next try, and so on. The log says why each time.
- **A stuck server is restarted too.** A watchdog in the server notices when it stops answering, writes down what it
  was doing (in the `stalls` folder next to your data), and ends it after 3 minutes, so that it starts again. The
  programs the server runs, such as the browser for web views and cloudflared, end with it.
- **The PC stays awake while it is plugged in,** so that your devices can reach it. The screen still turns off. On
  battery Windows sleeps as usual, and closing a laptop's lid or choosing Sleep still puts it to sleep. Some laptops
  with "Modern Standby" may sleep when the screen turns off. Then set "When plugged in, put my device to sleep
  after" to Never (Settings → System → Power). To let Windows sleep as usual, add `keep_awake = false` under
  `[server]` in `config.toml` and restart Tessera.
- **Only while you're signed in.** After a restart Tessera is back once you sign in. You can lock the PC right away.
  For restarts after Windows updates, turn on Settings → Accounts → Sign-in options → "Use my sign-in info to
  automatically finish setting up after an update". Windows then signs you in, locked, and Tessera starts. [Why not
  before sign-in?](#why-it-doesnt-start-before-sign-in)

Stopping asks the server to stop in good order, so chats that were working carry on when it starts again.

## Network, firewall and remote access

By default the server listens on this PC only (`127.0.0.1`). Nothing on your network can reach it, and Windows'
firewall never asks about it. Together with remote access through Cloudflare this is the safest setup: your phone
reaches Tessera through the encrypted tunnel, at home and away, and nothing listens on your network.

**At home without a tunnel:** Settings → Devices → **Add…** → **Connect an app** → **Let other devices in**. (The
switch for it is **Allow other devices on the network** under Settings → Connection.) Tessera keeps running. Windows
asks once whether `tessera.exe` may use the network. Tick **Private networks** only and choose **Allow**. It may
want an administrator's password.

- Windows treats new Wi-Fi networks as Public, where its firewall keeps devices out. Set yours to Private: Settings
  → Network & internet → your network → Network profile type.
- You chose Cancel? "Allow an app through Windows Firewall" → Change settings → tick Private for tessera.exe.
- Devices still have to pair, and everything stays end-to-end encrypted.

**From anywhere:** Settings → Connection → **Set up remote access** works as on Linux. [Reach Tessera from
anywhere](REMOTE_ACCESS.md) explains the account, the domain and the token. On Windows:

- Tessera downloads `cloudflared.exe` from Cloudflare's official GitHub release, checks it against the SHA-256
  published with it, refuses a file that doesn't match, and keeps it in your data folder. One you installed yourself
  is used when Tessera has none of its own. If the file goes missing, the next start downloads and checks it again.
- It runs without a window, is started again if it stops, and ends with the server, even after a crash.
- It only connects out, to Cloudflare on port 7844 (TCP and UDP). There is no firewall question and nothing to open
  on your router. Some other security programs block it. Settings → Connection then says that the tunnel can't reach
  Cloudflare.

## This PC as a machine

`tessera node` works on Windows, so agents on another server can use this PC. How to turn it on, who may use it and
how it asks: [MACHINES.md](MACHINES.md). What is different here:

| Preset | On Windows |
|---|---|
| **Look only** | As on Linux: agents read the folders you choose |
| **Work in folders** | Agents read and change files in the folders you choose. **No commands.** |
| **Full access** | Files in your home folder, web views, and commands. **Commands run without a sandbox** and reach everything your account can, passwords and keys included. This is close to giving the agent your account. |
| **Desktop control** | Full access, plus your screens, mouse and keyboard while you're signed in. Commands run as with Full access, **without a sandbox** |

**File actions** check every path. Tessera's own data is never read or changed, nor its program folder changed.
Other programs' keys (the Windows credential store and DPAPI keys, browser profiles, `.ssh`, cloud sign-ins …) stay
out of reach unless you allow that very folder. Startup locations (the Startup folder, PowerShell profiles) can be
read but never changed. **Commands aren't held to any of this.** Paths can be written `C:\Users\you\projects`,
`C:/Users/you/projects` or `~\projects`.

**Keep it on** with `tessera node service install`, a startup program like the server's.

### Desktop control

Agents can take screenshots of your screens and use your mouse and keyboard (click, drag, scroll, type, shortcuts),
in the session you're signed in to, as you would. Turn it on in the desktop app on this PC (Settings → Devices →
this computer) or with `tessera node preset desktop`, and off the same way.

**What Windows keeps apart**, and Tessera doesn't try to get around:

- the secure screen: sign-in, lock screen, administrator prompts, Ctrl+Alt+Delete. Agents can't see or use it.
- programs that run as administrator. Agents can't click or type into them, and ask you to do that step.

**When it is off by itself:** while Tessera runs as administrator, or when Windows won't say at which level it runs,
because such a Tessera could reach administrators' windows too. It works only while you are signed in and the
machine runs in your session. It doesn't work as a Windows service, nor while the session is locked or disconnected.

**When it asks** follows this computer's choice:

- **Every action** asks before each one.
- **Only risky ones** asks before each screenshot, also one taken after acting, and before any use of the mouse or
  keyboard, moving the pointer and scrolling too. There is no **Allow … in this chat** for these.
- **Use the chat's rules** leaves it to the chat. YOLO chats don't ask. Every other chat asks first, once if you
  choose **Allow … in this chat**. Read-only chats may only look. A bot that may only read this computer reads files
  and can't look at the screen.

The card shows exactly what would be typed, Enter and Tab included. In the terminal a long one can be allowed only
once all of it was on the screen.

**One chat at a time** uses the mouse and keyboard. Another waits until a minute after the last action. A chat's
helpers count as other chats, looking takes no turn, and Claude Code's own helpers can't use the screen. If Windows
itself doesn't answer within 10 seconds, the chat says that the action may still be going on. Anything it still
sends is refused where it arrives. Until it has ended and let go of what it held, no desktop action runs on this PC.
One that never ends keeps agents off the screen until Tessera restarts.

**What is kept.** What an agent types and the screenshots it takes are part of the chat: the card shows the text,
the chat keeps both until you delete it, and its model gets them. A private chat keeps nothing. Only this PC's
activity log and the Stop bar leave them out ("type 12 characters", "screenshot"). **So don't have agents type
passwords.** Saved ones reach commands without the model seeing them.

### The Stop bar

A slim bar at the top of your main screen says which chat is doing what through this PC's machine: "“Fix the tests”:
click 640,400". A command shows as "a command", never its text. The bar is there all the time while desktop control
is on, otherwise while agents work here and for a minute after. Nothing an agent asks for runs here before the bar
shows it.

**To stop every agent on this PC, click anywhere on the bar or press its key:** Ctrl+Alt+Esc, or Ctrl+Alt+Pause or
Ctrl+Alt+Shift+S when another program holds it. The key works in any program while this PC is on as a machine.

- Clicks, drags and typing end before their next step. A drag's mouse button is let go at once.
- Commands and web views here are told to end, and so are the chats of a Tessera server on this PC. Its tools don't
  run while stopped. (The bar doesn't list that server's own work. The app does.) This normally takes a second or
  two. Something in the middle of a slow step can take longer, such as writing a large file or a program that
  ignores being stopped, and is reported as such.
- Nothing runs until **you** resume it here: **Resume** on the bar with your own mouse, in the app, or with
  `tessera node resume`. Each asks for your approval in Windows' administrator prompt. It stays stopped across
  restarts and updates, as long as Windows lets Tessera save the Stop ([where it is
  kept](#how-stop-and-guard-work-inside)).
- What was asked for before the Stop does nothing after Resume, whichever server it came from, also for a chat's
  helpers and the bots it asked. Messages that were waiting stay in the queue, also across a restart, and aren't
  sent by themselves, neither by Resume nor by a later message. Send them again, or press **Send now** on one. Every
  chat asks again before it uses the screen, YOLO chats too.

**Agents can't resume it.** A stopped machine does nothing, the bar ignores clicks that programs send, and commands
that would resume or widen the machine are refused. Tessera's own windows (the bar, the app's approvals and
settings) refuse the clicks and keys its agents send.

**Without a working bar and key nothing runs here.** You must always be able to see and stop agents. If Windows
refuses the bar or its key, or the bar stops answering, desktop actions, commands, file actions and web views are
refused, and what was running is ended. Then turn this PC off and on again as a machine, or restart Tessera.

**What Stop can't do:**

- take back what already happened, such as a click Windows already took
- end a program an agent started some other way than through Tessera ([above](#tessera-guard)). Such a program could
  even act as this PC's machine with its key, which your account can read.
- be seen over a full-screen game, the lock screen or Windows' security prompts. The key still works over games.
- stop agents that run commands here some other way than through Tessera

The bar covers a little of the top of the screen. Agents can't click there.

### Web views on this PC

With **Web views here** on, web views can run on this PC, in Edge or Chrome. The browser's profile, temporary files
and downloads belong to Tessera, never to your usual browser, in folders only your account can open. If Tessera
can't set and check that, the browser doesn't start.

**What differs from Linux:** Chromium's sandbox around each page stays on. The browser and its helper start in a
Windows job they can't leave, which also limits their memory, and end on disconnect, when web views are turned off,
or with the machine. No debugging port opens. Where downloads go and whether a page may read files of this PC is
checked as on Linux. **The browser's main process isn't kept to its own folder:** somebody who breaks into it has
your account's access to files. **Show on this PC's screen** doesn't work on Windows yet.

## Web views

The server's own browser is Google Chrome, Microsoft Edge (part of Windows 10 and 11), Brave or Chromium, whichever
it finds first. Tessera drives it through private pipes, never a network port. If none is there, install one from
its maker: unlike the Linux installer, the one for Windows doesn't download a browser. (WebView2, which the desktop
app uses, is not one.)

## Interactive terminal tiles

Terminals work on a Windows server and on a Windows machine, with Windows 10 1809 or newer. They use Windows' own
ConPTY, so there is nothing to install. Tessera opens PowerShell 7 (`pwsh.exe`) if it is on the PATH, then Windows
PowerShell, then cmd. Input and output are UTF-8. The terminal runs as the account that started Tessera and never
asks for more rights.

**Terminals start off, and on Windows they are not sandboxed.** They have your account's full access to files.
**Sandboxed** isn't offered. Turn them on for the server under **Settings → Privacy & safety → What commands can
reach**, and for this PC as a machine under **Settings → Devices →** this computer **→ Apps → My terminal access**,
or with `tessera node scope --terminal full`. No other device and no agent can turn a machine's terminals on.

- Only a paired app can open one, over an end-to-end encrypted connection or on the server itself. It belongs to the
  device that opened it. Models, chats, tools and scheduled tasks can't open or read one.
- Typing and output are not recorded or sent to a model. The record says who opened it, where, when and why it
  ended.
- The shell gets none of the service's secrets in its environment and none of its open handles.
- It starts inside a Windows job. Closing the tile's terminal, signing the device out, turning terminals off,
  pausing the machine or losing its connection ends its programs too.
- **It closes after 8 hours without typing.** Windows can't tell reliably whether a command still runs in
  PowerShell, so Tessera doesn't close it earlier. The other limits are the ones in
  [SECURITY.md](SECURITY.md#terminals).

## Where things are

| What | Where |
|---|---|
| The programs, from the PowerShell install | `%LOCALAPPDATA%\Programs\Tessera` |
| The desktop app, with its own copy of the programs | `%LOCALAPPDATA%\Tessera` (Start menu: Tessera) |
| **Your data and settings** (chats, keys, memory) | `%APPDATA%\tessera` |
| The background service's log | `%APPDATA%\tessera\logs\tessera.log`, a machine's: `tessera-node.log` |
| What a stuck server was doing | `%APPDATA%\tessera\stalls` |
| cloudflared, for remote access | `%APPDATA%\tessera\bin\cloudflared.exe` |
| Guard, with its log `guard.log` | `Program Files\Tessera Guard` |
| The license and the open-source notices | In the desktop app's folder and the release zip: `LICENSE.txt`, `NOTICE.txt`, `THIRD_PARTY_NOTICES.md`, `THIRD_PARTY_LICENSES.txt`. In the app: Settings → Help & tour |

**Who can read your data.** The folder has your user profile's permissions: only your account can open it and, as
always on Windows, administrators and the system. `TESSERA_HOME` puts everything into another folder. Keep that
inside your user folder too (`C:\Users\you\…`). On a second drive such as `D:\`, every account on the PC can usually
read new folders.

**The keys file isn't encrypted with your Windows password** (DPAPI), on purpose. Without a sandbox anything that
runs as you, the agent's commands included, could decrypt it just as well, and an administrator who resets your
password would make you lose every key and pairing. To protect the disk of a PC that could be stolen, turn on
BitLocker or Device encryption (Settings → Privacy & security).

## Troubleshooting

- **`tessera` isn't found:** open a new terminal window, because the PATH reaches only new ones, or run
  `%LOCALAPPDATA%\Programs\Tessera\tessera.exe`.
- **The background service doesn't start:** `tessera service status` names the log, and its end says why. If a
  server you started by hand holds the port: `tessera service install --replace`.
- **After an update the app can't reach its server:** opening the app starts this PC's own server when it isn't
  running. If that fails, the app says why and where the log is, with **Start it again**. The installer notes how
  the server and the machine start at sign-in before it stops them, and puts exactly that back. If that failed or
  the update was cut short, the app finishes it when it opens, or run `tessera service restore-update`.
- **"Start Tessera here" seems stuck:** it shows what it is doing and for how long. A first start can take a minute,
  with a new database and an antivirus looking at new programs. **Stop waiting** doesn't stop the server. Press
  **Try again** a moment later to connect to it. Two servers never run on the same data. If it doesn't start, the
  message names its log. If it stays at "Starting Tessera…" for good, update the app.
- **Devices can't reach a PC that was left on:** Is someone signed in? Did it go to sleep, on battery or with the
  lid closed? `powercfg /requests` shows whether tessera.exe keeps it awake. At home without a tunnel, the network
  must be Private and tessera.exe allowed through the firewall for private networks.
- **Clicking a notification opens nothing:** that works while the app runs. One that is still listed in Windows'
  notification center can't start a closed app.
- **The server stopped answering and came back a few minutes later:** its watchdog restarted it. Please send the
  newest file from the `stalls` folder with a bug report.
- **Windows Firewall asks about cloudflared.exe or Chrome:** it shouldn't, because they only connect out. Choose
  Cancel and please report it.
- **"running scripts is disabled on this system"** when you run install.ps1 as a file: use
  `powershell -ExecutionPolicy Bypass -File .\install.ps1`. That counts for this one run only.
- **Windows blocks the programs:** see [Install](#install).
- **Commands fail with bash syntax errors:** the agent runs in PowerShell or cmd, because Git for Windows isn't
  installed. Install it and restart Tessera, or tell the agent which shell it has.
- **The Stop bar isn't working:** turn this PC off and on again as a machine in the app, or restart Tessera. Nothing
  an agent asks for runs until the bar is back.

## What is tested, and what is not

Before a release is published, a robot installs and uses it on a real Windows: one of GitHub's computers, with
Windows Server 2022 and the Windows PowerShell that comes with it. The same run can be started by hand, also on
Windows Server 2025 with PowerShell 7 and on Windows 11 with an ARM processor. The robot does what a person would do,
in an ordinary account whose name has a space and letters outside ASCII
([TESTING.md](TESTING.md#tessera-on-a-real-windows)).

| Tried there | Not tried on a real Windows |
|---|---|
| The setup, also over version 0.2.0, and the PowerShell installer | Windows 10, and Windows 11 on an Intel or AMD processor |
| The server, its data folder's rights, the background service, starting at sign-in | A PC that sleeps, a laptop's battery, a folder moved to OneDrive |
| The app's first start, a first chat (with a stand-in for the AI), closing and opening again | Whiteboards, notifications |
| No command without Guard, the offer to allow it, and commands once it is installed | The administrator's question itself: Guard's Install and Resume |
| Signing in to Claude in the app, an answer and a command with it (with a stand-in for Claude Code) | Claude Code itself: its installer, a real account, its own commands |
| What agents run, with Git Bash and with PowerShell; a terminal; a page in a web view | This PC as a machine: `tessera node`, desktop control, the Stop bar and its key, Stop kept across restarts |
| Dictation and a spoken conversation, with a recording in the microphone's place (in the run by hand) | A real microphone and loudspeaker |
| Updates: a good one, one that fails, one signed by somebody else | Smart App Control and SmartScreen, which judge downloads |
| Uninstalling, with your data kept | Remote access |

What isn't tried there was built for Windows and checked on Linux. That doesn't prove that it behaves on Windows. If
something is wrong, please report it.

## How Stop and Guard work inside

**Guard's own place.** Guard is the service `TesseraGuard`. It runs from a copy of Tessera in
`Program Files\Tessera Guard` that only administrators can change, and keeps the Stop in a registry key only it and
administrators can change. Programs reach it through a local pipe. A Stop also reaches it when that pipe is crowded,
through a counter anyone signed in may raise, under a name chosen afresh each time Guard starts.

**What it ends.** Guard takes this PC's machine in when it starts, and every program Tessera starts for agents here,
the server's own too, before it runs. They can't leave its job. On a Stop, Guard gives the machine two seconds to
let go of keys and buttons, then ends it with everything it started. Resuming within those seconds doesn't save what
was running. If the machine ends for any other reason, whatever it started ends too. The machine starts again by
itself, stopped.

**Keys and buttons** that were held down are let go in your session right after, by a small program of Guard's own
that runs there as you. If it fails or hangs, it is ended and `guard.log` says so. The machine also lets go of what
it wrote down when it starts again. New input isn't held back until that has finished.

**The server and Guard.** Your server remembers Guard's key when this machine first reports it. So pair a machine
yourself, before you give agents anything on it. From then on a program that takes the machine's place with its key,
which your account can read, gets nothing new to do once Guard has your Stop. What it was already doing goes on if
it was started outside Tessera. A machine that reports another Guard key later, after a reinstall, gets nothing to
do until you remove it in Settings → Devices and add it again. A server from before Guard doesn't ask: this PC still
refuses everything while stopped, but such a server can't tell that a program took the machine's place. Update it.

**Where a Stop is kept**

- **With Guard,** its own record counts: the registry value or, if Windows refuses that, a file in its protected
  folder. If neither takes it, the Stop holds in Guard's memory until Guard or the PC restarts. Guard tries again
  each second and its log says so. Meanwhile your server refuses this machine, because Guard vouches for nothing it
  hasn't saved.
- **If Guard finds its record missing or unreadable** when it starts, it starts stopped, with a new signing key.
  Your server then refuses this machine until you remove it and add it again.
- **The machine keeps copies in your account** (`stop.json`, a file next to it, and the registry). They stop this PC
  until Guard has the Stop, and none of them can undo it.
- **Without Guard,** when only file actions and web views are possible, those copies are the record. A Stop holds if
  any of them took it, and one that can't be read counts as stopped. If none takes it, it holds in memory alone, and
  Tessera tries again each second. Until then only Resume on the bar itself undoes it. If the bar can't be used,
  turn this PC off and on again as a machine. Like a restart, that drops a Stop that was never saved, and the log
  says so.
- **A Resume that can't be saved** resumes nothing. Press it again. With Guard it counts as a new Stop, because
  Windows may have kept part of it.
- **Over Remote Desktop** Windows may take your clicks for a program's. Then Resume on the bar may not work, and the
  app or `tessera node resume` does it for a saved Stop.

**Clicks on Tessera's own windows** are checked twice: right before each click and every few keys, and again where
the input arrives, because a window can move in between. Windows can quietly take that second check away, so each
action first looks whether it still works and sets it up again if not. If it can't be set up, nothing runs.

**Queued messages** each keep the mark of when they were sent. A newer message can't bring older ones along.

## Why it doesn't start before sign-in

A startup program isn't a service that runs before anyone signs in. For a PC that is always on, someone has to sign
in after each restart. Locking it afterwards is fine. Tessera doesn't turn on automatic sign-in, switch accounts,
copy keys, raise its rights, open the firewall or turn off Windows' protections to get around that.

The other ways each cost something:

- A scheduled task without a password (S4U) [has no access to the network or to encrypted
  files](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/ne-taskschd-task_logon_type), as Microsoft
  documents. A server needs both.
- A scheduled task that runs in your session needs you to sign in too.
- A scheduled task with your password means that you hand it over. Tessera doesn't ask for or keep your Windows
  password.
- Running as SYSTEM would give the agents rights over the whole PC.
- A service account of its own would need its own data, keys and access to folders. It isn't your server any more.

A service with few rights may come later, when it has been tried on a real Windows.
