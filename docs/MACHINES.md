# Machines: let agents use your other computers

Your Tessera server runs the agents. A **machine** is another computer of yours that you let them use: a desktop
with a fast processor for builds and tests, a laptop with the files you need, a small server. Once it is on, an
agent in a chat can run commands there and read or change files, within what you allowed on that computer. It
doesn't matter where you started the chat: on your phone, your desktop or in the terminal.

This page is for whoever turns a computer on for agents and decides what they may do there.

```
  phone ───┐                                   ┌── desktop (machine "Desktop")
           ├── end-to-end encrypted ── server ─┤   runs `tessera node`:
  laptop ──┘                                   │   "Work in folders", ~/code
                                               └── (the server's own computer:
                                                   agents use it as usual)
```

Three things to know first:

- **Only that computer can turn itself on or allow more.** Your server and your other devices can only take away:
  pause it, turn agent access off, sign it out.
- **It needs no open port.** The computer connects *out* to your server as one of your paired devices, end-to-end
  encrypted, and works wherever your server can be reached.
- **Phones are never machines.** They can use machines.

## On this page

- [Add a computer](#add-a-computer)
- [What agents may do](#what-agents-may-do): the presets, when it asks, which chats and bots may use it
- [Pause, stop, turn off](#pause-stop-turn-off)
- [Web views here](#web-views-here)
- [A terminal for yourself](#a-terminal-for-yourself)
- [Administrator commands](#administrator-commands)
- [Desktop control](#desktop-control)
- [Always out of reach](#always-out-of-reach)
- [Commands on a machine](#commands-on-a-machine), also on [Windows](#on-windows) and [macOS](#on-macos)
- [How agents use it](#how-agents-use-it)
- [Keep it on, and new versions](#keep-it-on-and-new-versions)
- [What is logged](#what-is-logged)
- [What the server can and can't do](#what-the-server-can-and-cant-do)
- [Limits](#limits)
- [Command reference](#command-reference)
- [Pairing and logins in detail](#pairing-and-logins-in-detail)

## Add a computer

Go to **Settings → Devices → Add… → Let agents use a computer**.

**The computer the desktop app runs on:** **Choose access** next to *This computer*, then pick what agents may do
there.

**Another computer:** choose Linux, macOS or Windows. The panel shows the command that installs Tessera, for a
computer that doesn't have it yet, and a private pairing command. Run that one in the other computer's terminal:

```bash
tessera node enable 'tessera://pair?…'
```

It pairs that computer with your server, for the machine only. It asks for a name and what agents may do there, and
offers to keep it on in the background. The new machine then shows up in the list by itself. The command holds a
one-time code that works once, for ten minutes, so run it only on that computer. **New command** makes a fresh one.

**A computer that is already paired in its terminal** (`tessera connect …`) only needs `tessera node enable`.

### Where to find it afterwards

**Settings → Devices** has one entry for each computer, phone and browser, the same on all your devices. A
computer's entry holds everything on it: the Tessera app, the terminal (`tessera`) and the machine, each sign-in
with its own **Sign out**, what agents may do there, who can use it and what they did lately. In the desktop app the
entry of the computer you are on comes first and has the controls, in the tabs **Access**, **Permissions**, **Apps**
and **More**.

**Names.** You can rename an entry from any of your devices. The name that agents and approval cards use ("on
Desktop: …") changes only on that computer: with **Rename** in its own entry in the desktop app, which gives it one
name everywhere, or with `tessera node name "New name"`. When the two differ, the entry says what agents call it.

## What agents may do

You choose it on the computer itself: in its entry under **Access**, or with `tessera node preset`.

| Preset | What it allows |
|---|---|
| **Off** | Agents can't use this computer. |
| **Look only** | Agents can read the folders you choose, and change nothing. |
| **Work in folders** | Agents can read and change files in the folders you choose. On Linux they can also run commands. Commands change only those folders, but they can *read* other files your account can read, except the [protected passwords and keys](#always-out-of-reach). **The folder list does not hide your other files from commands.** |
| **Full access** | Agents can read and change everything in your home folder, run commands and open web views here. Startup files, passwords and keys stay protected. On Windows, which has no command sandbox, commands reach everything your account can, passwords and keys included. |
| **Desktop control** | Full access, plus your desktop. On Linux, commands get your desktop session and may change startup and window manager settings. On Windows, agents see your screens and use the mouse and keyboard, and [commands run as with Full access](#on-windows). This is close to giving the agent your account. |

What works where:

| | Linux | Windows | macOS |
|---|---|---|---|
| Look only | Yes | Yes | Yes |
| Work in folders | Files and commands | Files | Files |
| Full access | Yes | Yes, commands without a sandbox | Not offered |
| Desktop control | Yes | Yes, commands without a sandbox | Not offered |
| Web views here | Yes | Yes | Yes, with less protection ([more](#what-keeps-them-safe)) |
| A terminal for yourself | Sandboxed or full | Full | Full |
| Administrator commands | Yes | No | No |

- **Linux without a working sandbox** runs no commands. Files work as usual, and the app and the terminal say why
  commands don't.
- **Windows needs Tessera Guard** before commands or desktop input can run: a small service that an administrator
  approves once (**Install Tessera Guard** under **Access**). The Stop bar and its key are part of that permission,
  not an extra. [WINDOWS.md](WINDOWS.md) has the exact requirements, the approval rules and the limits.
- **Whether Desktop control is offered depends on that computer**, not on the server. A server on Linux can use the
  screen of a Windows computer, and the other way around.

**Choosing more asks first**, in plain words. Choosing less applies within a second, also to what is running: an
action the narrower settings no longer allow is stopped. Switching presets never makes the computer ask less often,
and Desktop control always starts at **Every action**.

**Your own mix.** Under **Permissions** you set each folder to read only or read and write (**Advanced folder
rules**), switch commands, web views and desktop control on or off, and choose the **Time limit** for one action.
The entry then says **Custom access**.

### When it asks

**When should this computer ask?**

| Choice | What happens |
|---|---|
| **Every action** (default) | Every action, even a read, waits for your approval in the chat. You can answer from any device. |
| **Only risky ones** | Asked are: commands the safety rules flag (deleting outside the project, pushing, installing, `sudo` and the like), changes to startup files, screenshots, and any use of the mouse or keyboard. Everyday actions just run. |
| **Use the chat's rules** | This computer asks nothing on its own, and each chat's mode decides. YOLO chats don't ask. Read-only chats never change anything. |

The stricter of the two wins: a chat that asks still asks. Catastrophic commands are refused whatever you choose.

### Who can use it

**Any chat** (default), or **Only these bots**. For example a bot "Nightly check" that may use the computer on its
own: in its chats, in the helpers it starts and in its scheduled tasks. Other chats don't even see the computer. If
only a bot you trust is let in and the computer uses the chat's rules, the bot's own mode decides, so it can work
with nobody there to answer. The server checks this before it sends anything, for Tessera's own agent and for Claude
Code chats alike, and the computer checks again.

### What each bot may do

Each bot also has its own choice for each computer, in the bot's settings under **Computers**. So you can give one
bot your desktop and keep another off it.

| Choice | What it means |
|---|---|
| **No access** | The bot can't use that computer. It doesn't even see it. |
| **Read only** | It can read files and list folders the computer allows. No commands, no changes, no web views there. |
| **As allowed** | Whatever the computer allows: its preset and who can use it. |

- **Other and future computers** covers the rest, also computers you turn on later.
- **New bots start with no access** anywhere. A bot made before this setting existed keeps what each computer allows
  until you choose less.
- **It never gives a bot more than the computer allows.** Both have to say yes. The server checks both before it
  sends anything: for the bot's chats, its helpers, its scheduled tasks, its private conversations and its turns in
  channels. A computer's entry in Settings → Devices shows which bots may use it.
- **Your own chats**, the ones that aren't a bot's, are not affected.
- **When a chat asks a bot that may do more on a computer than the chat itself,** you are asked first, also in YOLO.
  What counts is what each may really do there, the computer's own list of who can use it included. So a plain chat,
  or a bot the computer keeps out, asks you before it hands work to a bot the computer lets in.
- **In a channel** each bot acts with its own access when its turn comes. Bots in one channel can hand each other
  work, so mix a limited bot with a trusted one only if that is fine with you.
- **Removing a bot** switches its scheduled tasks off.

### The same in a terminal

On that computer:

```bash
tessera node preset work --folder ~/code         # or: look, full, desktop, off
tessera node preset --ask risky                  # or: every, never (the chat's rules)
tessera node access --bot nightly-check          # who can use it (or --any)
tessera node status                              # everything at a glance (--json for scripts)
```

Your own mix, piece by piece:

```bash
tessera node scope                               # show it
tessera node scope --add-folder ~/Documents      # read only
tessera node scope --add-folder ~/code --write   # read and write
tessera node scope --remove-folder ~/Documents
tessera node scope --commands on|off
tessera node scope --desktop on|off              # desktop control
tessera node scope --webviews on|off             # web views here
tessera node scope --terminal off|sandboxed|full # a terminal for yourself
tessera node scope --timeout 3600                # one hour per action
```

Anything that allows more asks before it applies, and desktop control shows its warning first. `--yes` skips the
question, for scripts. The desktop app runs these same commands on the computer itself, never through the server.

## Pause, stop, turn off

| | Where | What happens | How it comes back |
|---|---|---|---|
| **Pause** | Any of your devices, in the computer's entry | Running actions stop, new ones are refused. | **Resume** on any of your devices. It goes back to exactly what it allowed, never more. |
| **Stop** | That computer: `tessera node stop`, on Windows also the Stop bar and its key | Every agent there is told to end, normally within a second or two, and everything new is refused. A Tessera server on that computer ends its chats' turns too and runs no tools. | Only there: **Resume** on the Stop bar or in the app, or `tessera node resume`. Tessera refuses that command from agents. |
| **Turn off agent access** | Any of your devices | Running actions stop, and the machine turns itself off. The computer stays paired. | Only there: in the app, or with `tessera node enable` |
| **Sign out** | Any of your devices, for one of that computer's sign-ins | It is disconnected. When the machine connects through that sign-in, the question says so: agents then can't use the computer either. | Pair it again, and turn agent access on again there |
| **Off**, or `tessera node disable` | That computer | Running actions are ended at once, and the background service is removed. | There |

Nothing that was asked for before a Stop runs after it, also not after Resume, and chats ask again before they use
that computer's screen. This needs a server that is up to date.

**The Stop key on Windows** is Ctrl+Alt+Esc. When another program has taken it, it is Ctrl+Alt+Pause or
Ctrl+Alt+Shift+S.

**Stop on Windows is not a sandbox.** It ends what Tessera started and blocks new actions until you approve Resume.
Programs started through Explorer or its Run box, Task Scheduler or WMI can run as your own programs and survive it.
Windows' administrator question (UAC) is not a security boundary. Guard doesn't change that, and it doesn't protect
against a program that already has administrator rights.

## Web views here

With **Web views here** on, chats and bots that may use the computer can open web views whose browser runs on it.
**Those pages can reach that computer's local network and its services on localhost.** It is part of Full access and
Desktop control, a switch with Work in folders, and never there with Look only. The computer needs Chromium or
Google Chrome, on Windows Microsoft Edge or Google Chrome.

**Where a web view runs** is decided when it is made: on the computer you are using the chat on, when web views are
on there and the chat may use it, otherwise on the server. It keeps that place. Your phone shows a desktop's web
view through the server, and a web view made on the phone runs on the server. The tile says "on Desktop". If that
computer goes offline, the tile says so and offers to open the page on the server instead. Sites you signed in to
stay on the computer you signed in on.

How to use a web view, and what it can't do: [Web views](WEB_VIEWS.md).

### What keeps them safe

- **The browser is Tessera's own**, never your browser or its sign-ins. Its profile, with cookies and site storage
  as in any Chrome, and its downloads are in Tessera's data folder on that computer. It gets nothing of your desktop
  session: no display, clipboard, keyring or session bus.
- **On Linux** it runs in a Landlock sandbox. It can read the system and write only its own folder, and your home
  folder is out of its reach. Chromium's own sandbox stays on, and it listens on no port.
- **On Windows** the sandbox around each page (Chromium's own) stays on. A Windows job ends the browser and its
  helper when the program that started them ends. Its profile, temporary files and downloads are private to Tessera.
  **Its main process has no file sandbox:** somebody who breaks into it has your account's access to files.
- **On macOS** it has no file sandbox either, and no memory limit.
- **The server drives it only through that computer's encrypted connection**, and the computer passes on only a
  fixed list of browser commands. Pages open only at web addresses. There are no local files, no extensions and no
  other browser settings.
- **Files for an upload field.** The ones you choose come from the device in your hand (up to 8 files, 200 MB
  together) and are copied into this browser's private folder. An agent can upload too, up to 8 files and 16 MB,
  only from the folders it may read there, and that [asks first](WEB_VIEWS.md#what-agents-can-do-in-a-page). A page
  can't ask for a path on this computer. The choice ends when the page moves on, and Stop, pause and turning off end
  it too.
- **Who can use the computer** applies to its web views too, and what an agent does in one is in that computer's
  log.
- **It doesn't grow without end.** At most 8 tabs. The browser stops after 10 minutes without use, when the computer
  is paused, turned off or loses its connection, and when it uses more than a quarter of the computer's memory (at
  least 1 GB, at most 8 GB, memory shared by its processes counted once). Before that, or when the computer runs
  short of memory, the page nobody looked at for longest closes first. It opens again at its last address when it is
  used. After a stop for memory the pages on screen open again by themselves, and the agent is told with its next
  step that what was typed into forms is gone.

### Show a page on that computer's screen

Some sites want proof that you are a person before you sign in, and a web view can't always give it. In the tile's
menu, **More → Show on Desktop's screen** (with that computer's name) opens the page in a normal browser window
there, with the same sign-ins. Finish the check, then close the window or press **Back to the tile**, and the web
view goes on with what you did.

- Only you can do this, from your devices. Agents can't.
- It works on Linux only, while web views are on there and someone is signed in to its desktop.
- The window is an ordinary browser nobody drives, with no automation of any kind. It has the same file sandbox, and
  it gets the display but no keyring or session bus. The other web views there wait while it is open.
- Sign-ins that a site keeps only until the browser closes ("remember me" off) may be gone afterwards.
- Stop, pause, turning off and a lost connection cancel it, also while the window is still opening.

## A terminal for yourself

This is separate from what agents may do. Your own paired devices can open a terminal on this computer: **New → More
→ Terminal** in the Tessera app. Agents, chats and bots never can, and a web browser can't either. It is off until
you turn it on, on this computer only: **Apps → My terminal access** in its entry, or
`tessera node scope --terminal off|sandboxed|full`.

**Turning it on trusts your Tessera server with this account.** This computer can't check for itself which of your
devices asks for a terminal. It takes the server's word. With full access that is everything this account can do,
and sandboxed it is less. Your devices get a notification whenever terminals are turned on or given more, here or on
the server.

It is a command line as your account, starting in your home folder.

- **Sandboxed** (Linux 6.2 or newer): Tessera's own files on this computer, with its login to your server, and the
  control sockets of your desktop session are hidden. Tessera's program, your startup files (shell, login services,
  autostart, window manager) and git's settings can be read but not changed, so nothing can be left there to run
  outside the sandbox at your next login. Directly in the folders that hold them (your home folder itself,
  `~/.config`, `~/.local`, `~/.local/share` and the folder with Tessera's program, such as `~/.local/bin`) you can
  change what is there, but not add, remove or rename anything. Inside your other folders everything works as usual.
  **Other programs' keys and sign-ins, such as `~/.ssh`, stay within reach:** it is your own command line. Your SSH
  agent stays usable too. It signs for you but can't hand out your keys.
- **Full access**: everything your account can do here. On Windows and macOS this is the only choice besides Off.

The rules are the server's ([SECURITY.md](SECURITY.md#terminals)): only the device that opened a terminal sees it
and types in it. With nothing running it closes after 30 minutes without typing, and 10 minutes after its tile was
closed or its device went away. While a program runs in it, it stays. It also closes when that device is signed out,
and when this computer is paused, turned off, loses its server or the setting changes. A program that doesn't read
what you type holds up only its own terminal, and past 1 MB waiting the terminal takes no more. This computer's log
records who opened one and when, never what was typed or shown.

Windows needs version 10 (1809) or newer for terminals. Which shell it opens and how its programs end:
[WINDOWS.md](WINDOWS.md#interactive-terminal-tiles).

## Administrator commands

Off by default, only on Linux, and switchable only on this computer: **Permissions → Agent administrator commands**,
or `tessera node admin on`. Commands have to be on (Work in folders, Full access or Desktop control).

**It lets agents use `sudo` here.** Normally an agent's command runs in Tessera's sandbox, where `sudo` can't work,
because nothing in the sandbox can gain rights. With this on, an agent may ask to run one command *as
administrator*. That command runs **outside the sandbox**, as you, and has to call `sudo` itself to do something as
root. With `sudo` it can change system files, services, other accounts, installed programs, and Tessera's own
settings here. Turn it on for work you want done that way (a driver, packages, restarting a system service), and off
again when you're done.

| Choice | What happens |
|---|---|
| **Off** (default) | Commands stay in the sandbox. |
| **Ask each time** | Every administrator command waits for your approval in the chat and shows the exact command, whatever the chat's mode, YOLO included. The computer itself refuses one that wasn't approved. **Allow … in this chat** on such a card covers only that exact command, in that folder, in that chat. |
| **As the chat says** | Administrator commands follow this computer's own choice of when to ask and each chat's mode. **In a YOLO chat they run without asking.** Choose this only if you would run those commands yourself unread. |

**`sudo`'s password.** Most accounts need one. Save it on this computer: **Save password** in the same place, or
`tessera node admin password`. Tessera checks it with `sudo` first and keeps it in its own settings folder here,
readable by your account only, hidden from sandboxed commands and refused to file actions. **It is never sent
anywhere:** not to the server, not to a model, not to another device.

When an administrator command runs, its shell first hands the password to `sudo -S -v` on a private pipe, which is
closed before your command starts. So the command's own `sudo` calls find it already accepted, and `sudo -k` forgets
that when the command ends. The command gets no copy in its environment or arguments, and the password is taken out
of whatever it prints. If your `sudo` needs no password (your own `sudoers` rule), nothing is saved. **Forget**, or
`tessera node admin forget`, removes it.

**It can be taken back at once.** Switching it off here, and pausing the computer or turning agent access off from
any device, stops running administrator commands immediately. Each one is in this computer's log as "run as
administrator", with the chat, the bot and the exact command.

**What it can't protect.** An administrator command is root. It could read the saved password or change Tessera's
settings on this computer. That is why each one asks you first by default. And because this computer takes the
server's word that you approved ([below](#what-the-server-can-and-cant-do)), turning this on trusts your Tessera
server with root here.

## Desktop control

**This is close to giving the agent your account.** It is off by default, and only the computer itself can turn it
on, after a plain warning.

On **Windows** agents get the screens, mouse and keyboard of your signed-in session. Startup locations stay
protected. See [WINDOWS.md](WINDOWS.md). On **Linux** two things change.

**Startup files and folders can be changed:** shell startup files, autostart, systemd user units, window manager
settings and the rest of the [list below](#always-out-of-reach). Each one is backed up before it changes, by a file
action or by a command. The computer keeps a copy of every startup file's last content, in its own data folder and
readable by your account only, and records each one that an agent changed, added or deleted. Put one back under
**More → Startup files changed by agents**, or in the terminal:

```bash
tessera node restore        # what agents changed, numbered
tessera node restore 12     # put that file back as it was before
```

Putting back is recorded too, so it can be undone the same way. A change you make yourself is never taken for an
agent's.

**Commands get your desktop session:** `WAYLAND_DISPLAY`, `DISPLAY`, the sockets of window managers such as
Hyprland, sway, i3 and niri, the session bus, and what they need in your runtime folder. So `hyprctl reload`,
`notify-send`, `gsettings`, `systemctl --user` and the like work. Nothing else in the runtime folder is visible.

- **How the session is found.** It is looked up each time a command starts, because a background service often
  starts before your desktop or outlives it. First comes the machine's own environment, when it has a display. Then
  what your desktop handed to your user services at login (`systemctl --user show-environment`: Hyprland, Plasma and
  GNOME do this, others with `dbus-update-activation-environment --systemd --all` in their startup). Then a
  compositor or desktop shell of yours that is running. Wayland and X11 both work, and `tessera node status` says
  which session commands would get.
- **The session bus goes through a filter** (`xdg-dbus-proxy`, which comes with Flatpak on most distributions).
  Commands can talk to notifications, settings, the window manager and shell, user services, media players and input
  methods, **not to your keyring or wallet**, where your passwords are. Without `xdg-dbus-proxy` commands get no
  session bus. The rest still works.

**What it can't prevent.** Programs started *through your desktop* run as you, outside Tessera's sandbox: with
`hyprctl dispatch exec`, `systemd-run --user`, a user service, or a new autostart entry at your next login. Such a
program sees everything you can: your folders with keys, your passwords, Tessera's own files, and this computer's
own settings, which it could widen (more folders, no questions). That is why desktop control is off by default,
starts at **Every action**, and is logged and backed up. Commands themselves still don't see your keys or Tessera's
files. What they start through your desktop does.

## Always out of reach

Whatever you allow, apart from the exceptions named here and commands on Windows, which nothing confines:

| What | Which | Exception |
|---|---|---|
| **Tessera's own data and settings** on that computer | Its login, settings, log and backups, the desktop app's saved servers, and a server's data if one runs there too. File actions refuse them, commands don't see them. | None |
| **The Tessera program** itself | It can't be changed. | None |
| **Folders with keys and sign-ins** | `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.password-store`, `~/.config/gh`, browser profiles, keyrings and similar | You allow that folder itself, for example `~/.ssh` read-only so that `git` over SSH works |
| **Single files with keys** in your home folder | `~/.netrc`, `~/.git-credentials`, `~/.pgpass`, `~/.npmrc`, `~/.pypirc`, `~/.Xauthority`, cargo's token. File actions refuse them, commands read them as empty. | None |
| **Android signing keys** made by Tessera's build scripts | `~/.local/share/tessera-toolchain/android-user` with the keystore and its password file, and the same folder under `TESSERA_TOOLCHAIN` | None |
| **Files that run programs later**, outside any sandbox | Shell startup files (`~/.bashrc`, `~/.profile`, `~/.zshrc` …), `~/.config/systemd`, `~/.config/autostart`, `~/.config/environment.d`, window manager and session settings (`~/.config/hypr`, `i3`, `sway`, `niri`, `river`, `labwc`, `uwsm`, `waybar`, `fish` and others), Podman's services, desktop extensions, the sound servers' settings | Desktop control on Linux |

- **Git's own settings** (`~/.gitconfig`, `~/.config/git`) can be changed by a file action, which counts as a risky
  one, but not by a command.
- **New startup files can't appear either.** With your home folder allowed, commands can change everything inside
  its folders but can't add entries to the home folder itself. Create a new folder there with a file action, then
  work inside it.
- **Full access is not a guarantee.** It protects startup files and your keys, but an agent that can change your
  files can also change what other programs run later: a script in `~/.local/bin`, an editor's plugin folder. Choose
  it for agents you trust with your files.

## Commands on a machine

On Linux, commands need the sandbox the server uses for its own commands, with Landlock ABI 3 (Linux 6.2 or newer).
Without it they are refused, not run unconfined, and `tessera node status` says whether this computer qualifies.
Each command:

- runs as you, with the `PATH` of your login shell, in its own process group, with stdin closed and no terminal;
- can **change files only in your read-and-write folders** and in its own private temporary folder (`$TMPDIR`,
  removed afterwards). It can read everything else you can read, but writing elsewhere fails with "Permission
  denied". If a build writes outside the project (`cargo` downloading into `~/.cargo`, for example), allow that
  folder too;
- doesn't see Tessera's data or the folders with keys above, nor, without desktop control, your desktop session
  (D-Bus, `systemctl --user`, tmux, X11, Wayland) or your SSH agent;
- gets your environment without anything that looks like a key (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`,
  `SSH_AUTH_SOCK` …);
- is stopped at once, with everything it started, when the chat stops it, its time limit runs out, or the computer
  is turned off, paused, signed out, given less or loses its connection.

The network is not restricted.

**On an X11 desktop with Linux older than 6.12** a command can still reach the display's socket. It doesn't get the
display's login cookie (`~/.Xauthority` reads as empty), but many X11 desktops, among them those of Debian, Ubuntu
and Linux Mint, let every program of your account in without one. There a command can read the screen and type into
windows. On a Wayland desktop that covers only programs that still use X11. `tessera node status` says so.

**A long command** that is still running after its `timeout` (120 seconds unless the agent chose another, at most 3600)
goes on as a background job of the same chat. Its rules, the Stop and this computer's time limit stay the same. The
agent can read new output, wait for it or have it stopped.

### On Windows

Tessera has no command sandbox on Windows. So a Windows computer runs commands only with the presets **Full access**
and **Desktop control**, and then **nothing confines them**: they have your account's rights and reach everything it
can, passwords and keys included. The description of both says so there. With Look only, Work in folders or your own
folder rules, commands are refused, and agents work with the files of the folders you chose. Each command:

- runs in Git Bash when Git for Windows is installed, else in PowerShell 7, else in Windows PowerShell 5.1, else in
  cmd. Agents see which one (`windows x86_64, shell Git Bash (bash)`);
- runs below normal priority, without a window, with stdin closed and the same rules for its environment;
- is stopped with everything it started (a Windows job) in the same cases as on Linux.

File actions check paths as on Linux. Windows' own places for keys (the Credential Manager's files, DPAPI keys,
browser profiles …) and startup locations (the Startup folder, PowerShell profiles) are out of their reach unless
you allow them. More: [WINDOWS.md](WINDOWS.md).

### On macOS

Agents can read and change files in the folders you choose. Commands don't run there. Full access and Desktop
control are not offered, and nothing is changed through a rule for your whole home folder or in `~/Library`. A Mac
keeps login items and app data there, and its disks ignore upper and lower case, which these checks don't fully
cover yet.

## How agents use it

Agents get a tool called `machines` as soon as a machine exists. With it they list the machines their chat may use
and what each allows, run a command in an allowed folder, and read, list, write or edit files. Paths are the
machine's own (`/home/you/code/app` or `~/code/app`).

- **Approval cards name the computer:** "on Desktop: cargo build --release".
- **Results go into the chat** like any tool's, with values that look like keys taken out. Long output is kept in
  full, and the agent can page through it.
- **Rewinding a chat does not undo changes made on a machine.**
- **Pictures:** reading a PNG, JPEG, GIF or WebP shows it to the agent, up to 3.6 MB and 8,000 pixels a side. A
  larger one needs a smaller copy. Other binary files report their size and, when recognized, their type.
- **Screenshots** need Desktop control and the approval for the screen, and the chat says that one was taken. **It
  may show passwords or other private things that are visible on the screen.** On Linux, X11 needs `ffmpeg`, and
  Wayland needs `grim` and a compositor that supports its capture protocol. A single window can be captured by its
  X11 window ID, or on Wayland with a `grim` that knows `-T` and the compositor's ID for the window. If that fails,
  the whole desktop is not taken instead. On Windows it is the main screen, without a choice of window. On macOS
  there are no screenshots.

## Keep it on, and new versions

`tessera node run` keeps the machine online while it runs. To keep it on without a terminal, use **More → Keep it on
in the background**, or:

```bash
tessera node service install     # and: uninstall, status
```

- **Linux:** a user service (`tessera-node.service`) that starts when you log in. It offers to keep running when you
  are logged out too (`loginctl enable-linger`), which helps on a computer you reach over SSH.
- **Windows:** a startup program ("Tessera machine", run by `tessera-service.exe` without a window). It runs while
  you are signed in and needs no administrator rights.
- **Elsewhere,** macOS included, there is no background service. Run `tessera node run` yourself.

**New versions.** When you update your server, this computer follows by itself. The server only passes the signed
release on. The computer checks it, takes only a newer version, downloads and installs it on its own, and on Linux
and macOS goes back to the one it had if the new one doesn't keep running ([UPDATES.md](UPDATES.md)). It waits for running commands, a
minute at most. Paused or stopped, it is left alone until it goes on. **Settings → Updates** shows each computer,
and what to run on one that can't update itself. New features on a computer need its Tessera updated, not only the
server's.

## What is logged

The computer records every action in its own log, readable by your account only and out of reach of the actions it
records: when, which chat and which bot asked, what (the command or path), whether it was allowed or refused and
why, and how it ended (exit code, time limit, stopped). Actions that never reached it, because the server already
knew that they were outside what it allows or because you declined them, are logged there too while it is online. So
are turning on and off, changes to what it allows, startup files changed and put back, connections, pauses and
sign-outs.

```bash
tessera node log            # the last 50 entries
tessera node log -n 500 --json
```

In the desktop app it is **More → What agents did here**. The server also keeps each machine's latest actions
(**Settings → Devices → Activity**), and each action appears in the chat that asked for it.

## What the server can and can't do

**The computer decides.** It keeps what it allows in its own settings and checks every action itself: files, the
command switch, the folders that may change, who may use it, the time limit and the protections above. A server
can't widen any of that or turn the machine on. File actions read only the chosen folders. With commands on, the
folder list limits **changes, not reading**.

**It trusts the server in two things:** that you approved an action in the chat, and which bot an action comes from,
because approvals and bots live on the server. The server is your own, and your devices talk to it end-to-end
encrypted. But if you want a computer to be safe even from a server somebody broke into, keep its preset to what you
would accept the server doing unasked.

A bot's own choice is set on the server, from any of your devices, because it can only keep a bot below what the
computer allows.

## Limits

- **Commands read more than the chosen folders:** every file the account can read, except the hidden places above.
  To keep other files private, leave commands off and use file actions only. Moving a file out of the chosen folders
  does not hide it from commands.
- **A command that detaches itself on purpose** (a daemon that starts a session of its own) can outlive a stop. It
  stays inside the sandbox.

| | At most |
|---|---|
| Folders, and bots let in | 32 each |
| Commands at once | As many as the computer has processors, at least 8. One more waits for a free place. Reading and writing files takes none. |
| Time for one action | The computer's time limit, from 10 seconds to 1 hour |
| Reading a file | 8 MB of it. Named pipes and other special files aren't read. |
| Writing or editing a file | 16 MB |
| A command's output | 1 MB. On a slow connection, what hasn't been sent 5 seconds after the command ended is left out, and the output says so. |
| A folder's listing | 500 entries |
| Backup of a startup file | 2 MB a file. A larger one is noted when it changes but not backed up. The last 500 changes are kept. |
| Web views | 8 tabs, 24 pages with their pop-ups |
| Downloads in web views | 4 GB a file, 8 GB in all. Past that a download stops. |

## Command reference

| Command | Does |
|---|---|
| `tessera node status [--json]` | On or off, connected, what it allows, session, service, log file |
| `tessera node enable ['<pairing link>'] [--preset P] [--folder F]… [--name N] [--yes]` | Pair (with a link) and turn this computer on |
| `tessera node preset [off\|look\|work\|full\|desktop] [--folder F]… [--ask every\|risky\|never] [--webviews on\|off]` | Show or choose what agents may do |
| `tessera node access [--any \| --bot B…]` | Who can use it |
| `tessera node scope [...]` | Your own mix: folders, commands, desktop control, web views, terminals, asking, time limit |
| `tessera node admin [on [--ask every\|chat]\|off\|password [--stdin]\|forget]` | Administrator commands (`sudo`, outside the sandbox) and `sudo`'s password, kept here only |
| `tessera node restore [N] [--json]` | Startup files agents changed, and putting one back |
| `tessera node stop`, `tessera node resume` | Stop every agent here, and let them go on |
| `tessera node disable [--json]` | Turn it off now. Running actions stop, the service is removed. |
| `tessera node service install\|uninstall\|status` | Keep it on in the background |
| `tessera node log [-n N] [--json]` | What was done here, newest first |
| `tessera node name ["New name"] [--json]` | Show or change what agents and your devices call this computer (only here) |
| `tessera node run` | Run it in the foreground (what the service runs) |
| `tessera machines [--pause\|--resume\|--revoke M]` | From any device: list machines, pause, resume, turn off agent access |

`tessera node enable --server-stdin` takes the login for the server on stdin. The desktop app uses it to hand over
its own pairing. Like the login from a pairing link, it is kept for the machine alone, readable by your account
only, and it must name the server's key, since a machine connects only end-to-end encrypted.

## Pairing and logins in detail

### A machine's login can only serve as that machine

What `tessera node` keeps on a computer to reach your server is a **machine login**. It can say "I am this machine"
and answer the actions it is sent, nothing else. Whoever copies it off that computer can't read your chats, add
devices, change settings or run the server's agent with it.

- `tessera node enable '<link>'` pairs the computer as a machine and gets a machine login straight away.
- When you turn on the computer the desktop app runs on, or one that is paired in its terminal (`tessera connect`),
  the machine gets a login of its own. The app or the terminal keeps its login. It is still one entry under Devices,
  and removing that device removes its machine's login too.

### Pairing again does not prove a computer's identity

A computer reports a stable key so that Devices can group its sign-ins. That key is a hint, not a secret and not a
proof of who it is. A new login can't take over another machine's name, pause, activity or private chats by
reporting the same key. For that it must also send the login it had before, which Tessera does by itself when you
pair a computer again that still has it. That proof is held only for this one replacement.

A computer that has lost its old login, or whose Tessera is too old to send this proof, pairs as a separate new
machine. Remove the old sign-in under Devices, and name the new machine there or on the computer. The private chats
of the old one stay with the old login. The same name, a cloned virtual machine or a copied machine ID don't allow a
takeover.
