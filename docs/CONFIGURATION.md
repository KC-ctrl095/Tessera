# Configuration and commands

You don't need this page to use Tessera. The settings most people want are in
the apps under **Settings**, and the [guide](GUIDE.md) covers daily use. This
page is for people who run the server from a terminal, edit the config file,
use a small computer, or build Tessera themselves.

**The config file:**
[Where things are](#where-things-are) ·
[Editing the config file](#editing-the-config-file) ·
[Every setting and its default](#every-setting-and-its-default) ·
[Model services](#model-services) ·
[Model roles and fallbacks](#model-roles-and-fallbacks) ·
[MCP servers](#mcp-servers) ·
[Usage and prices](#usage-and-prices)

**Commands:**
[Models by command](#models-by-command) ·
[Running the server](#running-the-server) ·
[Devices and addresses](#devices-and-addresses) ·
[Every command](#every-command) ·
[Tessera in scripts](#tessera-in-scripts) ·
[Colors and plain text](#colors-and-plain-text)

**More:**
[Scheduled commands without an AI](#scheduled-commands-without-an-ai) ·
[Daybreak Blue](#daybreak-blue) ·
[Small machines](#small-machines) ·
[Environment variables](#environment-variables) ·
[Building the apps](#building-the-apps) ·
[Trying a first run](#trying-a-first-run) ·
[Project layout](#project-layout)

## Where things are

| | Linux | macOS | Windows |
|---|---|---|---|
| Settings | `~/.config/tessera/config.toml` | `~/Library/Application Support/tessera/config.toml` | `%APPDATA%\tessera\config.toml` |
| Chats, memory, notes, keys | `~/.local/share/tessera/` | `~/Library/Application Support/tessera/` | `%APPDATA%\tessera\` |
| Log | `journalctl --user -u tessera` | the window `tessera serve` runs in | `%APPDATA%\tessera\logs\tessera.log` |

Beside `config.toml` are `skills/` (what Tessera learned to do, and skills you
add) and `agents/` (kinds of helpers you describe yourself, one `.md` file
each).

`tessera doctor` prints the folders in use on this computer, and what the
running server's memory holds. To keep everything in one folder of your
choice, set `TESSERA_HOME` or start Tessera with `--home FOLDER`.

**Keys and passwords** are in `auth.json` in the data folder, never in
`config.toml`. It is plain text that only your own account can open, so a
program that can read your files can read it. Headers and variables you write
into `config.toml` for an MCP server stay in that file. Tessera keeps it
private to your account too.

**Backups.** Tessera makes none. To make one, stop Tessera and copy both
folders. The copy holds your keys, so encrypt it or leave `auth.json` out.

## Editing the config file

Tessera reads `config.toml` when it starts, and writes it whenever you change
a setting in an app. So:

1. Stop Tessera, edit the file, start Tessera again. A change made while it
   runs isn't noticed, and the next change in an app overwrites it.
2. Write only what you want to be different. Everything else keeps its
   default.
3. Comments aren't kept.
4. With a mistake in the file, Tessera doesn't start. `tessera doctor` says
   which line it is.

A short example:

```toml
default_model = "openai-codex/gpt-5.5"   # what new chats use
utility_model = "local/qwen3-32b"      # titles and summaries

[server]
name = "Garden shed"
default_cwd = "~/Projects"

[agent]
instructions = "Answer in short sentences. Use metric units."
```

## Every setting and its default

Where the apps have a switch for it, the comment says where. A line that starts
with `#` has no value until you give it one.

```toml
# default_model = "openai-codex/gpt-5.5"   # Settings > Models (unset: the first model there is)
# utility_model = "local/qwen3-32b"      # titles and summaries (unset: each chat's own model)

[server]
bind = "127.0.0.1:7878"           # who can reach it: this computer. "0.0.0.0:7878": your network too
name = "Tessera"                  # the name your devices show
default_cwd = "~/Tessera"         # the folder new chats start in (unset or gone: your home folder)
web_access = false                # Settings > Connection: Open Tessera in a web browser
keep_awake = true                 # Windows only: no sleep while plugged in and Tessera runs

[agent]
permission = "default"            # new chats: default | ask | read_only | auto (YOLO)
# instructions = "Use metric units."   # extra words for every chat
max_steps = 250                   # steps between two checks that the work is getting somewhere
chat_max_rounds = 25              # how many such rounds one answer may take
chat_max_hours = 12               # an answer in which nothing new came for this long is paused
bash_timeout = 120                # seconds before a running command goes on in the background
pass_env = []                     # names of environment variables that commands may see
notify_after_minutes = 10         # an alert when an answer took longer than this (0: never)
review_interval = 4               # looks for things to remember every so many messages (0: never)
review_idle_minutes = 10          # and when a chat has been quiet this long (0: never)
max_subagents = 4                 # helpers at once in one chat (fewer on small machines)
subagent_steps = 40               # steps for each helper (0: no limit)
subagent_minutes = 15             # time for each helper (0: no limit)
helper_capacity = 0               # helpers at once in all chats (0: what this computer carries)
completion_check = true           # asks the AI to go through its "done when" list before it stops
verify_check = "on"               # asks it to test the code it changed: on | strict | off
quick_checks = true               # looks for syntax errors after each change to code
resume_on_restart = "unattended"  # after a crash: unattended (schedules and YOLO go on) | all | off
claude_keep_open_minutes = 10     # keeps Claude Code ready between messages (0: starts it each time)
lean_tools = false                # fewer tools at the start of a chat, the rest when needed

[context]
compact_at = 0.8                  # shortens a long chat when it fills this share of its room
max_tokens = 0                    # room for a chat (0: all of it on your own server, else 262,144)
keep_recent_tokens = 0            # how much stays word for word after that (0: automatic)
max_tool_output = 32768           # longer results are shortened, the whole stays available

[memory]
enabled = true
memory_chars = 12000              # room for its own notes
user_chars = 6000                 # room for each half of your profile

[skills]
extra_dirs = []                   # more folders with skills
disabled = []                     # skills to leave out

[web]
search = "auto"                   # auto | searxng | brave | tavily | duckduckgo
# searxng_url = "https://search.example.com"   # your own SearXNG
chain = ["searxng", "brave", "tavily", "duckduckgo"]   # the order of "auto"

[voice]                           # Settings > Web & voice, see VOICE.md
engine = "auto"                   # auto | device | server | openai | openrouter | service | off
language = ""                     # empty: automatic
server_model = "auto"             # auto | tiny | base
prepare_in_background = true
keep_audio = false

[security]                        # Settings > Privacy & safety, see SECURITY.md
sandbox = "auto"                  # auto | strict | off
ask_outside = true                # asks before writing outside the chat's folder and the ones below
folders = []                      # [{ path = "/home/you/photos", write = false }]
redact_patterns = true            # hides what looks like a key from the AI
require_e2ee = true               # only encrypted connections from other computers
save_secrets_from_chat = true     # takes passwords typed in a chat out before the AI sees them
secret_saving = "auto"            # then: auto (saved) | ask | chat_only
secret_machines = "off"           # saved passwords on your other computers: off | picked | all
bot_handoff = "on"                # chats asking bots for help: on | ask | off

[browser]                         # web views on the server
enabled = true                    # off on small machines
# path = "/usr/bin/chromium"      # the browser to use (unset: the first one found)
headless = true                   # false: its windows show on the server's screen
idle_minutes = 10                 # closes it when nobody uses it (sign-ins stay)
max_tabs = 16                     # fewer with less memory, see Small machines
freeze_seconds = 60               # pauses pages nobody looks at (0: never)
quality = "auto"                  # auto | sharp | smooth
scale = 2                         # the sharpest a moving picture gets, 1 to 3
video = "auto"                    # auto | off
private_sites = []                # addresses at home that chats may open without asking, like "http://192.168.1.10:8123"

[terminal]                        # your own terminals in the app
access = "off"                    # off | sandboxed | full (on Windows only off or full)
idle_minutes = 30                 # closes one nobody uses, 15 to 240
max_open = 4

[lsp]                             # finds mistakes in code with the language servers you installed
enabled = true
idle_minutes = 10
wait_ms = 2500
max_servers = 4
max_memory_mb = 8192              # half the memory, at most this
in_read_only = false

[updates]                         # Settings > Updates
check = true                      # looks once a day
auto = false                      # installs at night while nothing is running

[accounts]
continue_on_next = false          # Settings > Models: Switch accounts at a usage limit

[pricing]
catalog = true                    # looks up unknown prices at models.dev
```

Turning `sandbox`, `require_e2ee`, `redact_patterns` or `ask_outside` off
removes a protection. [SECURITY.md](SECURITY.md) says what each one does and
what is left without it.

Special settings for one model (`[tuning."provider/model"]`), such as shorter
instructions for a small model, are in [SMALL_MODELS.md](SMALL_MODELS.md).

A language server that Tessera doesn't know can be added:

```toml
[[lsp.server]]
name = "lua"
command = ["lua-language-server"]
extensions = ["lua"]
markers = [".luarc.json"]
```

## Model services

The apps add these for you (**Settings → Models → Connect**). In the file, a
service looks like this:

```toml
[[provider]]
id = "workshop"                            # the first part of its model names
name = "Workshop computer"
kind = "openai_chat"                       # openai_chat | openai_responses | openai_codex | anthropic | claude_code
base_url = "http://192.168.1.20:8080/v1"
discover = true                            # ask it which models it has
parallel = 2                               # answers at the same time (your own servers)

[[provider.models]]                        # only to correct what it says about a model
id = "qwen3-32b"
context_window = 65536                     # how much it can read at once
vision = false                             # it can't see pictures
fast = false                               # don't offer fast mode
price = { input = 0.3, output = 1.2 }      # dollars for a million tokens
```

More for a service: `headers` adds HTTP headers to every request, and
`reasoning_replay` (`all`, `turn` or `none`) says which earlier thinking is
sent back, for services that refuse it. A key doesn't belong into this file.
Give it to the app or to `tessera add-provider … --key`.

## Model roles and fallbacks

A role is a name for what a model is used for. Set it once and write `@name`
wherever a model is chosen: in a chat, for a bot, a helper or a scheduled task.

```toml
[models]
fast = "local/qwen3-32b"                 # the same as utility_model
memory = "@fast"                           # looks through chats for things to remember
smart = "anthropic/claude-opus-4-5"

[models.fallback]
default = ["anthropic/claude-sonnet-4-5", "@fast"]
```

- `fast` (also called `utility`) writes titles and summaries. Without it, each
  chat's own model does.
- `memory` does the reviews for memory. Without it, `fast` does them, then the
  chat's own model.
- Other names are yours. Chats keep the model they started with when you change
  a role later. A bot's chats follow at their next message.
- **Fallback:** when a model still fails after several tries, the next one in
  the list finishes that answer, and the chat says so. The next message tries
  the first model again.

## MCP servers

An MCP server is a small program or a web service that gives the AI more
tools, such as one for your code host or your calendar. The apps have no page
for them, so they are added here:

```toml
[[mcp]]
name = "github"
command = "github-mcp-server"
args = ["stdio"]
env = { GITHUB_TOKEN = "…" }

[[mcp]]
name = "shop"
url = "https://mcp.example.com/mcp"
headers = { Authorization = "Bearer …" }
enabled = true
```

- Its tools ask before they do anything, except the ones it marks as
  read-only. In a chat on YOLO they don't ask.
- A program you add here runs as you, outside the sandbox. Add only programs
  you trust. It gets the variables you give it and the everyday ones, not the
  rest of the server's.
- When all of these tools together would take more than a tenth of a chat's
  room, they wait until one is used. `defer = true` always waits,
  `defer = false` never does.

Servers you set up in Claude Code itself don't start in Tessera's chats. Add
them here instead. More:
[CLAUDE_CODE.md](CLAUDE_CODE.md#your-own-mcp-servers-and-claudeai-connectors).

## Usage and prices

**Settings → Usage** counts every request twice: what you were billed for it,
and what it costs at API prices (the price list for programs that pay per
word). That way a plan can be compared with paying per use. Models on your own
computers are free.

A price comes from the first place that has one:

1. a price you set for that exact model, in the app or under `[prices]`
2. the `price` of a model under `[[provider.models]]`
3. your other `[prices]`: a model name, or a pattern with `*`
4. Tessera's own list of current Claude and OpenAI prices
5. the public list at [models.dev](https://models.dev), fetched at most once a
   day and only when a price is missing. Nothing about you is sent.

A model without a known price is shown without one. Tessera doesn't guess.

```toml
[prices]                                   # dollars for a million tokens
"openai-codex/gpt-6.1-sol" = { input = 2.0, output = 10.0, cache_read = 0.1 }
"workshop/*" = { input = 0, output = 0 }

[pricing.subscriptions.openai-codex]       # your plan
plan = "ChatGPT Plus"
monthly_usd = 20
```

**Plans.** Tessera reads the name of your ChatGPT or Claude plan from the
account and fills in its public monthly price. Change it if you pay something
else. Your number stays until the plan changes.

- Opening Usage checks each account at most once every 10 minutes. ChatGPT
  accounts are also checked every 15 minutes in the background.
- Claude is only asked through its own command `claude auth status`. No chat
  is sent to find out about a plan.
- Limits are shown as the service reports them. When none is shown, that
  doesn't mean there is none.

## Models by command

```bash
tessera login chatgpt                    # sign in with a ChatGPT plan (--code: with a code, in any browser)
tessera login claude                     # sign in with a Claude plan, through Claude Code's own sign-in
tessera providers                        # what is set up, and the models it has
tessera model local/qwen3-32b          # the model new chats use
tessera model local/qwen3-32b --chat ID   # the model of one chat
tessera add-provider openrouter --url https://openrouter.ai/api/v1 --key "$OPENROUTER_API_KEY"
tessera add-provider anthropic --kind anthropic --url https://api.anthropic.com --key "$ANTHROPIC_API_KEY"
tessera remove-provider openrouter
tessera logout chatgpt
```

A key in a variable, as above, stays out of your terminal's history. `tessera
setup models` asks for it without showing it.

`--kind` is `openai-chat` (the default, for most services and for llama.cpp,
Ollama, LM Studio or vLLM), `openai`, `anthropic` or `claude-code`.

**Your Claude plan** runs through Claude Code, Anthropic's own program, on the
server. `tessera login claude` starts its installer if it is missing, and then
its sign-in. Tessera never sees that sign-in. More in
[CLAUDE_CODE.md](CLAUDE_CODE.md).

**Search:** `tessera web duckduckgo`, or `tessera web searxng https://search.example.com`
for your own SearXNG (`-H Name=Value` adds a header).

## Running the server

```bash
tessera setup                    # the guided setup, any time again
tessera serve                    # run the server in this window
tessera serve --bind 0.0.0.0:7878    # the same, reachable from your home network
```

In the background, on Linux with systemd. On Windows the same commands set up a
startup program, see [WINDOWS.md](WINDOWS.md). On macOS there is no background
service yet, so leave the window with `tessera serve` open.

```bash
tessera service install          # starts now and with the computer
tessera service install --lan    # the same, reachable from your home network
tessera service install --dry-run    # only show what it would do
tessera service status
tessera service uninstall        # stop and remove it, your data stays
tessera service wind-down        # start nothing new and wait until what runs is done
```

- As a normal user you get a user service
  (`~/.config/systemd/user/tessera.service`). It asks before it turns on
  "lingering", which keeps Tessera running after you log out.
- As root it is a system service (`/etc/systemd/system/tessera.service`).
  Commands of the AI then run as root. Better: `sudo tessera service install
  --user NAME`, with the name of a normal account.
- It starts through your login shell, so commands find the same programs as in
  your terminal.
- It listens where `[server] bind` says, unless you pass `--lan` or `--bind`.
  The switch **Allow other devices on the network** in Settings → Connection
  changes that while Tessera runs, and it stays that way.
- `--name` gives a second server, with another `--home`, its own service.

New versions: `tessera update`, or `tessera update --check` to only look. See
[UPDATES.md](UPDATES.md).

## Devices and addresses

```bash
tessera pair                     # a QR code, a code to type and a link, for one device
tessera pair --browser           # Tessera in the browser on this computer
tessera devices                  # who is connected
tessera devices --revoke ID      # sign a device out at once
tessera devices --rename ID --name "Kitchen tablet"
```

`tessera pair` prints the server's key fingerprint. A device that pairs shows
the same one. When they match, nobody is in between. The QR code and the link
carry everything a device needs, so treat them like a password: whoever uses
the code first is let in. It works once, for ten minutes.

**Another terminal** on another computer can use the same server:

```bash
tessera connect 'tessera://pair…'        # the link from tessera pair
tessera connect http://192.168.1.10:7878 https://tessera.example.com --code 1234-5678
tessera disconnect                       # use this computer again
```

With several addresses, Tessera uses the one that answers: at home the short
way, elsewhere the public one.

**From anywhere.** `tessera setup devices` can set up a Cloudflare Tunnel for
you, as Settings → Connection does. For your own tunnel or proxy, tell your
devices its address and the headers it wants:

```bash
tessera remote https://tessera.example.com \
  -H CF-Access-Client-Id=… -H CF-Access-Client-Secret=…
tessera remote --clear
```

The token for the automatic setup is made at
<https://dash.cloudflare.com/profile/api-tokens> → **Create Custom Token**,
with these permissions:

| Scope | Permission | Access |
|---|---|---|
| Account | Cloudflare Tunnel | Edit |
| Account | Access: Apps and Policies | Edit |
| Account | Access: Service Tokens | Edit |
| Zone | DNS | Edit |
| Zone | Zone | Read |

Limit it to the one domain and to your account. Tessera uses it once and
doesn't keep it, so delete it afterwards. The tunnel only connects outward,
over TCP and UDP port 7844. Every step, and the ways without a domain:
[REMOTE_ACCESS.md](REMOTE_ACCESS.md).

**In a browser.** The web app is at `/web/` on the server's https address once
**Open Tessera in a web browser** is on (Settings → Connection), and on the
server's own computer. `tessera serve --web FOLDER` serves a build of your
own. `require_e2ee = false` under `[security]` also accepts connections that
aren't end-to-end encrypted. Whoever carries the traffic can then read it, so
leave it on.

**Your other computers** as machines for the AI (`tessera node …`,
`tessera machines`): [MACHINES.md](MACHINES.md).

## Every command

`tessera COMMAND --help` explains each one.

| Command | What it does |
|---|---|
| `tessera` | The terminal app. `-c` goes on with the last chat, `-r ID` with a certain one, `-m provider/model` picks the model, `--yolo` starts chats that don't ask |
| `tessera "question"` | The same, starting with this question |
| `tessera run "task"` | One answer without the terminal app, see below |
| `tessera sessions` | Your chats and their IDs (`--archived`, `--delete ID`) |
| `tessera jobs` | Scheduled tasks and how they went (`jobs ID`: the last runs) |
| `tessera setup` | The guided setup, or one step: `models`, `devices`, `service`, `pair`, `web`, `where`, `security` |
| `tessera serve`, `service` | Run the server here, or in the background |
| `tessera pair`, `devices` | Let devices in, list them, sign one out |
| `tessera remote`, `connect`, `disconnect` | Addresses for elsewhere, use another server from here |
| `tessera node`, `machines` | Let the AI use this computer, list and pause such computers |
| `tessera login`, `logout`, `providers`, `add-provider`, `remove-provider`, `model`, `web` | Models and search |
| `tessera secrets` | Names of saved passwords and where they may be used, never a value |
| `tessera notify "Title" "Text"` | An alert on your devices |
| `tessera update` | Install the newest version (`--check`, `--yes`) |
| `tessera updates` | Offer builds to apps older than 0.3.0, which can't update themselves |
| `tessera voice-link` | Sound from a device of your own to one chat, see [VOICE_LINK.md](VOICE_LINK.md) |
| `tessera guard` | Windows only: Tessera Guard, see [WINDOWS.md](WINDOWS.md) |
| `tessera doctor` | Folders, settings and memory of this installation |

`--local` uses the data of this computer even when it is connected to another
server.

## Tessera in scripts

```bash
tessera run "Summarize the changes since yesterday" --cwd ~/garden-planner
git diff | tessera run "Write a commit message" --quiet
```

It works in the folder you are in, reads what is piped in, and offers the AI
the tools for files and commands (`--all-tools`: every tool of the apps).

| Option | |
|---|---|
| `--yes` | Allows every action without asking. Only where nothing can be lost |
| `--readonly` | No changes and no commands |
| `--continue`, `--session ID` | Go on with an earlier chat |
| `--thinking LEVEL` | How long it thinks first: `off`, `low`, `medium`, `high` or `max` |
| `--max-steps N` | Stop after so many steps |
| `--quiet`, `--verbose`, `--json` | Only the answer, everything, or lines for programs |

The exit code is 0 when it finished, 1 after an error, 2 at the step limit, and
3 when something needed your OK.

## Colors and plain text

The terminal app takes the colors of your terminal. Pick another look under
`/settings`, or for one start: `TESSERA_THEME=gruvbox tessera`. The names are
`auto`, `dark`, `light`, `contrast`, `catppuccin`, `gruvbox` and
`tokyo-night`.

`NO_COLOR=1` turns colors off. `--plain` also leaves out decorations, and
`tessera setup --no-anim` keeps the setup still. Setup turns to plain
numbered questions by itself where the terminal can't do more.

## Scheduled commands without an AI

Some checks only need a script: is the disk full, did the backup run. A
scheduled task can run a command and alert you when it prints something. No AI
is asked and nothing is spent.

1. **New → More → Scheduled task**, and choose **Command**.
2. Type the command. It runs on the server.
3. **When it prints something**: **Send me a notification** (the first line is
   its title), or **Start a chat with it**, where an AI looks at it.
4. If you like, **Only when what it prints changes**, or **Urgent when it
   matches** with a pattern.

When it prints nothing, the run is counted and nothing else happens. Such a
command can't use saved passwords or your other computers. Use an **AI task**
when it needs them.

When an older AI task only says to run one command, its editor offers **Review
command**, which turns it into this kind. Runs that opened a chat add up over
time: **Remove older run chats…** in the task clears them after asking, and
keeps the newest 50 and all that are pinned, opened, continued or archived.
Tessera never removes them by itself.

## Daybreak Blue

Daybreak Blue is OpenAI's program for defensive security work. Access comes
from OpenAI, not from Tessera. Use it only for your own systems or for work you
are allowed to do. OpenAI's safeguards and usage rules still apply.

In a chat with an OpenAI model: the chat's **⋯** menu → **Chat settings** →
**Daybreak Blue**. It starts off, and each chat remembers its own choice.
Helpers follow the chat. When your account offers it on another model only, the
switch says which one, and turning it on moves the chat there.

The switch appears only when your signed-in ChatGPT account or your OpenAI API
project lists Blue for one of its models. A paid plan alone isn't enough. If
the switch is missing, use **Look for new models** in Settings → Models and
check your access with [OpenAI](https://chatgpt.com/cyber). It works with
OpenAI itself, not with other services that copy its interface.

When OpenAI can't confirm the access, the request stops with an error. Tessera
doesn't quietly change the model or the program. **Use standard safeguards** in
the same menu clears the choice. A missing switch is no proof of standard
safeguards, because OpenAI may apply its own defaults to a model.

[OpenAI's Daybreak guide](https://developers.openai.com/api/docs/guides/daybreak)
explains approvals, models and errors.

## Small machines

Tessera also runs on a Raspberry Pi, an old laptop or a small rented server.
When it starts, it looks at the memory the machine or its container has, and
under about 2 GB it takes lighter defaults. What you set yourself always wins.

| | Under about 2 GB | Otherwise |
|---|---|---|
| Web views on the server | off, with a switch in Settings → Web & voice. They can still open on another computer of yours | on |
| Browser tabs at once | 2 | one for each GB, 2 to 16 |
| Helpers at once in a chat | 2 (1 under 1 GB) | 4 |
| Language servers at once | 2 (1 under 1 GB), each up to a quarter of the memory | 4, each up to half the memory, at most 8 GB |
| Earlier versions of files kept ready | 8 to 13 MB | up to 64 MB |
| Chats kept ready in memory | none under 1 GB, else 2 to 3 MB | up to 24 MB. Chats at work: up to a 64th of the memory, at most 256 MB. After 15 quiet minutes a chat leaves |
| Finished background commands kept | 8 | 24 |

- Use models that run elsewhere: a plan, a service with a key, or a model
  server on a bigger computer of yours.
- The installer doesn't download a browser for web views there, or when less
  than 1.5 GB of disk is free. It says so and asks. Run it again to get one
  anyway.
- `TESSERA_MEMORY_MB=1024` makes Tessera and the installer act as if the
  machine had that much memory, for a container whose limit they can't see.
- Ready-made programs exist for 64-bit Linux (x86_64 and ARM64), macOS and
  64-bit Windows. There is none for 32-bit ARM. On a Raspberry Pi, install the
  64-bit Raspberry Pi OS.

## Environment variables

| Variable | What it does |
|---|---|
| `TESSERA_HOME` | One folder for settings and data |
| `TESSERA_LOG` | How much the log says: `warn`, `info`, `debug` |
| `TESSERA_THEME`, `NO_COLOR`, `TESSERA_NO_ANIM` | Look of the terminal app and the setup |
| `TESSERA_MEMORY_MB` | Act as if the machine had this much memory |
| `TESSERA_UPDATE_SOURCE`, `TESSERA_UPDATE_KEY` | Get new versions from a source of your own, see [UPDATES.md](UPDATES.md) |
| `TESSERA_SHELL` | Windows: the shell commands run in |

The Linux and macOS installer (`scripts/install.sh`) takes these:

| Variable | What it does |
|---|---|
| `TESSERA_VERSION` | Install this version, for example `v0.3.0` |
| `TESSERA_BIN_DIR` | Where the programs go (default `~/.local/bin`) |
| `TESSERA_REPO_URL`, `TESSERA_DOWNLOAD_URL` | Another place to download from |

Its options are `--yes` (take every suggestion), `--no-desktop`, `--source`
(build it here) and `--version TAG`. With the one-line command they go at the
end: `… | sh -s -- --no-desktop`. The Windows installer's options are in
[WINDOWS.md](WINDOWS.md).

## Building the apps

[CONTRIBUTING.md](../CONTRIBUTING.md) lists what you need. In a copy
of the source, `sh scripts/install.sh` builds and installs the server and
terminal program and, where WebKitGTK and Node.js are there, the Linux desktop
app. By hand, each from the top folder of the source:

| Target | Command |
|---|---|
| The interface (first) | `cd apps/tessera/ui && npm ci --ignore-scripts && npm run build` |
| `tessera`: server, terminal app, setup | `TESSERA_WEB_APP="$PWD/apps/tessera/ui/dist" cargo build --release --locked -p tessera` → `target/release/tessera`. Without `TESSERA_WEB_APP` it has no web app for browsers |
| Linux desktop app | `cargo install tauri-cli --version 2.12.1 --locked`, then `cd apps/tessera/src-tauri && cargo tauri build --no-bundle -- --locked` (needs `webkit2gtk-4.1`) |
| Windows desktop app and its installer | `scripts/release-windows.ps1` on Windows, see [RELEASING.md](RELEASING.md) |
| Android app | `sh scripts/android.sh [debug\|release] [aarch64\|x86_64\|all]` → `out/*.apk`, after the step below (needs a JDK, the Android SDK and NDK) |

Before the first Android build, let Tauri make its own Android files without
losing the ones in the source:

```bash
cd apps/tessera/src-tauri
mv gen/android /tmp/android-custom
cargo tauri android init --ci
cp -a /tmp/android-custom/. gen/android/
```

`scripts/android.sh` works in a copy on the local disk, because Tauri's Android
tools need links that some network drives don't have.

## Trying a first run

To see what a new user sees, without touching your own Tessera:

```bash
sh scripts/first-run.sh terminal    # the setup in the terminal
sh scripts/first-run.sh             # the desktop app
sh scripts/first-run.sh clean       # stop it and delete its folder
```

It runs in a throwaway folder on port 7979 and can't install a service.

## Project layout

| Folder | What is in it |
|---|---|
| `crates/proto` | What server and apps say to each other (Rust types, and TypeScript made from them) |
| `crates/secure` | The end-to-end encryption and the devices' keys |
| `crates/core` | The engine: chats, tools, models, memory, schedules, the browser, the sandbox |
| `crates/server` | The web server, pairing |
| `crates/client` | The connection, used by the terminal app and the apps |
| `crates/cli` | The `tessera` program |
| `crates/model3d` | 3D models as a page |
| `apps/tessera/ui` | The interface of the desktop app, the phone app and the browser |
| `apps/tessera/src-tauri` | The frame around it for Linux, Windows and Android |
| `scripts`, `docs` | Installers and release tools, this documentation |

How the parts work together: [ARCHITECTURE.md](ARCHITECTURE.md).
