# Security

Tessera lets an AI agent work on a real computer: read files, run commands, open web pages, use passwords you saved.
This page says what is protected, how, and what is not. It is for anyone who runs a Tessera server or decides what
agents may do on it. In the app the choices are under **Settings → Privacy & safety**, where **Passwords & keys** is
too, on the server in `config.toml` ([all settings](#the-settings)).

## On one screen

**What is protected, and how**

| What | How | More |
|---|---|---|
| Your computer, from the agent's commands | On Linux every command runs in a sandbox. Tessera's own files look empty in it, and startup files and read-only folders can't be changed. | [What commands can reach](#what-commands-can-reach) |
| Your files and settings, from surprises | Risky commands ask first, writing outside the chat's folder asks, catastrophic commands are refused. Agents can't change Tessera's own protections. | [What asks first](#what-asks-first) |
| Your passwords and keys | A model never sees a saved value. A command gets one only when it names it, and the value is taken out of what comes back. | [Passwords and keys](#passwords-and-keys) |
| What you tell your assistants | Personal entries go only to your own chats and the bots you allow. A chat changes to another AI provider only when you say so. | [What assistants know](#what-assistants-know-about-you), [which provider reads a chat](#which-provider-reads-a-chat) |
| The way from your devices to the server | End-to-end encrypted, opened with a code that works once. A tunnel or proxy in between only passes on what it can't read. | [Devices, pairing and encryption](#devices-pairing-and-encryption) |
| Your screen, from pages agents write | Such a page has no network and nothing of Tessera's. | [Whiteboards and previews](#whiteboards-and-previews) |
| Your accounts in web views | A saved password is typed only on the sites listed for it, and a page it was typed into is never pictured. | [The browser](#the-browser) |
| Your other computers | Off until you turn one on there, and only that computer decides what agents may do on it. | [Machines](#machines) |
| The command line | Terminals and scheduled commands are yours alone. No agent can open or change one. | [Terminals](#terminals), [scheduled commands](#scheduled-command-checks) |
| Tessera itself | A new version is used only with the project's signature. | [New versions](#new-versions) |

**What is not protected**

- **Windows and macOS have no command sandbox.** A command there can read and change everything your account can,
  Tessera's keys included. So every command asks first until you choose otherwise. [More](#windows-and-macos)
- **The sandbox is not a container.** Commands run as you. They read the files you can read and use your network,
  and they can leave something in a folder like `~/.local/bin` that runs later outside the sandbox.
  [More](#what-the-sandbox-does-not-do)
- **On an X11 desktop with a kernel before Linux 6.12** a command can often read the screen and type into other
  windows. [More](#what-the-sandbox-does-not-do)
- **A command that is given a password can send it anywhere.** The sites listed for a password bind the browser, not
  commands. [More](#sites-are-not-a-network-boundary)
- **A password that nothing marks as one** (an ordinary word in a sentence, a line in one of your files that doesn't
  look like a password) can reach the model. [More](#what-you-type-into-a-chat)
- **What is in a chat goes to the AI provider you chose** for it.
- **YOLO skips nearly every question,** also the one before a saved password is used for the first time.
  [More](#the-four-modes)
- **A web view does not shield your network** from the page that is open in it.
  [More](#private-addresses-and-your-network)
- **A web browser is weaker than the app:** its page comes through whoever runs the address, who could change it.
  [More](#web-browsers)
- **A computer with administrator commands trusts your server with root.** [More](#administrator)
- **Backups of Tessera's data folder hold your keys in plain text.** [More](#backups)

**A safe start:** run the server on Linux as a normal user, never as root. Leave the sandbox on **Automatic** and
new chats on **Default**. Keep YOLO for work where nothing untrusted reaches the agent. Sign out a lost phone in
**Settings → Devices** at once.

## Contents

1. [What commands can reach](#what-commands-can-reach): the sandbox, its limits, Windows and macOS
2. [What asks first](#what-asks-first): the four modes, approvals, what agents can never change
3. [Passwords and keys](#passwords-and-keys): typed into a chat, saved, used on other computers
4. [What assistants know about you](#what-assistants-know-about-you)
5. [Which provider reads a chat](#which-provider-reads-a-chat)
6. [Devices, pairing and encryption](#devices-pairing-and-encryption): also web browsers, voice devices, phones
7. [Whiteboards and previews](#whiteboards-and-previews)
8. [The browser](#the-browser): web views, private addresses, pictures
9. [Machines](#machines): other computers, administrator commands
10. [Terminals](#terminals)
11. [Scheduled command checks](#scheduled-command-checks)
12. [Claude Code](#claude-code)
13. [Speech](#speech): the programs that listen and speak
14. [New versions](#new-versions)
15. [The settings](#the-settings)
16. [Backups](#backups)
17. [How it works inside](#how-it-works-inside): files, working folders, starting a command, signing
18. [Reporting a problem](#reporting-a-problem)

## What commands can reach

On Linux every command the agent runs, and each language server, runs in a sandbox. It is made of what the kernel
offers any program: user and mount namespaces, and Landlock. There is nothing to install and no container.

### What a command sees

| Place | Inside the sandbox |
|---|---|
| Tessera's data and settings, the desktop app's saved servers | Empty, and nothing can be written there. The skills folder stays readable. |
| The control sockets of your session (`systemd --user`, D-Bus, tmux, X11) | Hidden, because they could start a program outside the sandbox. Your SSH agent stays usable, for `git`. |
| Folders you made **Read only** | Readable, never changed. |
| Tessera's program and its service files (`~/.config/systemd`, `~/.config/environment.d`, `~/.local/share/systemd`) | Readable, never changed. The agent's file tools refuse them too while the sandbox is on, even in YOLO. |
| Programs Tessera starts itself outside the sandbox: `cloudflared`, the browser, the program of each MCP server you added, and Claude Code while it is installed or signs in | Readable, never changed ([details](#programs-tessera-starts-itself)). |
| Startup files, whose content runs later by itself | Readable, never changed ([the list](#startup-files)). |
| Files you attached to another chat | Hidden. A command sees the files of its own chat, and the file tools refuse the others too. |
| Other programs of yours | Their memory, environment and open files are out of reach ([details](#other-processes)). |
| The control groups (`/sys/fs/cgroup`) | Readable only, so a command can't leave its own or stop another chat's. |

`sudo` and other programs that change to another user can't gain rights inside. The agent is told to give you the
exact command instead.

Two things look different to a command. The folders that hold something hidden or read-only can't be moved or
removed, so nothing can be put in their place. And each of them counts as a drive of its own: `mv` out of one
copies, and a program that only renames says "Invalid cross-device link".

### Automatic, Strict or Off

**Settings → Privacy & safety → What commands can reach**, or `sandbox` in `config.toml`:

| In the app | `config.toml` | What it does |
|---|---|---|
| **Automatic** (default) | `auto` | The sandbox, wherever all of it works. Where it is incomplete or missing, every command asks for a one-time approval, also in YOLO chats. So does every command of Claude Code, which runs without the sandbox where there is none. What would start commands and can't ask stays off there: language servers, quick checks, a helper's own checkout. (Claude Code makes the checkouts of its own helpers itself, without the hooks and filters a repository names.) |
| **Strict** | `strict` | Commands run only in the complete sandbox and fail where it is missing. Claude Code doesn't start there either. |
| **Off** | `off` | No sandbox: commands can read Tessera's keys and chats. Only for a computer where nothing untrusted ever reaches the agent. |

The page says how the sandbox is doing, and `tessera` says it in its banner:

- **on (namespaces + Landlock)** or **on (namespaces + a private process view)**: complete.
- **partial (…)**: namespaces work, but the `/proc` entries of other processes can be reached. The page shows what
  to do: a kernel with Landlock (on Ubuntu 22.04 `sudo apt install linux-generic-hwe-22.04` and a restart), or
  installing `util-linux` (for `nsenter`).
- **unavailable (…)**: the system doesn't let a program make user namespaces. Ubuntu 23.10 and newer block them
  through AppArmor for programs without a profile. The page shows the one-line profile that allows them for Tessera.
  Containers often block them too.

**Run Tessera as a normal user, never as root.** As root, commands could change system files. The page warns when
that is the case.

### What the sandbox does not do

- **It is not a container.** Commands run as you, with the files you can read and with your network.
- **Programs you start yourself later.** Agents change these for ordinary work, so they are not covered: programs in
  `~/.local/bin`, `~/.cargo/bin` and similar folders, scripts that your shell's startup files load from elsewhere (a
  prompt theme, a version manager), and the settings of editors, terminals, tmux, npm, cargo and pip. An agent you
  don't trust can leave something there that runs outside the sandbox when you next use it. That goes for the Linux
  app's own program too, but only for a command that was already running when the app was updated: the update puts a
  new file in its place, which that one command isn't kept away from.
- **An X11 desktop with a kernel before 6.12** (`uname -r`). A command can still reach the display's socket there.
  Tessera makes the display's login cookie (`~/.Xauthority`) read as empty, which keeps commands off only where the
  display insists on the cookie. X11 sessions of Debian, Ubuntu, Linux Mint and others built on them usually let
  every program of your user in without it, and a program that is let in can read the screen and type into other
  windows, also ones outside the sandbox. Use a Wayland session or a newer kernel, or run Tessera on a computer or
  as a user without a desktop. In a Wayland session only programs that still use X11 can be reached this way.
- **A Docker socket, or a hook of a project,** can run code elsewhere or later. Never give untrusted commands access
  to those.
- **With the sandbox off,** text checks for startup files, links and scripts are a best effort, not a wall.

### Windows and macOS

Tessera has no command sandbox on Windows and macOS, and says so: **unavailable (…)**, with what to do. The agent's
commands run with your account's rights. A command could read Tessera's own settings and keys, and anything else
your account can.

With **Automatic**, every command there asks for a one-time approval until you choose **Off**, also each one Claude
Code wants to run. With **Off** the chat's mode decides as usual. **Strict** refuses every command, and Claude Code
as a whole. What still holds in any case:

- Secrets reach a command only when it names them, and their values are taken out of what the model reads.
- Risky commands ask first, except in YOLO. On Windows that includes deleting folders with everything in them,
  changing the registry, services, scheduled tasks, the firewall, Defender or the PowerShell script policy, running
  as administrator, and downloading a script and running it.
- Catastrophic ones are refused: deleting a whole drive, Windows or your home folder, formatting a disk, managing
  Tessera itself.

Tessera's data folder on Windows (`%APPDATA%\tessera`) has the rights of your profile: your account, plus Windows'
administrators and the system, like root on Linux. For the sandbox, run the server on Linux. See
[WINDOWS.md](WINDOWS.md).

### Startup files

Commands in the sandbox can't change files that run later by themselves or with something you do all day:

- shell startup files (bash, zsh, fish, ksh, csh, nushell, PowerShell)
- autostart entries, user services of systemd and D-Bus, Podman's services (`~/.config/containers/systemd`)
- window manager settings, extensions of GNOME, Cinnamon and Plasma
- settings of the sound servers (PipeWire, PulseAudio), GTK 3's `settings.ini`
- SSH's `authorized_keys`, `config` and startup hooks (`known_hosts` can still change)
- git's own settings (`~/.gitconfig`, `~/.config/git`)
- cron folders a command could reach

It is a list, not everything a program may start by itself. Names that don't exist yet are protected too: their
folder stays read-only while what is already in it is opened again, so a command can't always create a new file
beside them. The file tools can. If a protected startup file has a second hard link somewhere, commands can't write
anywhere at all, because the second name could be used to change it.

To change such a file, the agent uses `write` or `edit`, and you approve that one change. Tessera's own program and
service files stay out of reach even then.

### Programs Tessera starts itself

A few programs run outside the sandbox because Tessera needs them: `cloudflared`, the browser Tessera downloaded or
uses, the program of each MCP server you added, with what runs it when it is a script, and Claude Code while it is
installed or signs in. A command that could change one of them would run outside the sandbox the next time. So
commands see them and can't change them. For Claude Code that covers its link, its folder of versions or its npm
package, and `~/.local/share/claude`.

- `claude update` inside a command is therefore refused. Update it in **Settings → Models**, or in a terminal of
  your own.
- Asking `claude` for its version and whether it is signed in happens inside the sandbox, like its turns. Signing in
  has to run outside. It starts the installer's or the system's `claude`, not another one from your home folder.
- Not covered: what such a program loads by itself (a script named as its argument, a package `npx` downloads), and
  a program of the same name that a command puts in an earlier folder of the `PATH` or where none was yet. A link is
  held in place on Linux 5.2 and newer.
- MCP programs get the environment variables you set for them and the everyday ones (`PATH`, `HOME`, the language),
  not the rest of the server's.
- Programs of the system that Tessera asks by itself (`systemctl`, `timeout`, the package managers, `nmcli`, `ps`,
  and `tar`, `unzip`, `python3` and `ffmpeg` for voice) come only from folders an administrator changes: `/usr/bin`,
  `/bin`, `/usr/sbin`, `/sbin`, those of NixOS and Guix, and for voice and screenshots also `/usr/local/bin` where
  your account can't write. Never from the `PATH`. What you start yourself in a terminal (`tessera setup`,
  `tessera service`) finds them as your terminal does.

### Other processes

- With Linux 5.19 or newer (Landlock ABI 2), a command can't look into processes outside its sandbox and can't mount
  anything.
- On older kernels each chat's commands share a private view of their own processes. They see only what that chat
  and its helpers started: a server one command starts can still be listed and stopped by the next, while other
  chats' commands, with their environment and open pipes, stay out of sight. Claude Code has a view of its own
  there, apart from its chat's commands.
- On Linux and macOS Claude Code talks to Tessera over sockets no other program can open. What Claude Code starts
  itself (its own `Bash`, and the hooks and servers you agreed to) can still take it over where the system lets a
  program attach to others of your user (`ptrace_scope` 0).

### What a command inherits

Commands, Claude Code, git worktree commands, language servers and syntax checks start with a cleared environment.
They keep:

- ordinary settings of the shell, language, time zone and temporary folder, and the XDG folders
- where Rust and cargo, Python virtual environments, conda, nvm and pyenv live
- on Windows, the system and profile folders programs need to start
- the `PATH`, so your git, cargo, rustup, node, npm and Python are found
- `DISPLAY` and `WAYLAND_DISPLAY`, for desktop programs on the server (on a machine only with desktop control)
- `SSH_AUTH_SOCK`, on purpose: git and ssh can ask your SSH agent to sign. That is the right to use its loaded keys,
  not just a harmless path. Machines pass on no SSH agent.

They don't get `BASH_ENV` and `ENV`, Node options, provider keys or any other value of the server. A saved password
is added only to the command that names it. Your own terminals keep the environment of a login shell.

If a build needs another variable, name it (not its value) in `config.toml`:

```toml
[agent]
pass_env = ["BUILD_CACHE_DIR"]  # default: []
```

This loosens a protection: the named values reach the agent's commands and Claude Code, the programs they start, and
possibly their output. Language servers, syntax checks and worktree git don't get them. Never list a password here,
save it in **Passwords & keys** instead. Tessera's own `TESSERA_*` paths can't be passed on this way. Only you can
change this setting, in the file: the agent's settings tool can't. It counts for this server, not for your machines.

### Git for helpers

When a helper works in its own checkout (a worktree), Tessera runs `git` for it in the same sandbox and without
Tessera's credentials: a repository can name programs for git to run (filters, diff drivers), and the agent can
change the repository. An external diff program or text conversion that the repository names is never used. The
snapshots under `refs/tessera/results/*` include work that wasn't committed. An ordinary push doesn't send them, a
mirror push does.

## What asks first

### The four modes

You pick a mode for new chats in **Settings → Privacy & safety** ("How much freedom should new chats get?"), and for
one chat in the chat itself. Bots and scheduled tasks have a mode of their own.

| Mode | What it does |
|---|---|
| **Default** | Works on its own and asks before risky actions ([which ones](#what-default-asks-about)). |
| **Ask me** | Also asks before ordinary edits and every command. |
| **YOLO** (`auto`) | Runs commands, changes files and uses the internet without asking. |
| **Read-only** | Reads and searches. Can't edit files or run commands. |

On a server that can't protect commands fully, Default and YOLO work like Ask me.

**These hold in every mode, also in YOLO:**

- Catastrophic commands are refused.
- Tessera's own files stay hidden and refused, and folders you made read-only stay read-only.
- A change to Tessera's settings that an agent proposes asks you.
- Changes to system and startup files ask you, or are refused where the sandbox holds them read-only.
- A machine that is set to ask still asks, and administrator commands ask unless that computer says otherwise.
- The browser still asks before it types a secret that is set to ask first.

A command's first use of a saved secret does **not** ask in YOLO. Use YOLO only where nothing untrusted reaches the
agent.

### What agents can never change

Security settings, permissions, network settings, providers and credentials are refused to every tool, and
`config.toml` is hidden from commands. Everyday settings (which model does what, memory, context, language servers)
can be changed with the agent's `settings` tool, and **every such change asks you, in every mode**.

Memory is the exception: the agent and the background review write it without asking, from what is said and read in
a chat. Each change shows in that chat and can be removed in **Settings → Memory & skills**.

### What Default asks about

- Commands that delete folders or many files, gain rights (`sudo`), push or publish.
- Writing a file outside the chat's folder and the folders you allowed.
- Changing a skill, because later chats load it as instructions. The background memory review saves a skill from a
  part of a chat that holds tool output or other bots' messages only when you asked for a skill there.
- Writing to system folders, shell startup files, autostart entries, SSH keys, programs in `~/.local/bin`, git's
  config and hooks, `.envrc`, or Claude Code's settings, hooks and MCP servers (`.claude/`, `.mcp.json`).
- Reading other programs' credential files: SSH keys, `.netrc`, `.git-credentials`, `.pypirc`, `~/.npmrc`, the
  tokens of cargo and rclone, and others. Claude Code's own account folder and sign-in file are refused in every
  mode.

**Deleting.** Default asks before a command that deletes a folder, or five files or more at once: `rm -r`,
`find … -delete`, `git clean`, `xargs rm`, and what Windows has for it (`Remove-Item -Recurse`, `rd /s`, `del /s`).
The card says which folders, how many files and how much. A list that only the command itself works out (a variable,
the output of another program) asks too. What a build makes again (`node_modules`, `target`, `dist`, `build`,
`__pycache__`, `.cache`, coverage and the like, inside the project) and temporary folders don't ask. On another
computer nobody can look first, so temporary folders ask there as well. YOLO asks for none of it. This reads the
command's text: a program that deletes by itself is seen as the program it is (a script asks as a script), not as
what it does.

**However it is written.** The rules look at a command the way the shell takes it apart: quotes, paths (`/bin/rm`),
options in another order, and what `sudo`, `env`, `timeout`, `xargs`, `flock`, `bash -c` and the like start in turn.
Deleting everything, formatting a disk or managing Tessera is refused in each of these spellings, and `git push` or
`sudo` asks in each. A command that names Tessera's own folders is refused too, also where the name only comes
together without its quotes and backslashes. Where only running the command tells what a program or its text will be (`$TOOL …`,
`eval "$X"`), it asks if a word that deletes stands anywhere in it that isn't accounted for. A command too long or
too nested to be read to its end is treated the same way from there on, so that reading it never holds the server
up.

This is a guard against accidents and plain requests, not a wall. A command that builds its words at run time
without such a word isn't noticed. The sandbox is what holds there.

### What a card shows

- The whole command, every line of it, with characters that would hide or reorder text spelled out (control
  characters, marks that turn the reading direction, zero-width spaces and joiners, letters without a shape). The
  title may be the agent's own words, so the command always stands under it.
- A first line from the server, worked out from the command ("Looks through everything in your home folder. Changes
  nothing."). "Changes nothing" is said only where every part of the command, with every option, is known to change
  nothing. Where the rest isn't known, the line begins with "Runs a command that". What is deleted is named with
  what lies outside the project first, and called that, then what holds the most. A single file outside the project
  is no reason to ask, but a card that is there anyway names it. A name with anything but letters, digits and
  `._-/~` stands in quotes, so that it can't add words. The agent's own description stands below, in quotes.
- For any other action, everything the agent gave it. What the title doesn't say stands below as "name: value", also
  a field the tool doesn't know. A file's version tag, a switch that is off and that a schedule runs unattended are
  left out. What only says how much or how long at most, as a number, is in **Details**.
- A patch whole, as each file with what goes and what comes. A call that gives two different changes at once is
  refused before anyone is asked.
- The helper's name, when a helper asks. A private site's name on a card is only ever the server's own.

The terminal lists the same under a call's summary. Of a long change to a file it shows the beginning and says how
much follows.

A card takes a press only once it has been in sight and has hardly moved for half a second, so a page that asks for
quick presses can't have one of them land on it. That holds after your own scrolling too. The press has to begin on
the very answer it is for, and one that came too early does nothing but draw the answers weaker until they take one.

### Allow once, or in this chat

**Allow … in this chat** allows exactly the kinds of risk the card names, which **Details** spells out. A later
command with another risky part still asks (`git push` after you allowed `sudo`). One made only of allowed and
harmless parts doesn't (`sleep 2; node --test | tail` after `node --test`). Code of the project, code written into
the command and scripts from other folders are three kinds.

- For a patch, a yes covers just those files, together. For a file outside the chat's folder it covers that file's
  folder, and the card and the chat's **Permissions** name it.
- In **Ask me**, a yes for an ordinary command covers exactly that command in that folder, and a yes for an ordinary
  edit covers that file, never every use of the tool.
- In a channel each bot's yes is its own. It never covers another bot.
- It is offered for 15 minutes. An older card counts once.
- What was allowed is listed in the chat's **Permissions**, a helper's with the chat it works for, and can be taken
  back there. That counts for the very next action, also one that waits in line and also in a Claude Code chat's
  running turn.
- **Ask me** and **Read-only** end all of it for the chat and its helpers, and going back to Default doesn't bring
  it back. A bot that gets one of these modes loses what it was allowed in every channel. Its own chats have a mode
  of their own.

**Deny is not Stop.** Deny says you declined that action. The agent goes on with other work. Only **Stop** ends the
turn. A card nobody answers expires after an hour and says that nobody answered, not that you refused. An answer
that comes later releases nothing.

**Another mode while a card waits.** The waiting action is decided again by the new rules. YOLO runs it (except what
YOLO itself asks for), Read-only refuses it, and otherwise the card stays as it is. A yes for the chat also settles
the other cards of that chat it covers. Every answer is checked against the rules again before the action runs, so
an answer given under the old rules releases nothing the new ones refuse.

### Commands that only read

In **Ask me** every command asks, `cat`, `grep` and `head` included. For ordinary reading the agent has file tools
that need no question.

In **Default**, the files a command names are checked like the file tools check them: links and `..` can't lead into
Tessera's own files, and other programs' credential files ask. What can't be known beforehand asks instead of
guessing: a file that isn't there, a wildcard, a whole folder, or an option that takes names or patterns from a file
(`grep -r`, `grep -f`, `sha256sum -c`). A command too long or too odd to be read to its end asks too.

There is one exception. A command whose every part is known only to show something may read a missing path, a
wildcard or a whole folder inside the chat's own folder without a question, as long as no name in there looks like a
password or key file, no link is in the way, and looking that up takes a moment at most. With a wildcard (`docs/*`)
a link in that folder has to lead to an ordinary file of the chat's folder. Any other command asks where its
wildcard or `{a,b}` finds such a file or a link to one, except where it only shows names (`ls`, `git log`). Only the
end of a path is looked up (`docs/*`, not `*/notes`), and a `*` in quotes isn't. The chat's folder doesn't count for
this when it holds your home folder or Tessera's own data.

A part that only shortens another's output (`| tail -25`) reads no file. Between parts of another kind
(`rm -rf build && ls`, `cd web && cat README.md`) a file is checked the same way if it lies in the chat's own folder
and nothing in the command could put another in its place. Every other reading there asks.

The server can't check the files a command names on another computer. So its read commands ask there under **Ask
me**, and under **Only risky ones** in that computer's own settings.

### What the log keeps

- Each answered or refused approval writes one line: time, chat, tool, outcome, and which device answered (or
  `rule`). Never the command, its arguments, the summary or the text of a rule.
- Each finished turn writes one line:
  `turn session=… kind=… model=… outcome=… secs=… steps=… tools=… approvals=… errors=… tokens=… compactions=…`. Per
  tool it counts the runs that succeeded, failed or never ran and their time, then approvals by kind, errors by
  class (`overloaded`, `rate_limit`, `timeout`, `auth` …) and tokens. No message, argument, output, error text, file
  name or title. Private chats are logged as `session=private`. So someone can find out why a turn failed without
  reading the chat.

## Passwords and keys

**Settings → Privacy & safety → Passwords & keys** holds the logins, API keys and sets of values your agents use in commands as
`$NAME`: a login's fields as `$NAME_USERNAME`, `$NAME_PASSWORD` and so on, its current one-time code as `$NAME_OTP`.

### What a model sees

- **Never a saved value.** A command receives a secret as an environment variable only when it names it
  (`$GITHUB_TOKEN`). The value, also in its base64, hex, URL-encoded and JSON forms, is removed from everything a
  tool returns before a model reads it. Short values are removed only as whole words, so a PIN never cuts up a
  number.
- **Nor one you replaced.** The old value is often still in use somewhere, so it stays hidden as long as its entry is
  there: the last 20, kept in `auth.json` with the entry, and never offered or shown. Not hidden any more are letters
  alone (fewer than sixteen), numbers like `123456`, anything shorter than six characters, and among "Several values"
  hosts, addresses, dates and other short plain values whose name doesn't say password: they would be missing from
  all output. Delete the entry, or remove the field, and its values are gone from the file too. (0.3.0 and older forget
  the earlier ones when they write to the file.)
- **A login's username is not a secret.** Emails and distinctive names are hidden. Names of letters only (`root`,
  `admin`, a first name) are not, so logs, paths and commit authors stay readable.
- **What merely looks like a credential is hidden too:** known key formats, private keys, `PASSWORD=…` lines. In the
  agent's own actions and on approval cards, code like `token = os.environ["KEY"]` stays as written and only literal
  credentials are hidden. File contents and other output get the stricter check.
- **Invisible characters are taken out** of whatever a tool returns (tag characters, marks that turn the reading
  direction, runs of zero-width characters), and the model is told. So it reads only what you would see.

**A file shared into a chat** (`share_file`) is refused when it holds a private key, one of Tessera's own keys or,
in a text file, an access token in a known format, and when its name is that of a credential store (`.env`, `.pem`
and the like). A file that holds one of your saved passwords asks you first and names it. Compressed files (zip,
APK, tar.gz) are not looked inside.

### What you type into a chat

A key pasted into a chat would go to the model and stay in the history. With **Keep passwords and keys out of
chats** on (the default), it is taken out first:

- **Keys in a known format** (Anthropic, OpenAI, OpenRouter, GitHub, GitLab, Slack, Google, Hugging Face, Groq,
  Replicate, xAI, Perplexity, npm, Stripe, Telegram bot tokens, private keys and others) are caught by the server
  before the message is stored or sent anywhere. Each is saved under the name of what it is (`ANTHROPIC_API_KEY`,
  `GITHUB_TOKEN`, with `_2` when taken). The message keeps `$ANTHROPIC_API_KEY` in its place, and you see a mark
  there: "Anthropic API key, saved".
- **Passwords, PINs and codes that the sentence names** ("The router password is …", "pw: …", "log in with anna /
  …", "the gate code is …") are caught the same way, in English and German, and with a few words in French, Spanish,
  Portuguese and Dutch. A password becomes a login named after what it is for (`$ROUTER_PASSWORD`, with the username
  when the text has one), a PIN or code a single value (`$GATE_CODE`). A new password never replaces a saved one: it
  becomes `ROUTER_2`.
- **Two-factor codes.** A setup key for an authenticator app (an `otpauth://` link, or a key you call one) joins the
  login of the site it is for, or becomes a login of its own (`TWO_FACTOR` when nothing names it). The agent types
  the current code as `$NAME_OTP`. A one-time code you were sent ("my verification code is 482 913") is kept as
  `$ONE_TIME_CODE` and replaces the last one. Only numbers the words around them call a code count: an error code, a
  port or a year stays as typed.
- **Anything else** the agent recognizes, it can move with its `save_secret` tool. The value goes to the secret
  store and is replaced by its name everywhere in the stored chat, also in the agent's own reasoning. The tool can
  save only what you typed in that chat, never text from pages or files, and never overwrites a saved secret.

The same goes for the goal of a chat (`/goal`), what `/compact` is told, an answer to a question and a changed
message that waits. The apps put the mark in as you send, so a password isn't readable while the message waits for
the network either. A value you saved before and now type without any such word is replaced when the message
arrives, because only the server knows it. In a chat that may not use it, it becomes `[a stored secret]`, so the
chat doesn't learn its name. The title of a chat and its line in the sidebar show "•••" where a password stood.

**What stays in the chat.** A value counts only when it looks like one: letters with digits or signs, words in
quotes, or digits for a PIN or code. Everything uncertain stays as typed, without a question: "my password is too
short", a password that is an ordinary word, `1234` and other numbers that everything is full of, and whatever
stands in code or in an attached file. So a password without a word that says what it is can stay in the chat. To
hand one over safely, add it in **Passwords & keys**, or use the card on which an agent asks for a login: what you
enter there never stands in the chat.

A Tessera device token is always removed and never kept, because it controls your server. Private chats keep
nothing, so keys there are only removed. Turn the switch off only when you need to show a model a key on purpose,
for example one made for a test.

### Save it, ask me, or don't save

**When you type one in a chat** (`secret_saving` in `config.toml`) decides what happens to a value once it is out of
the message. The model gets only `$NAME` in every case.

| Choice | What happens |
|---|---|
| **Save it** (`auto`, default) | It goes to Passwords & keys at once. Each chat asks before it first uses it. |
| **Ask me** (`ask`) | It is kept for that chat alone, and a card asks. **Save** moves it to Passwords & keys, **Don't save** leaves it with that chat. Until you answer, that chat and its helpers can use it. No other chat can, nor does it learn the name. When the agent wants to save a login you typed, you approve it first, even in YOLO. If you deny, it still leaves the conversation and is kept for that chat only. A one-time code is kept for the chat without a question. |
| **Don't save** (`chat_only`) | Everything stays with the chat it was typed in, never in Passwords & keys. |

A value kept for one chat can't spread to other chats, bots or scheduled tasks. It is deleted with the chat. Until
then it is listed under **Kept for one chat** in Passwords & keys, where you can still save or delete it. A forked
chat doesn't take it along.

### Saved values are never shown again

No request returns them, and the apps show only that a value is saved: not its length, not a masked hint. You can
still change everything about one later: its title, sites, whether it asks, who can use it, where, its name, and its
values. A value field you leave empty keeps the saved one. If you lost a value, get a new one from the service.

Renaming keeps the values, but what agents type changes with the name (`$ROUTER_PASSWORD` becomes
`$LAN_ROUTER_PASSWORD`). Commands, skills, scheduled tasks and notes that use the old name stop getting it until you
change them too. The editor reminds you before you save.

Each entry's title says what it is for. A title that an agent wrote and that holds a value is replaced by one made
from the name. When titles say little, the page offers better ones that you can edit and apply.

### Who can use it

- **Any chat**: every chat, bot chats included. The first command in each chat that uses it asks you, unless you
  switch **Ask me before a chat first uses it** off, or the chat runs in YOLO.
- **Only these bots**: only the bots you pick, wherever they act: their chats, a channel when it is their turn,
  their scheduled tasks and the helpers they start. **They use it without asking**, so a bot can check a shop's
  orders at night. Every other chat behaves as if it didn't exist: it isn't in its instructions, a command that
  names it gets nothing, and typing its value into that chat replaces it with `[a stored secret]`. With no bot
  picked, nothing can use it.
- Private chats and Tessera's own background helpers never get any.

A new bot starts with none of the passwords any chat may use. You switch each one on in the bot's editor, under
**Passwords & keys**. A key typed in the bot's own chat is its to use.

Two ways around this are closed. A chat can't rewrite or delete a bot's scheduled task: only that bot can, or you.
And when a chat asks a bot for something (`message_bot`) and the bot can use passwords the chat can't, you are asked
first, unless the chat runs in YOLO.

**Can chats ask your bots for help?** (Settings → Privacy & safety): **Yes** (the default) works as above. **Ask
me**: you approve every time, in every chat, also in YOLO. **No**: chats never hand work to bots. They aren't told
about them, and the server refuses it. Each bot can also refuse work itself: **Accept work from chats and bots** in
its editor. Which bots a bot may write to is its own list there, **Bots it may contact**.

These checks happen on the server at the moment a command asks for the value, for Tessera's own agent and for Claude
Code chats alike.

### Where it can be used

*This server* covers commands Tessera runs on the server and its browser. For your machines, each password follows
**Use saved passwords on other computers** at the top of the page (**Off**, the default, **Some**, or **All**, also
ones you add later), or chooses for itself: exactly the machines you tick, possibly none. A new password works on
this server only until you allow a machine for it, so a test computer never gets a fresh password by default. The
list marks every password another computer can use and names those computers, with one button to keep them on this
server again.

A secret that isn't allowed where a command runs is refused, and the agent is told where it works. Each machine
still decides what runs on it. The value goes only to the one command that names it, over the end-to-end encrypted
connection. Neither side writes it to a log, and both remove it from what comes back. **A program on that computer
could still keep it, so allow only computers you trust.**

### Sites are not a network boundary

In a web view a password is typed only on the sites listed for it and their subdomains. `https://` or a port counts
where the entry names it. Another site's frame inside such a page (an advertisement, a chat window) doesn't get it,
however often it asks for the focus, nor does a page that takes its place in that very moment. It is never typed on
a public site without encryption (http), and the card says "not encrypted" for a private one.

**A command that is given a password can send it anywhere,** not just to the sites listed for it. The approval card
says so, and so does the bot editor for passwords a bot uses without asking. A `curl`, `wget` or HTTPie command that
plainly names a different web address is refused before any value is put in, on this server and on machines. That
check reads the text of the command. It doesn't cover redirects, proxies, name lookups, programs, scripts or
addresses that are worked out at run time, and a secret without a site has no such check at all. Tessera puts no
general limit on where commands connect. So keep the question on for sensitive values, and approve only programs you
trust.

### How they are stored

Values are in `auth.json` as they were typed. Three things protect the file: its owner-only rights (Tessera tightens
them again at start), the owner-only data folder, and the sandbox, which hides the folder from commands. Encrypting
the file with a key stored next to it would stop nothing that can read the folder.

With the sandbox off, commands run as you and could read the file directly. *Who can use it* then governs what
Tessera hands out, not what a determined command could dig up. Tessera still refuses commands that name its folders,
which is a safety net rather than a wall.

## What assistants know about you

What assistants remember is in **Settings → Memory & skills**. The profile has two shelves: one for every assistant
that uses your profile, and **Personal**, only for your own chats and the bots you allow.

| Who | Shared profile | Personal |
|---|---|---|
| Your ordinary chats, and scheduled tasks without a bot | Yes | Yes |
| A helper | What the chat it works for can read | The same |
| A bot, its scheduled tasks | With **Share my profile** | Only with **Include personal entries** too, which is off for a new bot |
| A channel | As each bot is allowed | Only when every bot in it is allowed, even when you ask one directly |
| A private chat | No | No |

When one bot hands work to another, the one that receives it and every one that sent it on must be allowed to use
Personal. That limit stays on the conversation until you write there or another handoff sets it again.

**What this does not do.** The checks cover what Tessera puts in front of a model and the memory tool. They don't
erase an earlier conversation, and they don't hide what you send in a message, keep in a shared note, or let a bot
look up in other chats. An assistant with access may repeat something in a message or a note. With the sandbox off,
only the guard for Tessera's own folders keeps a bot's commands from the file that holds both shelves, as for the
chats.

**A model can misjudge what is personal.** The one that saves an entry picks the shelf. Entries from before there
were two shelves start in Personal, and the memory review sorts them in a separate request without tools or chat
history. It can split a mixed entry into two exact parts. The server checks that nothing is lost, and logs only
counts. You can move an entry yourself. That counts for later requests, not for what a model already received.

**Private chats** live only in the server's memory and only on the device that started them. The server never lists
them to another device, web browser or terminal app, sends those no events or notifications about them, and answers
as if they didn't exist. Signing that device out deletes them. The AI provider still receives what you write there.

## Which provider reads a chat

A chat's whole conversation goes to the provider of its model. So a chat leaves its provider only when you do
something that says so:

- you pick a model in that chat, or
- you change the model a bot follows: in its editor, or in Settings where the bot follows a default or a role, or
- you approve a change of settings that an agent proposed, whose card named the bot and the model its chats switch
  to. The card is worked out from what the change would do, whatever the setting is called. It is asked every time,
  and only the bots it named go along. It also says when a change gives titles, summaries of long chats and the
  background memory review to another model, since parts of every chat go there, and when it sets the models a chat
  goes on with while its own keeps failing (`[models.fallback]`), which can be on another provider for that turn.

A bot's chats use the model set for the bot and follow a change of it at their next message.

**The first AI of a new server.** When you first sign in, or Tessera finds a model server, it can set a default for
new chats. It moves no existing chat, also not one whose role or fallback list leads to that default. On its very
first start a server uses the first AI that answers at the usual addresses on its own computer, without asking.
**Any program there can be the one that answers, another account's too, and it then reads your chats.** If Tessera
can't record that it chose the default, it sets none.

**Channels** use the speaking bot's own model where it is available, otherwise the channel's.

**When a bot's model points to a new provider without your say,** for example after a restored backup, the chat
stays where it is and explains once how to switch. A chat with no record of who chose its model can start to follow
its bot within the same provider. Where that would change the provider, it keeps its model until you pick one in the
chat. Changing the thinking level, fast mode, title or folder doesn't count as picking a model.

**Switch accounts at a usage limit** (Settings → Models, off by default) lets a chat go on with the same model on
another account of the same service. That can send a chat from a work account to a personal one, or the other way
around. A chat that follows its bot can return to its account when the limit resets. If you switch this off while
that account is still full, the chat explains once why it is still on the other one. Where the record of the first
account is lost, Tessera doesn't guess which one to return to.


## Devices, pairing and encryption

The apps connect end-to-end encrypted: the Noise protocol, set up with a pairing code (a PAKE), with the server's key
remembered from then on. A tunnel or proxy on the way passes on only what it can't read. Without that encryption the
server takes connections only from itself, unless you set `require_e2ee = false` in `config.toml`.

What a tunnel or proxy can still see is when something is sent and how long it is. It can also see when you begin to
write in a Claude Code chat that isn't private: a small message leaves then, so that the agent gets ready, with nothing
of your words in it.

Long messages are made smaller before they are encrypted, so that a phone needs less data. Five rules go with that:

- **Each message is packed by itself**, never together with another one, and beforehand both sides know only the
  protocol's own words, the same in every copy of Tessera. So nothing you wrote before shows in the length of what
  comes next.
- **Within a message every text is packed by itself**, and what stands around the texts without having seen one. A mail
  that an agent read can stand beside what you wrote yourself, a chat's last line beside the names of all your chats:
  neither gets shorter because the other says the same.
- **No answer with a credential in it is packed**: pairing codes, access headers, sign-ins. Packed is only what is
  named in the program: chats, lists, notes and boards. No terminal, no web view, nothing for a machine.
- A device unpacks no further than a message may be long. A few bytes that would become gigabytes end the connection.
- Only the server packs, and only for a device that asked for it over the encrypted connection.

What remains: the length of a packed message says how much each text in it repeats itself. An answer that quotes both a
mail and you is one text, and so is what a tool brought (a list of several people's mails) or was given to work with.

An app's first step to a server is in the address it opens (`?first=`), where a proxy may write it into a log. It is a
key made for that one connection and holds no secret. Who reads the log can open it at another address and so learn
whether that one leads to the same server.

### Pairing

- A code has 8 digits, works once, is valid for 10 minutes and allows three answers. They are counted before they
  are checked, so answers sent all at once can't get more.
- **The QR code and the pairing link carry the code, your addresses and any Cloudflare Access headers. Treat them
  like a password while the code is valid.** The headers only get a device past Cloudflare. It still has to pair.
- Nobody learns from the server whether a code is active. It answers the first step the same either way.
- Codes a device asked for go when that device is removed. Codes made on the server itself stay.
- Guessing is slowed down. One address on the network gets four starts and three wrong answers in ten minutes. Ten
  wrong answers in ten minutes from the whole network pause pairing from there. Pairing on the server's own computer
  has an allowance of its own, so strangers can't lock you out at the server.

### What a device may do

**An ordinary paired device has full access.** Remove a lost one in **Settings → Devices**. Its connection is cut
off at once, also when it is removed in the moment it connects. Its app then empties itself: the login, chats'
names, tiles, drafts and notes kept for that server go, except your own words that never arrived, which are offered
once to copy. Only the server itself can cause that. A refusal from a proxy on the way never does.

A machine's login can only serve as that machine: say it is one, and answer the actions it is sent. It can't read
chats, add devices, change settings or start anything. See
[MACHINES.md](MACHINES.md#a-machines-login-can-only-serve-as-that-machine).

**Voice devices** can only talk to one shared chat you chose, on an encrypted link. They can't read its history,
approve anything or change settings. The chat keeps its own permissions. Sound uses only the speech engines on the
server and is not kept, though those engines may use private temporary files. What is heard is marked as coming from
the room, not from you. Known credentials, one-time codes and what looks like a password are taken out of what is
heard and never saved, and spoken answers are checked for known secrets and credential patterns. **That doesn't make
a shared chat's answers safe for everyone near the device.** See [VOICE_LINK.md](VOICE_LINK.md).

### Addresses and Cloudflare headers

- When the addresses or Access headers change, your paired apps get them from the server over their encrypted
  connection, so nobody has to pair again. A machine on another computer gets them too, because it needs them to
  stay reachable. Web browsers, unencrypted connections and machines on the server's own computer don't. The values
  are never logged.
- Devices send the headers only to `https` addresses, never to a plain `http` home address, which on another network
  can be anyone's.
- A device tries its addresses in order and moves on from one that can't prove the server's key. A login without a
  remembered server key is used only on the server's own computer.

### Strangers

A request's headers must arrive within 10 seconds. At most 512 connections are open at once, 64 from one network
address. Of encrypted handshakes there are at most 64 at once, 8 from one address, and the first message must come
within 5 seconds. A request may bring at most 64 KiB, and only where something is sent (pairing). An IPv6 network
(/64) counts as one address. Behind a tunnel or proxy on the server's own computer, the address it names
(`Cf-Connecting-Ip`, `X-Forwarded-For`) counts.

### Web browsers

**Open Tessera in a web browser** (Settings → Connection) is off by default. While it is off, nothing at all is
served at `/web`, and paired browsers can't connect. Switching it off cuts them off at once.

**One weakness the apps don't have: the page itself comes through whoever runs the address** (Cloudflare, a proxy),
who could change it. The switch says so.

While it is on:

- The web app is served only over https, through a tunnel or proxy on the server's computer, or to a browser on the
  server itself. Its policy is strict: nothing from other sites, no inline script but the page's own, never inside
  another page, no referrer, and no access to location, USB, payment or security keys.
- A browser pairs with a code from one of your apps or the server, end-to-end encrypted like the apps. It holds a
  key no script can read out and signs each connection with it, so its saved login is useless without that key. The
  login works only at `/web`, and the apps' logins don't work there.
- Its requests must come from the app's own page, at one of the server's own https addresses or on the server
  itself. So a page that made its name point at the server (DNS rebinding) is turned away.
- Pairing has limits of its own, by address. Any program on the server's computer can claim to be the tunnel and
  name any address. So past the overall limit each address only gets fewer tries, and nobody can shut you out. They
  can still use up a code's three answers. Make a new one then.
- A browser never gets a terminal and never a code for another device. An app or the server itself makes those.
- An agent's visual is drawn in an empty, sandboxed page (`/web/visual/`, the same for everyone, with no origin of
  its own and a policy that loads nothing). The app hands it the HTML it got over the encrypted connection, so no
  visual passes through the web address. One gap is described under [Whiteboards and
  previews](#whiteboards-and-previews).
- With Tessera's Cloudflare tunnel, turning it on adds an Access application for `/web` only, made once with a token
  you give then. The apps' part of the address stays locked to their service token.

How to reach the server from elsewhere: [REMOTE_ACCESS.md](REMOTE_ACCESS.md).

### Files shared from an Android phone

Any app on a phone can share something to Tessera, so nothing in a share is believed. It waits in the message box of
the chat you pick. It can't choose the chat, run anything or send itself. Tessera reads only `content://` files of
other apps, never a path and never its own files: at most 10, each up to 25 MB, each within a time limit and
whatever size the app claims. Names lose their path, control characters and marks that turn the reading direction.
The phone keeps a share in memory, hands it to the page once, and holds it back while the screen is locked. Nothing
about it is logged.

### Videos and recordings in the apps

The apps play a chat's videos and recordings from a small server on `127.0.0.1`, on a port the system picks, from
the first video on. An address holds a random token, is good for one file, and ends when the app leaves that Tessera
server or is no longer paired with it. A short break or a phone put away doesn't end it. Requests under another host
name are refused, and a file is served only as one of a few video and sound types.

The pieces lie in a folder only this user can read, at most 1 GB, on a phone 512 MB. One file that is larger may be
there while it is saved, and goes afterwards. The folder is emptied when the app starts, except for a save that
wasn't finished: its pieces and a note of the server, the file's name, type and size stay for at most a day, and the
save goes on if the app starts with that server. A private chat's videos are never played from there. Saving one, or
opening it with another program, passes through the folder. The pieces go right afterwards and no note is kept, but
a copy made for another program stays for up to a day.

### Signing in to ChatGPT

This happens on OpenAI's page in your own browser. What comes back to your device, only at `127.0.0.1` and for at
most 15 minutes, is a code that is worthless without a secret the server keeps. The device hands it on and never
sees a token. An answer without this sign-in's own mark is refused and changes nothing. The apps open no other page
than OpenAI's for it, whatever a server says. The sign-in ends with the device it began on: sign that device out, or
stop letting browsers in, and its code signs nobody in any more.

**Check the email shown after signing in. It should be yours.** Tessera hands the page's address to your browser as
a command. Another account on the same computer could read it and finish the sign-in first, with its own ChatGPT
account.

## Whiteboards and previews

Whiteboard pages and note previews are written by agents, so they never run as Tessera. They are served with a
policy that allows no network and gives them an origin of their own, also when opened by themselves in a browser
tab, and the apps show them in a sandboxed frame. The apps frame nothing but those pages: a whiteboard that sends
itself to another address (your router, a service on your computer) gets nothing, so an agent can't look at those
through your screen.

**Don't type a password into a visual.** A page can load nothing, but no policy stops peer-to-peer connections
(WebRTC). The apps take them away in the page and in every frame it makes, except on Android with a web view too old
for that. In a web browser only the page itself loses them: a frame it makes can still send out what the page holds,
what you type into it, and your device's address.

- On Linux a framed page can't open your browser by itself. Only a link you click does, a few at a time.
- On old Android web views the app's own bridge is never written into a whiteboard's page.
- In a web view on a phone, a page that focuses one of its fields by itself doesn't take the keyboard. It follows
  only right after you tap the page, and never leaves a field you are typing in.
- A web app from the server that you open in your browser gets a name of its own (`<random>.localhost`), so it
  shares no cookies with other services on your computer.
- Agents can look at a whiteboard only while it is on this device's screen, and only with **Can agents look at
  whiteboards?** on (Settings → Privacy & safety → More protections). Only the whiteboard is captured, and no
  picture is kept on the device.

## The browser

Web views and the `browser` tool run a real Chromium, on the server or on a machine you allowed. It runs outside the
command sandbox. It opens only `http` and `https` pages (no `file:`, `chrome:` or `javascript:`), never Tessera's
own address. It asks before typing into password fields, except in YOLO, and before typing a saved secret that is
set to ask first. Its downloads land in a folder commands can read. What web views can do:
[WEB_VIEWS.md](WEB_VIEWS.md).

### Private addresses and your network

An agent that opens a private address needs your approval in Default and Ask me: this computer itself, the private
ranges of IPv4 and IPv6, link-local and carrier-grade addresses, and `.local` names. The card names the exact site
and can allow it for the chat. **Skip prompts for these private sites in all chats** (Settings → Web & voice) is a
list of exact sites. YOLO skips the question. An address you open yourself opens without one, and so does what a
private site you opened leads to.

A public page can't use a permission for a private site, neither for images, forms and fetches nor through a
redirect. A public page that moves itself to a private address asks as an agent's step would, and stays where it is
when no agent is at work in its chat. A name that can't be looked up is refused, and so is Tessera's own port.

**That is no wall. Do not rely on a web view to isolate an untrusted site from your network.**

- Tessera checks the HTTP and HTTPS requests of a web view's page before they are sent. Frames of other sites and
  workers run in processes of their own, whose requests are not all checked, and a WebSocket may escape the check.
- Tessera checks the address it looks up, not the connection Chromium makes. The two answers can differ, especially
  in a web view on another computer. Then a private service may receive the request, **and the page may read its
  reply**. The address Chromium reports for a reply comes too late to prevent that, and a cached reply or a
  WebSocket need not report one at all. Closing this would take an outgoing proxy that checks the address and opens
  the connection itself. Tessera has none.

### Pictures of pages

A page a saved secret was typed into is never pictured while its tab lives: not for the chat, not for the model. The
rule belongs to the document, not to the last step. It holds whatever the address says afterwards, for the page that
comes back in the tab's history (back, forward, reload, whoever asked, because the browser may fill the fields in
again), and for the page the secret's page went to by itself on the same site, whose answer often shows what was
typed. Opening another address, or failing to, changes none of this. A page opened afresh by its address is a new,
empty one and is pictured as ever, and so is every page in a tab no saved secret was typed in. While the browser
hasn't said yet where in the history a new page is, it isn't pictured.

Limits: the page's text still reaches the model, with saved values taken out. A page that sends a typed value to
another tab, or shows it again later from its own server, is outside this rule. After a step forward from a secret's
page the next page may go unpictured too.

### Security keys and checks for people

Web views have no security keys or passkeys, because nobody can plug a key into them. Sites offer their other ways
to sign in, and a site that asks for a key anyway is turned down at once.

When a site wants proof that you are a person, Tessera doesn't try to get past it. A web view on one of your
computers can be shown on that computer's screen in a normal browser window: the tile's menu → **More** → **Show on
kitchen-pc's screen**, with that computer's name. It has the same sign-ins, and you finish the check there yourself.
That window is an ordinary browser nobody drives, confined like the computer's web views, and it gets only the
display, no keyring or session bus. A web view on the server has no screen. Open the page in your own browser
instead.

## Machines

Another computer becomes a *machine* agents can use only when you turn it on there, and only within the folders, the
commands switch and the time limit you set there. Nothing remote can widen that, and the machine checks every action
itself. Commands there run in the sandbox with Tessera's data and other programs' credential stores hidden, and
change files only in its read-write folders. (Windows has no sandbox, so commands need **Full access** and Tessera
Guard there.) Any of your devices can pause or revoke it. See [MACHINES.md](MACHINES.md).

**Pictures of a screen.** Reading a picture file follows the folder rules like any other file. Capturing the desktop
needs the machine's own **Desktop control** and its approvals for the screen, not file rights or an administrator
command. The programs that capture are fixed and take a small set of arguments. A picture is kept with the chat and
can go to its model. **Visible passwords or other text in a picture are not taken out as in a command's output. Only
capture a screen that is safe to share.**

### Administrator

Off by default. It can be turned on only on that computer, and only with commands on. It lets agents run a command
there as root: outside the sandbox, with `sudo` working.

- By default each such command asks you first in the chat and shows the exact command, also in YOLO chats. The
  machine itself refuses one that wasn't approved. **As the chat says** is a separate choice on that computer: then
  YOLO chats run them without asking.
- `sudo`'s password, if it needs one, is saved on that computer only: checked with `sudo` first, readable by your
  account alone, hidden from sandboxed commands, never sent to the server, a model or another device. It is handed
  to `sudo` on a private pipe that is closed before the command runs, it is taken out of the output, and `sudo -k`
  forgets the sign-in when the command ends.
- Switching it off there, pausing or revoking the machine stops running administrator commands at once. Each one is
  in the machine's log.

**An administrator command is root.** It could read that saved password or change Tessera's settings on that
computer. And the computer takes the server's word that you approved: turning this on trusts your Tessera server
with root there. Keep it off unless you need it.

### When a machine pairs again

The key a machine reports is not proof of who it is. Pairing again takes over the old machine's name, pause, history
and private chats only with the login it had before. Without that, it becomes a separate new machine, and the old
one is neither signed out nor inherited. When the app groups entries with the same key, that is only for display.

## Terminals

A terminal (**New → More → Terminal**) is a command line with the rights of the server's account, for you alone. It
is the most a device can get, without an agent's approvals or a chat's record. So it is off until you turn it on, in
**Settings → Privacy & safety → What commands can reach**: a lost phone or a copied login shouldn't be one tap from
a shell.

| Choice | What it means |
|---|---|
| **Off** (default) | No terminal opens. |
| **Sandboxed** | The same sandbox as the agent's commands. Tessera's keys, logins and saved passwords stay out of reach, and Tessera's program and service files can be read but not changed. The environment holds only what a shell needs, with no session bus, display or desktop variables. Your SSH agent stays usable: it signs for you but can't hand out your keys. **It is still your account:** your files can be changed from it, your shell's startup files included, and the server's service reads your login files when it starts. |
| **Full access** | Everything your account can do, Tessera's own files included. It asks first. With `sandbox = "strict"` only sandboxed terminals open, and choosing strict ends full-access ones. |

- **Who can open one:** only a paired device over its own connection, end-to-end encrypted or on the server itself.
  Never a chat, tool, bot or scheduled task, never an unencrypted connection from the network (a proxy or tunnel
  would see every keystroke), and never a web browser, because whoever serves its page could change it.
- **Who can turn them on:** only the Tessera app or the server itself. Any connection may turn them off. Every time
  they are turned on or given more, your devices get a notification, also when a machine does it.
- **Who sees one:** the device that opened it. Others are told it doesn't exist.
- **When it closes:** with nothing running, after 30 minutes without typing, 10 minutes after its tile was closed or
  its device went away, or an hour after a program that ran meanwhile ended. While a program runs in it, it stays,
  also with its device away. Where Tessera can't tell what runs, as on Windows, it closes after 8 hours without
  typing. It always closes when its device is signed out and when terminals are turned off. The 30 minutes can be
  changed in the settings.
- **How many:** at most 4 for each device, 16 in all.
- **What is kept:** who opened one, where and when, and how it ended (`terminal-audit.jsonl`). Never what was typed
  or shown. Its output goes only to that device, never to chats, memory or logs.
- **Input and output:** a program that writes a lot waits instead of filling memory. One that doesn't read what you
  type holds up only its own terminal. Past 1 MB waiting, the terminal says so and takes no more.
- **Links** in the output open in your browser only with Ctrl/⌘+click, on a phone after asking, and only `http` and
  `https` ones.
- The shell starts as a login shell and reads your own settings, with `TERM=xterm-256color` and
  `COLORTERM=truecolor`. Sandboxed, only `LS_COLORS` is added to a command's environment.

**Install Claude Code** and **Sign in** (Claude) show such a terminal without being one. The server runs Anthropic's
installer or the unmodified `claude auth login` with fixed arguments, and nothing a device sends chooses the
program, an argument or a variable. So they need what entering a provider's key needs (a paired device's own
connection), not the terminal setting. Machines, chats, tools and scheduled tasks are refused. One runs at a time,
seen and typed into only by the device that started it, and gone when that is signed out. Its screen is held in
memory (16 KB) while it runs and nowhere afterwards.

**On your machines** each computer decides for itself (**My terminal access**, see [MACHINES.md](MACHINES.md)).
Turning terminals on for a computer trusts your Tessera server with that account, with full access everything it can
do: the computer takes the server's word for which of your devices asks. Sandboxed there, Tessera's program and the
startup files can't be changed, as for the agent's commands.

## Scheduled command checks

A scheduled task can run a command instead of a prompt (**A command** in the task editor). The server then runs it
on the task's timetable, with no model in between, and nobody is asked when it runs. Its output can become a
notification or the start of a chat. No output means nothing happens.

- **What it runs as:** your account on the server, in the task's folder, in the same sandbox as the agent's
  commands. Where you turned the sandbox off, it runs without one, like a line typed in a full-access terminal. If a
  sandbox is required and can't be used, or the command would need an approval in a chat, the check doesn't run. No
  saved password is put into it, and a command that contains one is not saved.
- **Who may set one:** you, from the Tessera app or on the server itself. Setting, changing, resuming or starting a
  check needs the same right as opening a terminal: a paired device's own connection, encrypted or on the server
  itself, never a web browser and never an unencrypted connection from the network. Terminals need not be turned on.
  A device without that right still sees that a task has a check, and can pause or delete the task.
- **Never an agent:** no chat, bot, helper or scheduled prompt can set, change or delete a check, and a check never
  runs as a bot.
- At most four run at once, and **Stop** ends them.

## Claude Code

Claude chats run your own, unmodified `claude` program, signed in by you. Its plan, its helpers and its questions are
its own. For files, commands and the web it gets Tessera's tools, and Tessera decides about each action before it
happens, by the same rules as everywhere. How to set it up, and the technical details: [CLAUDE_CODE.md](CLAUDE_CODE.md).

**What to know**

- **What Claude Code's own tools read would reach Claude before Tessera can take anything out.** So those for files,
  commands and the web are off, and Claude uses Tessera's, whose results are cleaned first. Plain reads of credential
  files with its own tools are refused in any case: `.env.*`, private keys, the login files of package registries,
  kubeconfig, cloud tools' credentials. **This can't cover a password Tessera doesn't know**, in an ordinary file or in
  what a script prints. Tessera can't erase Claude Code's history.
- **The checks are rules, not a sandbox.** Reading a command's text can't prove what a script or program does. On
  Linux Claude Code and what it starts also run in the sandbox that commands run in. Where there is none, a command
  that hides what it does stays a risk, as with any command. A change to a stricter mode in the middle of a turn
  can't undo what was already released.
- **Account files are refused.** Commands and file tools can't open `~/.claude` or a `.credentials.json`, and
  Tessera reads or writes neither. Other Claude accounts sign in through Claude Code itself, each in a folder of its
  own (`CLAUDE_CONFIG_DIR`). Tessera only names the folder.
- **MCP servers and claude.ai connectors you set up in Claude Code itself don't start** in Tessera's chats: what they
  answer would reach Claude uncleaned. Set the same server up in Tessera. There each call follows the chat's mode, and
  what it answers is cleaned.
- **Private chats** get no local context, saved passwords, file tools, MCP servers or stored Claude session.
  Tessera's web search and page reader are the only tools bridged there.
- **Tools Tessera doesn't know, and work in Claude's cloud, stay refused.** Helpers that only report have no tools
  that act.

**A project's own setup** (hooks, MCP servers, `env`, plugins, skills that run commands) starts only after a yes to
exactly that content, or in YOLO with your message, never while you still write it. Its settings are read again right
after Claude Code started and before any message goes in, and changes to them while it runs are held back until you
were asked. Before each turn the files in its `.claude` folder and in a skill's own are compared too, so a changed
script asks again. Not compared: notes, logs and other data there that the setup doesn't name (Markdown, text, JSON),
other checkouts in `.claude/worktrees`, folders a link leads to, and programs outside `.claude`. Of skills and
commands it looks at 2,000 at most in one `.claude`. Where there are more, it asks and says so. **A yes trusts the
project's code as running it yourself would.** A worktree shares its main checkout's answer only if git made it.

**Passwords in Claude chats.** When Claude wants to save a login, its request holds only the name and the fields,
never a value. The finished card lets you enter the values in Tessera's own password fields, which go to the
server's store and into no message, tool call or log. The server checks that card, the saving setting, the bot's
rights, the name and the fields, and refuses a second save. Claude sign-in tokens are refused there. If a value you
save was already typed in plain text earlier, **it stays in Claude's own history, which Tessera never edits.** The
chat says so, drops the link to that Claude session and goes on from Tessera's cleaned history. So enter passwords
on the card, not in a message.

**How an action is decided**

- Tessera registers a hook with Claude Code (`PreToolUse`, through documented messages) before any of your words go
  in. It sees every action, also those Claude Code would approve by itself.
- The hook and Claude Code's own permission request share one answer for a call, its exact input and the mode. A
  tool that goes through Tessera asks once.
- A denial refuses that action, not the turn. A refused call stays refused even when a later message about it leaves
  out which helper asked.
- Changing the mode reaches the running program, ends waiting cards, and counts before anything is released. Helpers
  also obey the rights of the chat they work for. If those can't be read at that moment, the action is refused,
  never widened.
- What Claude Code reports about helpers or plan mode can only narrow what Tessera allows. Tessera's yes doesn't
  override Claude Code's own refusals.
- PowerShell follows the Windows rules for catastrophic commands also on Linux and macOS. Workflow scripts need the
  right to run commands.
- Changes to tools or context take effect between turns. A running turn is never restarted for them.

The list of Claude Code's tools and what Tessera does with each: [CLAUDE_CODE.md](CLAUDE_CODE.md#built-in-adapters).

## Speech

Speech in and out runs in small programs beside the server, with limits on time, memory and the size of their files.
What they are and how to choose: [VOICE.md](VOICE.md). On Linux the three that keep running are also confined, as
described here. **On Windows they have a memory limit, a cleared environment and end with the server, but nothing
keeps them from your files or the network.** macOS has none of the three.

**Live words (on Linux x64 and ARM64).** The decoder opens its pinned library and model in a process of its own.
Tessera closes inherited files first. Landlock limits it to that library, the model and a private scratch folder,
the only place it can write. On older kernels (Landlock before ABI 3) shortening an existing file isn't fully
covered by the rules. A filter blocks network sockets, starting programs, changing modes, owners, times and extended
attributes, making links, signals to other processes, shared memory and message queues, the kernel's key store, new
namespaces, BPF programs, performance counters and page-fault handling. That filter is a list of what is denied. It
doesn't hide every detail about files, nor control every possible operation on them. If the setup fails, there are
no live words, and recording still works.

**The second hearing of an English phrase (Parakeet)** runs in a process of the same kind, on Linux x64 and ARM64
only. One process hears one device's phrases. When another device asks, it is closed and started afresh, so nothing
in its memory can become another person's words. Without Landlock it doesn't run there, nothing is downloaded for
it, and Whisper keeps the second hearing.

**The natural voice (Pocket TTS)** is a small web server on `127.0.0.1`, on a port the system picks. **The release
Tessera uses takes no key or token.** While it runs, normally until about five minutes after its last use, anything
on that computer that can reach the port can ask it for speech: another user's program, a local web page, a command
an agent runs. It also answers a status page and accepts a voice by address or as an uploaded recording. Tessera
itself sends only text.

- On Linux, Landlock allows it only the program and its loader, the system's libraries, the model, the voice file
  and a private scratch folder, the only place it can write. It has no access to Tessera's database, keys, chats or
  recordings. Without Landlock Tessera skips this voice and its download, and Piper speaks.
- A filter blocks outgoing connections, datagram and SCTP sockets, TCP fast open and io_uring, and what it blocks
  for live words of signals, shared memory, keys and namespaces. So fetching a voice by address fails there. **On
  Windows it works: a local caller can make it fetch one.**
- Its priority, memory, processor time and file sizes are limited, and it dies with the server. Tessera looks at the
  scratch folder every quarter second and stops the program when it exceeds 64 MiB or the check fails. That is not a
  hard quota, and it needs a system that hands out process handles.
- A slow device of yours costs only its own sentence. Tessera waits up to ten seconds to pass on a piece, and in all
  ten seconds plus the length of the sound already sent.
- **A caller on the local port doesn't go through those queues.** It can ask for speech, upload a recording, or keep
  the program busy with a slow read. Tessera watches for processor use while the program should be idle, but a
  blocked answer need not use any. When the program itself fails to deliver in time, Tessera stops it, and the
  natural voice rests for everyone while Piper speaks: ten minutes at first, doubled on each repeated failure, up to
  eight hours. The port is neither private to Tessera nor cut off by a network namespace.

**Words that help spelling leave the chat they come from.** To spell names right, Whisper gets a hint: terms of the
app, names of your bots and computers, and distinctive words you wrote in that chat. Whisper takes it on its command
line, which other users of the server's computer can read, and a transcription service gets it in the request. The
hint never holds answers, helpers' reports or other bots' messages, and takes no words from private chats. Saved
secrets are filtered out, and so is every chat word with a digit, because a password, a recovery code and a model
number can look alike. Saved names may hold digits. An answer that merely repeats the hint is thrown away. Words
heard while you still speak never get it.

## New versions

A release is a small file signed with the project's Ed25519 key, whose public part is built into every Tessera. The
server, each machine and the apps check the signature, the size and the SHA-256 for themselves before anything is
used. They take only a version newer than their own and download from the project's page over https. **Neither the
network, nor a mirror, nor your own server can make one of them install something else. Whoever holds the project's
private key could.** (Desktop apps before 0.3.0 know no signature. They offer what their server was given with
`tessera updates add`, after a question. Update them once.)

- **Only you install:** from the app over an encrypted connection, or on the server itself. A web browser can look,
  not install. Agents can't: there is no tool for it, a machine or a voice device can't ask, and `tessera update`
  refuses inside an agent's command. **With the sandbox off, a command that runs as you could still replace files
  you own,** as any program of yours could.
- A new version is unpacked where sandboxed commands can't see it. It takes its place only at a restart, once none
  of them runs any more and its SHA-256 has been compared again. The installer stops a running server for that
  moment too.
- **Only where Tessera runs as a service does that restart end every such command.** Started by hand or in a
  container, it starts again in place and ends those it finds. One that was made to hide from it (a user namespace
  of its own and another root folder) can stay, and change the new program afterwards. The same goes, also for a
  service, when a new version fails in its first half minute and the one before comes back.
- The new version runs with the rights the old one had.

Looking for new versions, installing at night and how a failed one is taken back: [UPDATES.md](UPDATES.md).

## The settings

Only you change these, from a paired device or in `config.toml`. Agents can't: there is no tool or request for them,
and the file is hidden from commands and refused to file tools.

| In the app | `config.toml` | Default | What it does |
|---|---|---|---|
| **What commands can reach** | `sandbox` | `auto` | [The sandbox](#automatic-strict-or-off). Turning it off asks for confirmation. |
| **Extra folders** (same page) | `folders` | none | Folders beyond a chat's own. **Read & write**: the agent changes files there without asking. **Read only**: it can read but never change them, even in a chat that works inside one. The most specific folder wins, so a writable `~/code/site` inside a read-only `~/code` works. Tessera's own folders can't be added. |
| **Ask before writing elsewhere?** (More protections) | `ask_outside` | on | Writing outside the chat's folder and your folders asks first. Off: it doesn't. System and startup files still ask. |
| **Keep passwords and keys out of chats** (Passwords & keys) | `save_secrets_from_chat`, `redact_patterns` | on | Takes out what you type, and hides what looks like a credential in a tool's output. In the file they are two settings. Saved values are always removed. |
| **When you type one in a chat** | `secret_saving` | `auto` | [Save it, ask me, or don't save](#save-it-ask-me-or-dont-save) |
| **Use saved passwords on other computers** | `secret_machines` | `off` | [Where it can be used](#where-it-can-be-used) |
| **Can chats ask your bots for help?** | `bot_handoff` | `on` | [Who can use it](#who-can-use-it) |
| **Encrypted connections** (shown only) | `require_e2ee` | on | Refuses connections from the network without Tessera's own encryption. Only the file changes it. |

```toml
[security]
sandbox = "auto"                  # auto | strict | off
ask_outside = true
save_secrets_from_chat = true
secret_saving = "auto"            # auto | ask | chat_only
redact_patterns = true
require_e2ee = true
folders = [
  { path = "/home/me/code", write = true },
  { path = "/home/me/Documents", write = false },
]
```

## Backups

`auth.json` holds your keys in plain text, protected by file rights. Leave Tessera's data folder out of backups, or
keep the backups encrypted.

## How it works inside

For people who read the code or run Tessera where others have access. Nothing here needs a setting.

### Files

- API keys, sign-ins and saved passwords are in `auth.json`, the server's identity key in `identity.key`, chats in
  `tessera.db`. All are readable by their owner only (mode 0600), in folders only the owner can enter (0700).
- Settings and credential files are written whole: to a new file, synced, then renamed. A crash never leaves half a
  file. The database is SQLite in WAL mode.
- **An approved file stays the approved file.** Reads and shares keep the file open from the check to the end, also
  for its details and the copy. On Linux each part of the path is opened relative to the folder before it, without
  following links (`O_NOFOLLOW`), and the check looks at where the open file really is. A link put in after the
  approval can't redirect the read. A write goes to a private temporary file in the checked folder, is synced and
  renamed there (`renameat`), keeps the file's rights, and is refused when the old version changed meanwhile.
- Other systems look at the resolved place again after opening and before writing. Without Linux's operations on
  open folders they can't promise the same against a race.
- This protects the path and the file, not its content: another program can still change the same file, or make a
  hard link to it.

### Long commands, Stop and restarts

- A command that runs long goes on in the background instead of being ended.
- **Stop** ends the processes Tessera holds on to and, on Linux, their marked descendants. This is a best effort.
  Where commands share a view of their processes (kernels before 5.19), a program that forks twice and clears its
  environment before it is seen can escape. It stays inside the sandbox. A check that couldn't be completed is
  reported apart from the command's result.
- The installed service starts again after a failure. A chat that was interrupted is marked so and never run again
  silently. Scheduled tasks and YOLO chats go on by themselves unless you change that.

### The folder a command starts in

Commands (the agent's, quick checks, Claude Code, Tessera's own git) keep their working folder open in the server
from its check until they have entered it. So nothing can be put in its place in between.

- Without the sandbox, Linux enters the held folder itself. With it, the folder is opened again inside the sandbox's
  view and must be the same one (device and inode). Otherwise nothing runs.
- Where commands share a view of their processes, only those two numbers cross over. A small program of Tessera's,
  not a shell, enters and checks the folder inside the mounts, and closes it before it starts the requested command.
  The server keeps the folder open until that ends, so its number can't be reused. Hidden folders, read-only rules
  and the private `/proc` hold for relative paths too.
- On Windows the folder is opened so that it can't be renamed or replaced while the process starts. NTFS is
  documented to refuse renaming the folders above an open one too. That part is not confirmed by a test on Windows.
  A folder on a mapped network drive is entered by its drive letter (`cmd.exe` can't start in a `\\server\share`
  folder), and the mapping itself isn't held.

### Starting a command on older kernels

This applies where commands share a private process view (`nsenter`, kernels before 5.19).

- The two programs that lead in (`nsenter` and Tessera's own launcher) get a fixed `PATH` and language and nothing
  else. The requested program's environment travels in a sealed memory file, not on a command line, and is applied
  only when that program starts. So not even `LD_PRELOAD`, `LD_AUDIT` or `GLIBC_TUNABLES` that you passed on purpose
  can affect the way in. Other commands can't inspect or stop the launcher through their `/proc`.
- The requested program ends when its launcher does. Two small helper processes outside the shared view belong to
  its group, ignore polite signals, and notice when the launcher is gone. Cleaning up signals their own living
  group, never a stored number that another process may have by then. The server keeps handles to them until the
  last one has ended, and ends them hard after a short wait.
- Ordinary descendants in the same group end on Stop and at the time limit, also when a helper or the launcher was
  stopped. Claude Code starts the same way there. **This is ownership of a group, not a container for programs that
  leave it** (`setsid`, a double fork). Those stay inside the sandbox's files and processes, but this cleanup
  doesn't cover them.
- **One known gap:** before the launcher has told the server who its helpers are, there is a narrow window. A
  process of the same chat that can stop one helper and kill Tessera's launcher in just that moment can leave the
  helper behind, stopped. That leaks a stopped process. It is no way out of the sandbox.

### Signing the Android app

For people who build it. A signing key needs a password file that only its owner can read. A key made by the script
gets a random password in such a file, and a key without one is refused and left as it is. The project's own builds
on GitHub hold no signing key: the maintainer signs the finished app afterwards, away from the build
([RELEASING.md](RELEASING.md)). The folder of the build tools that holds the key (`android-user`) is always kept
from agents' file tools and sandboxed commands, like Tessera's own credentials. Commands without a sandbox,
administrator commands and desktop control reach whatever your account can.

## Reporting a problem

Please report a security problem privately, not in a public issue. [The security policy](../SECURITY.md) says how,
and what happens next.
